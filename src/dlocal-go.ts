import {
  GatewayError,
  InvalidCredentialsError,
  InvalidRequestError,
  InvalidWebhookError,
  PaymentNotFoundError,
  PaymentsError,
  SubscriptionNotFoundError,
  UnsupportedOperationError,
} from './errors';
import type { Gateway } from './gateway';
import {
  bodyToBytes,
  compact,
  defaultFetch,
  expirationDate,
  hmacSha256Hex,
  isObject,
  type JsonObject,
  readHeader,
  requestJson,
  signaturesMatch,
  toDate,
  toNumber,
  toText,
  validateExchangeRateRequest,
  validateLinkRequest,
  validatePaymentId,
  validateSubscriptionId,
  validateSubscriptionRequest,
} from './internal';
import type {
  BillingInterval,
  CreatePaymentLinkRequest,
  CreateSubscriptionRequest,
  ExchangeRate,
  ExchangeRateRequest,
  IncomingWebhook,
  Money,
  Payer,
  Payment,
  PaymentLink,
  PaymentStatus,
  Subscription,
  WebhookEvent,
} from './types';

const NAME = 'dlocal-go';

export type DLocalGoEnvironment = 'sandbox' | 'production';

const BASE_URLS: Record<DLocalGoEnvironment, string> = {
  sandbox: 'https://api-sbx.dlocalgo.com',
  production: 'https://api.dlocalgo.com',
};

export interface DLocalGoOptions {
  apiKey: string;
  secretKey: string;
  /** `"sandbox"` uses dLocal Go's test servers; `"production"` charges for real. */
  environment: DLocalGoEnvironment;
  /** Maximum time per request, in milliseconds. Defaults to 15000. */
  timeoutMs?: number;
  /**
   * `fetch` implementation to use. Defaults to Node's global one.
   * Never take it from untrusted input: it receives the credentials.
   */
  fetch?: typeof fetch;
  /**
   * Overrides the environment's base URL (proxy or your own test server).
   * Never take it from untrusted input: requests, credentials included, go there.
   */
  baseUrl?: string;
}

const STATUSES: Record<string, PaymentStatus> = {
  PENDING: 'pending',
  PAID: 'paid',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
};

const EXPIRATION_UNITS = { minutes: 'MINUTES', hours: 'HOURS', days: 'DAYS' } as const;

const WEBHOOK_SIGNATURE = /^V2-HMAC-SHA256,\s*Signature:\s*([0-9a-fA-F]{64})$/;

/**
 * dLocal Go sends dates without a time zone (`2026-12-24T15:49:24`), and they are
 * UTC. JavaScript would read them as local time, so the zone is made explicit.
 */
function readDate(value: unknown): Date | undefined {
  const withoutZone = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(value);
  return toDate(withoutZone ? `${value}Z` : value);
}

/** Rejections dLocal Go answers in English, by error code, explained in Spanish. */
const KNOWN_REJECTIONS: Record<number, { message: string; field?: string }> = {
  5003: { message: 'dLocal Go no opera en ese país', field: 'country' },
  5007: { message: 'El monto supera el máximo que permite dLocal Go', field: 'amount.value' },
  5009: { message: 'La referencia externa ya fue usada en otro pago', field: 'externalReference' },
  5010: { message: 'El medio de pago no está disponible' },
  5016: { message: 'El monto es menor al mínimo que permite dLocal Go', field: 'amount.value' },
};

function unexpectedResponse(detail: string): GatewayError {
  return new GatewayError(NAME, `Respuesta inesperada de dLocal Go: ${detail}`);
}

function readStatus(data: JsonObject): PaymentStatus {
  const status = typeof data.status === 'string' ? STATUSES[data.status] : undefined;
  if (!status) throw unexpectedResponse('estado de pago desconocido');
  return status;
}

function readAmount(data: JsonObject): Money {
  const value = toNumber(data.amount);
  const currency = data.currency;
  if (value === undefined || typeof currency !== 'string') {
    throw unexpectedResponse('monto o moneda ausentes');
  }
  return { value, currency };
}

/** What dLocal Go credited to the account balance, in the balance's currency. */
function readCredited(amount: unknown, currency: unknown): Money | undefined {
  const value = toNumber(amount);
  return value !== undefined && typeof currency === 'string' ? { value, currency } : undefined;
}

function readPayer(raw: unknown): Payer | undefined {
  if (!isObject(raw)) return undefined;
  const name =
    toText(raw.name) ?? ([toText(raw.first_name), toText(raw.last_name)].filter(Boolean).join(' ') || undefined);
  const type = toText(raw.document_type);
  const number = toText(raw.document);
  const payer: Payer = compact({
    name,
    email: toText(raw.email),
    phone: toText(raw.phone),
    document: type && number ? { type, number } : undefined,
    reference: toText(raw.user_reference),
  });
  return Object.keys(payer).length > 0 ? payer : undefined;
}

function buildPayer(payer: Payer | undefined): JsonObject | undefined {
  if (!payer) return undefined;
  const body = compact({
    name: payer.name,
    email: payer.email,
    phone: payer.phone,
    document_type: payer.document?.type,
    document: payer.document?.number,
    user_reference: payer.reference,
  });
  return Object.keys(body).length > 0 ? body : undefined;
}

/** dLocal Go has no way to pause a subscription: it can only be cancelled. */
function unsupportedPause(operation: string) {
  return async (): Promise<never> => {
    throw new UnsupportedOperationError(NAME, operation, 'pausar ni reanudar suscripciones; solo cancelarlas');
  };
}

const PLAN_ID = /^\d+$/;

/**
 * Builds a subscription from its plan and, when a payer already subscribed, from
 * the dLocal Go subscription made from that plan.
 */
function readSubscription(
  planData: unknown,
  subscription: JsonObject | undefined,
  atCreation?: { externalReference: string; payerEmail: string },
): Subscription {
  if (!isObject(planData)) throw unexpectedResponse('se esperaba un objeto');
  const id = toText(planData.id);
  const value = toNumber(planData.amount);
  const currency = planData.currency;
  const interval = readInterval(planData);
  if (!id || value === undefined || typeof currency !== 'string' || !interval) {
    throw unexpectedResponse('faltan datos del plan de la suscripción');
  }
  const stored = toText(planData.description) ?? '';
  const reference = atCreation?.externalReference ?? REFERENCE_IN_DESCRIPTION.exec(stored)?.[1] ?? '';

  let status: Subscription['status'];
  if (planData.active === false) status = 'cancelled';
  else if (!subscription || subscription.status === 'CREATED') status = 'pending';
  else if (subscription.active === false) status = 'cancelled';
  else if (subscription.status === 'CONFIRMED') status = 'active';
  else throw unexpectedResponse('estado de suscripción desconocido');

  // The reference rides on the link so that every charge carries it back.
  let url: string | undefined;
  const subscribeUrl = toText(planData.subscribe_url);
  if (status === 'pending' && subscribeUrl) {
    const link = new URL(subscribeUrl);
    if (reference) link.searchParams.set('external_id', reference);
    if (atCreation?.payerEmail) link.searchParams.set('email', atCreation.payerEmail);
    url = link.toString();
  }
  return compact({
    id,
    gateway: NAME,
    status,
    amount: { value, currency },
    interval,
    externalReference: reference,
    description: toText(planData.name),
    url,
    nextPaymentAt: status === 'active' ? readDate(subscription?.scheduled_date) : undefined,
    createdAt: readDate(planData.created_at),
  });
}

const EXECUTION_STATUSES: Record<string, PaymentStatus> = {
  COMPLETED: 'paid',
  PENDING: 'pending',
  DECLINED: 'rejected',
};

const FREQUENCY_TYPES = { days: 'DAILY', months: 'MONTHLY' } as const;

/**
 * Each charge of a subscription (an "execution") is not a regular payment in
 * dLocal Go: it is fetched through the subscription. Its payment id here joins
 * the two ids it takes to fetch it: `<execution id>:<dLocal Go subscription id>`.
 */
const EXECUTION_PAYMENT_ID = /^(ST-[A-Za-z0-9_-]+):(\d+)$/;

/**
 * A plan keeps no field for the app's reference, so it travels at the end of the
 * plan's description, after this separator, to read it back later.
 */
const REFERENCE_SEPARATOR = ' · ';
const REFERENCE_IN_DESCRIPTION = / · ([A-Za-z0-9_-]{1,64})$/;

function readInterval(plan: JsonObject): BillingInterval | undefined {
  const value = toNumber(plan.frequency_value) ?? 1;
  if (plan.frequency_type === 'DAILY') return { value, unit: 'days' };
  if (plan.frequency_type === 'WEEKLY') return { value: value * 7, unit: 'days' };
  if (plan.frequency_type === 'MONTHLY') return { value, unit: 'months' };
  if (plan.frequency_type === 'YEARLY') return { value: value * 12, unit: 'months' };
  return undefined;
}

/**
 * Reads a charge of a subscription. An attempt that has not been collected (for
 * example, the card was rejected) comes without the amount and without the app's
 * reference, so both fall back to the plan.
 */
function readExecution(execution: JsonObject, dlocalSubscriptionId: string, plan: unknown): Payment {
  const planData = isObject(plan) ? plan : {};
  const orderId = toText(execution.order_id);
  const status = typeof execution.status === 'string' ? EXECUTION_STATUSES[execution.status] : undefined;
  const value = toNumber(execution.amount_paid) ?? toNumber(planData.amount);
  const currency = execution.currency ?? execution.checkout_currency ?? planData.currency;
  if (!orderId || !status || value === undefined || typeof currency !== 'string') {
    throw unexpectedResponse('faltan datos del cobro de la suscripción o su estado es desconocido');
  }
  const referenceInPlan = REFERENCE_IN_DESCRIPTION.exec(toText(planData.description) ?? '')?.[1];
  return compact({
    id: `${orderId}:${dlocalSubscriptionId}`,
    gateway: NAME,
    kind: 'subscription_charge' as const,
    subscriptionId: toText(planData.id),
    status,
    amount: { value, currency },
    credited: status === 'paid' ? readCredited(execution.amount_received, execution.balance_currency) : undefined,
    externalReference: toText(execution.external_id) ?? referenceInPlan ?? '',
    createdAt: readDate(execution.created_at),
    paidAt: status === 'paid' ? readDate(execution.updated_at) : undefined,
  });
}

/**
 * Creates a dLocal Go gateway. The keys stay inside the instance: they are not
 * read from environment variables nor exposed in errors or properties.
 */
export function createDLocalGoGateway(options: DLocalGoOptions): Gateway {
  const { apiKey, secretKey, environment } = options ?? ({} as DLocalGoOptions);
  if (typeof apiKey !== 'string' || apiKey === '' || typeof secretKey !== 'string' || secretKey === '') {
    throw new InvalidCredentialsError(NAME, 'Faltan apiKey o secretKey de dLocal Go');
  }
  if (!options.baseUrl && !(environment in BASE_URLS)) {
    throw new InvalidRequestError(NAME, 'El ambiente (environment) debe ser "sandbox" o "production"', {
      field: 'environment',
    });
  }
  const baseUrl = (options.baseUrl ?? BASE_URLS[environment]).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 15_000;
  const doFetch = defaultFetch(options.fetch);

  function translateError(
    httpStatus: number,
    data: unknown,
    paymentId?: string,
    subscriptionId?: string,
  ): PaymentsError {
    const body = isObject(data) ? data : {};
    const code = typeof body.code === 'number' ? body.code : Number(body.code);
    const message = toText(body.message) ?? `HTTP ${httpStatus}`;

    if (httpStatus === 401 || code === 3001 || code === 3003) {
      return new InvalidCredentialsError(NAME, `dLocal Go rechazó las credenciales: ${message}`);
    }
    if (paymentId !== undefined && (httpStatus === 404 || code === 4000)) {
      return new PaymentNotFoundError(NAME, paymentId);
    }
    if (subscriptionId !== undefined && (httpStatus === 404 || code === 4001)) {
      return new SubscriptionNotFoundError(NAME, subscriptionId);
    }
    if (httpStatus === 400) {
      const known = KNOWN_REJECTIONS[code];
      // The original text is kept at the end, to search for it in dLocal Go's docs.
      if (known) {
        return new InvalidRequestError(NAME, `${known.message} (dLocal Go: "${message}")`, {
          field: known.field ?? toText(body.param),
        });
      }
      return new InvalidRequestError(NAME, `dLocal Go rechazó la solicitud: ${message}`, {
        field: toText(body.param),
      });
    }
    return new GatewayError(NAME, `Error de dLocal Go: ${message}`, {
      httpStatus,
      retryable: httpStatus === 429 || httpStatus >= 500,
    });
  }

  async function request(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: JsonObject,
    paymentId?: string,
    subscriptionId?: string,
  ): Promise<unknown> {
    const { httpStatus, data } = await requestJson({
      gateway: NAME,
      provider: 'dLocal Go',
      fetch: doFetch,
      url: baseUrl + path,
      method,
      headers: { Authorization: `Bearer ${apiKey}:${secretKey}` },
      body,
      timeoutMs,
    });
    if (httpStatus < 200 || httpStatus >= 300) {
      throw translateError(httpStatus, data, paymentId, subscriptionId);
    }
    if (data === undefined) throw unexpectedResponse('el cuerpo no es JSON');
    return data;
  }

  /** Loads the plan behind a subscription id and the subscription made from it, if any. */
  async function loadSubscription(
    subscriptionId: string,
  ): Promise<{ plan: unknown; subscription: JsonObject | undefined }> {
    validateSubscriptionId(NAME, subscriptionId);
    if (!PLAN_ID.test(subscriptionId)) throw new SubscriptionNotFoundError(NAME, subscriptionId);
    const plan = await request('GET', `/v1/subscription/plan/${subscriptionId}`, undefined, undefined, subscriptionId);
    const path = `/v1/subscription/plan/${subscriptionId}/subscription/all?page=1&page_size=10`;
    const list = await request('GET', path, undefined, undefined, subscriptionId);
    const subscriptions = isObject(list) && Array.isArray(list.data) ? list.data.filter(isObject) : undefined;
    if (!subscriptions) throw unexpectedResponse('se esperaba una lista de suscripciones');
    // One plan per subscription: prefer the one that is running, else the latest.
    return { plan, subscription: subscriptions.find((entry) => entry.active === true) ?? subscriptions.at(-1) };
  }

  return {
    name: NAME,

    async createPaymentLink(linkRequest: CreatePaymentLinkRequest): Promise<PaymentLink> {
      validateLinkRequest(NAME, linkRequest);
      const data = await request(
        'POST',
        '/v1/payments',
        compact({
          amount: linkRequest.amount.value,
          currency: linkRequest.amount.currency,
          country: linkRequest.country,
          order_id: linkRequest.externalReference,
          description: linkRequest.description,
          payer: buildPayer(linkRequest.payer),
          success_url: linkRequest.successUrl,
          back_url: linkRequest.backUrl,
          notification_url: linkRequest.webhookUrl,
          expiration_type: linkRequest.expiration && EXPIRATION_UNITS[linkRequest.expiration.unit],
          expiration_value: linkRequest.expiration?.value,
        }),
      );
      if (!isObject(data)) throw unexpectedResponse('se esperaba un objeto');
      const paymentId = toText(data.id);
      const url = toText(data.redirect_url);
      if (!paymentId || !url) throw unexpectedResponse('faltan el id o la URL de pago');
      const createdAt = readDate(data.created_date);
      return compact({
        linkId: paymentId,
        paymentId,
        url,
        status: readStatus(data),
        amount: readAmount(data),
        externalReference: toText(data.order_id) ?? linkRequest.externalReference,
        createdAt,
        // dLocal Go does not return the expiration date, so it is computed from the request.
        expiresAt: expirationDate(linkRequest.expiration, createdAt ?? Date.now()),
      });
    },

    async getPayment(paymentId: string): Promise<Payment> {
      validatePaymentId(NAME, paymentId);
      const execution = EXECUTION_PAYMENT_ID.exec(paymentId);
      if (execution) {
        const [, executionId, dlocalSubscriptionId] = execution as unknown as [string, string, string];
        const path = `/v1/subscription/${dlocalSubscriptionId}/execution/${encodeURIComponent(executionId)}`;
        const found = await request('GET', path, undefined, paymentId);
        if (!isObject(found)) throw unexpectedResponse('se esperaba un objeto');
        const embedded = isObject(found.subscription) ? found.subscription : {};
        return readExecution(found, dlocalSubscriptionId, embedded.plan);
      }
      const data = await request('GET', `/v1/payments/${encodeURIComponent(paymentId)}`, undefined, paymentId);
      if (!isObject(data)) throw unexpectedResponse('se esperaba un objeto');
      const status = readStatus(data);
      const paid = status === 'paid';
      return compact({
        id: toText(data.id) ?? paymentId,
        gateway: NAME,
        kind: 'payment' as const,
        status,
        amount: readAmount(data),
        credited: paid ? readCredited(data.balance_amount, data.balance_currency) : undefined,
        fee: paid ? readCredited(data.balance_fee, data.balance_currency) : undefined,
        externalReference: toText(data.order_id) ?? '',
        payer: readPayer(data.payer),
        createdAt: readDate(data.created_date),
        paidAt: readDate(data.approved_date),
      });
    },

    async findPaymentByReference(): Promise<Payment | null> {
      throw new UnsupportedOperationError(
        NAME,
        'findPaymentByReference',
        'la búsqueda de pagos por referencia externa',
      );
    },

    async createSubscription(subscriptionRequest: CreateSubscriptionRequest): Promise<Subscription> {
      validateSubscriptionRequest(NAME, subscriptionRequest);
      const { amount, interval, trial, externalReference } = subscriptionRequest;
      if (!subscriptionRequest.country && amount.currency !== 'USD') {
        throw new InvalidRequestError(NAME, 'dLocal Go necesita el país (country) salvo que la moneda sea USD', {
          field: 'country',
        });
      }
      // dLocal Go accepts a free trial on the plan but does not apply it: it charges the
      // full amount when the payer subscribes. Offering it would charge people who were
      // told they had free days, so it is refused.
      if (trial) {
        throw new InvalidRequestError(
          NAME,
          'dLocal Go no aplica el período de prueba gratis: cobra el monto completo al suscribirse',
          { field: 'trial' },
        );
      }
      for (const field of ['startAt', 'endAt'] as const) {
        if (subscriptionRequest[field] !== undefined) {
          throw new InvalidRequestError(NAME, `dLocal Go no permite fijar ${field} en una suscripción`, { field });
        }
      }
      // In dLocal Go a subscription is born when a payer completes a plan's checkout,
      // so each subscription gets its own plan. The plan's id identifies it here.
      const plan = await request(
        'POST',
        '/v1/subscription/plan',
        compact({
          name: subscriptionRequest.description,
          description: `${subscriptionRequest.description}${REFERENCE_SEPARATOR}${externalReference}`,
          country: subscriptionRequest.country,
          currency: amount.currency,
          amount: amount.value,
          frequency_type: FREQUENCY_TYPES[interval.unit],
          frequency_value: interval.value,
          notification_url: subscriptionRequest.webhookUrl,
          success_url: subscriptionRequest.backUrl,
          back_url: subscriptionRequest.backUrl,
          error_url: subscriptionRequest.backUrl,
        }),
      );
      return readSubscription(plan, undefined, {
        externalReference,
        payerEmail: subscriptionRequest.payerEmail,
      });
    },

    async getSubscription(subscriptionId: string): Promise<Subscription> {
      const { plan, subscription } = await loadSubscription(subscriptionId);
      return readSubscription(plan, subscription);
    },

    async cancelSubscription(subscriptionId: string): Promise<Subscription> {
      validateSubscriptionId(NAME, subscriptionId);
      if (!PLAN_ID.test(subscriptionId)) throw new SubscriptionNotFoundError(NAME, subscriptionId);
      // Deactivating the plan cancels the plan and the subscription made from it.
      const plan = await request('PATCH', `/v1/subscription/plan/${subscriptionId}/deactivate`, undefined, undefined, subscriptionId);
      return readSubscription(plan, undefined);
    },

    pauseSubscription: unsupportedPause('pauseSubscription'),
    resumeSubscription: unsupportedPause('resumeSubscription'),

    async listSubscriptionPayments(subscriptionId: string): Promise<Payment[]> {
      const { plan, subscription } = await loadSubscription(subscriptionId);
      const dlocalSubscriptionId = subscription ? toText(subscription.id) : undefined;
      if (!dlocalSubscriptionId) return []; // nobody subscribed yet
      const path = `/v1/subscription/plan/${subscriptionId}/subscription/${dlocalSubscriptionId}/execution/all?page=1&page_size=100`;
      const data = await request('GET', path, undefined, undefined, subscriptionId);
      const executions = isObject(data) && Array.isArray(data.data) ? data.data : undefined;
      if (!executions) throw unexpectedResponse('se esperaba una lista de cobros');
      return executions.filter(isObject).map((execution) => readExecution(execution, dlocalSubscriptionId, plan));
    },

    async verifyWebhook(webhook: IncomingWebhook): Promise<WebhookEvent> {
      const body = bodyToBytes(webhook?.body);
      if (!body) {
        throw new InvalidWebhookError(
          NAME,
          'El cuerpo del aviso debe ser el original sin parsear (string o bytes)',
        );
      }
      const header = readHeader(webhook.headers, 'authorization');
      const signature = header ? WEBHOOK_SIGNATURE.exec(header.trim())?.[1] : undefined;
      if (!signature) throw new InvalidWebhookError(NAME, 'El aviso no trae una firma con el formato esperado');
      // dLocal Go signs the API key immediately followed by the raw body, with the secret key.
      if (!signaturesMatch(hmacSha256Hex(secretKey, apiKey, body), signature)) {
        throw new InvalidWebhookError(NAME, 'La firma del aviso no coincide');
      }

      let data: unknown;
      try {
        data = JSON.parse(body.toString('utf8'));
      } catch (cause) {
        throw new InvalidWebhookError(NAME, 'El cuerpo del aviso no es JSON', { cause });
      }
      const content = isObject(data) ? data : {};
      const paymentId = toText(content.payment_id);
      if (paymentId) return { gateway: NAME, type: 'payment', paymentId };

      // Subscription webhooks: `{ invoiceId, subscriptionId, externalId, mid }`, one per charge.
      const dlocalSubscriptionId = toText(content.subscriptionId);
      const executionId = toText(content.invoiceId);
      if (dlocalSubscriptionId && executionId) {
        return { gateway: NAME, type: 'payment', paymentId: `${executionId}:${dlocalSubscriptionId}` };
      }
      // About a subscription, but not about a charge: nothing to fetch with what it brings.
      if (dlocalSubscriptionId) return { gateway: NAME, type: 'other' };
      throw new InvalidWebhookError(NAME, 'El aviso no indica a qué pago se refiere');
    },

    async getExchangeRate(rateRequest: ExchangeRateRequest): Promise<ExchangeRate> {
      validateExchangeRateRequest(NAME, rateRequest);
      const data = await request('GET', '/v1/currency-exchanges');
      if (!Array.isArray(data)) throw unexpectedResponse('se esperaba una lista de cotizaciones');

      // dLocal Go publishes how many units of each currency equal one US dollar.
      const perDollar = new Map<string, number>([['USD', 1]]);
      for (const row of data) {
        if (!isObject(row) || row.source_currency !== 'USD') continue;
        const value = toNumber(row.value);
        if (typeof row.target_currency === 'string' && value !== undefined && value > 0) {
          perDollar.set(row.target_currency, value);
        }
      }
      const source = perDollar.get(rateRequest.from);
      const target = perDollar.get(rateRequest.to);
      if (source === undefined || target === undefined) {
        const missing = source === undefined ? rateRequest.from : rateRequest.to;
        throw new InvalidRequestError(NAME, `dLocal Go no cotiza la moneda ${missing}`, {
          field: source === undefined ? 'from' : 'to',
        });
      }
      return { from: rateRequest.from, to: rateRequest.to, rate: target / source, fetchedAt: new Date() };
    },
  };
}
