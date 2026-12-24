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
  readUrlParam,
  requestJson,
  signaturesMatch,
  toDate,
  toNumber,
  toText,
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
  IncomingWebhook,
  Payer,
  Payment,
  PaymentKind,
  PaymentLink,
  PaymentStatus,
  Subscription,
  SubscriptionStatus,
  WebhookEvent,
} from './types';

const NAME = 'mercado-pago';
const API_URL = 'https://api.mercadopago.com';

export interface MercadoPagoOptions {
  /**
   * The application's Access Token. Mercado Pago has no separate test server:
   * you test with the Access Token of a test account and charge for real with
   * the production one.
   */
  accessToken: string;
  /**
   * The application's webhook secret (Tus integraciones > Webhooks). Only
   * needed for `verifyWebhook`.
   */
  webhookSecret?: string;
  /** Maximum time per request, in milliseconds. Defaults to 15000. */
  timeoutMs?: number;
  /**
   * `fetch` implementation to use. Defaults to Node's global one.
   * Never take it from untrusted input: it receives the credentials.
   */
  fetch?: typeof fetch;
  /**
   * Overrides the API URL (proxy or your own test server).
   * Never take it from untrusted input: requests, credentials included, go there.
   */
  baseUrl?: string;
}

const REFERENCE = /^[A-Za-z0-9_-]{1,64}$/;
const PAYMENT_ID = /^\d+$/;

function unexpectedResponse(detail: string): GatewayError {
  return new GatewayError(NAME, `Respuesta inesperada de Mercado Pago: ${detail}`);
}

// Verified with real payments: approved, rejected, refunded. The rest of this
// mapping comes from Mercado Pago's documentation only. See VERIFICATION.md.
function readStatus(data: JsonObject): PaymentStatus {
  switch (data.status) {
    case 'approved':
      return 'paid';
    case 'pending':
    case 'in_process':
    case 'authorized':
      return 'pending';
    case 'rejected':
      return 'rejected';
    case 'cancelled':
      // Mercado Pago cancels payments that stayed pending until they expired.
      return data.status_detail === 'expired' ? 'expired' : 'cancelled';
    case 'refunded':
    case 'charged_back':
      return 'refunded';
    case 'in_mediation':
      return 'disputed';
    default:
      throw unexpectedResponse('estado de pago desconocido');
  }
}

function readPayer(raw: unknown): Payer | undefined {
  if (!isObject(raw)) return undefined;
  const identification = isObject(raw.identification) ? raw.identification : {};
  const type = toText(identification.type);
  const number = toText(identification.number);
  const payer: Payer = compact({
    name: [toText(raw.first_name), toText(raw.last_name)].filter(Boolean).join(' ') || undefined,
    email: toText(raw.email),
    phone: isObject(raw.phone) ? toText(raw.phone.number) : undefined,
    document: type && number ? { type, number } : undefined,
  });
  return Object.keys(payer).length > 0 ? payer : undefined;
}

/** What a payment is for, and which subscription it belongs to if any. */
interface PaymentOrigin {
  kind: PaymentKind;
  subscriptionId?: string;
}

function readPayment(data: unknown, origin: PaymentOrigin = { kind: 'payment' }): Payment {
  if (!isObject(data)) throw unexpectedResponse('se esperaba un objeto');
  const id = toText(data.id);
  const value = toNumber(data.transaction_amount);
  const currency = data.currency_id;
  if (!id || value === undefined || typeof currency !== 'string') {
    throw unexpectedResponse('faltan el id, el monto o la moneda del pago');
  }
  const status = readStatus(data);
  // Mercado Pago keeps reporting the net amount after a refund, so it only counts while paid.
  const details = isObject(data.transaction_details) ? data.transaction_details : {};
  const net = status === 'paid' ? toNumber(details.net_received_amount) : undefined;
  const fees = Array.isArray(data.fee_details) ? data.fee_details.filter(isObject) : [];
  const ownFees = fees.filter((fee) => fee.fee_payer === 'collector').map((fee) => toNumber(fee.amount) ?? 0);
  const fee = net !== undefined && fees.length > 0 ? ownFees.reduce((sum, amount) => sum + amount, 0) : undefined;
  return compact({
    id,
    gateway: NAME,
    kind: origin.kind,
    subscriptionId: origin.subscriptionId,
    status,
    amount: { value, currency },
    credited: net !== undefined && net > 0 ? { value: net, currency } : undefined,
    fee: fee !== undefined ? { value: Math.round(fee * 100) / 100, currency } : undefined,
    externalReference: toText(data.external_reference) ?? '',
    payer: readPayer(data.payer),
    createdAt: toDate(data.date_created),
    paidAt: toDate(data.date_approved),
  });
}

const SUBSCRIPTION_STATUSES: Record<string, SubscriptionStatus> = {
  pending: 'pending',
  authorized: 'active',
  paused: 'paused',
  cancelled: 'cancelled',
};

function readInterval(raw: JsonObject): BillingInterval | undefined {
  const value = toNumber(raw.frequency);
  const unit = raw.frequency_type;
  return value !== undefined && (unit === 'days' || unit === 'months') ? { value, unit } : undefined;
}

function readSubscription(data: unknown): Subscription {
  if (!isObject(data)) throw unexpectedResponse('se esperaba un objeto');
  const recurring = isObject(data.auto_recurring) ? data.auto_recurring : {};
  const id = toText(data.id);
  const status = typeof data.status === 'string' ? SUBSCRIPTION_STATUSES[data.status] : undefined;
  const value = toNumber(recurring.transaction_amount);
  const currency = recurring.currency_id;
  const interval = readInterval(recurring);
  if (!id || !status || value === undefined || typeof currency !== 'string' || !interval) {
    throw unexpectedResponse('faltan datos de la suscripción o su estado es desconocido');
  }
  return compact({
    id,
    gateway: NAME,
    status,
    amount: { value, currency },
    interval,
    externalReference: toText(data.external_reference) ?? '',
    description: toText(data.reason),
    // The checkout link only makes sense while the payer has not authorised yet.
    url: status === 'pending' ? toText(data.init_point) : undefined,
    nextPaymentAt: toDate(data.next_payment_date),
    createdAt: toDate(data.date_created),
  });
}

function buildPayer(payer: Payer | undefined): JsonObject | undefined {
  if (!payer) return undefined;
  const body = compact({
    name: payer.name,
    email: payer.email,
    phone: payer.phone ? { number: payer.phone } : undefined,
    identification: payer.document ? { type: payer.document.type, number: payer.document.number } : undefined,
  });
  return Object.keys(body).length > 0 ? body : undefined;
}

/**
 * Rejections Mercado Pago answers in English, with their meaning in Spanish and
 * the request field they point at. Taken from real answers.
 */
const KNOWN_REJECTIONS: { pattern: RegExp; message: (match: RegExpExecArray) => string; field?: string }[] = [
  {
    pattern: /Both payer and collector must be real or test users/i,
    message: () =>
      'La cuenta del pagador y la del vendedor tienen que ser las dos reales o las dos de prueba',
    field: 'payerEmail',
  },
  {
    pattern: /Payer is associated with a different site/i,
    message: () =>
      'El email del pagador no corresponde a una cuenta de Mercado Pago del mismo país que el vendedor',
    field: 'payerEmail',
  },
  {
    pattern: /Invalid transition from (\w+) to (\w+)/i,
    message: (match) => `Mercado Pago no permite pasar una suscripción de "${match[1]}" a "${match[2]}"`,
    field: 'status',
  },
  {
    pattern: /You cannot authorize a preapproval, only the payer can/i,
    message: () => 'Solo el pagador puede autorizar la suscripción',
    field: 'status',
  },
  {
    pattern: /You can ?not modify a cancelled preapproval/i,
    message: () => 'La suscripción está cancelada y ya no se puede modificar',
    field: 'status',
  },
];

/** Splits `ts=...,v1=...` from the `x-signature` header. */
function readSignature(header: string | undefined): { ts: string; v1: string } | undefined {
  if (!header) return undefined;
  let ts: string | undefined;
  let v1: string | undefined;
  for (const part of header.split(',')) {
    const cut = part.indexOf('=');
    if (cut === -1) continue;
    const key = part.slice(0, cut).trim().toLowerCase();
    const value = part.slice(cut + 1).trim();
    if (key === 'ts') ts = value;
    else if (key === 'v1') v1 = value;
  }
  if (!ts || !/^\d+$/.test(ts) || !v1 || !/^[0-9a-fA-F]{64}$/.test(v1)) return undefined;
  return { ts, v1 };
}

/**
 * Creates a Mercado Pago gateway (Checkout Pro). The credentials stay inside
 * the instance: they are not read from environment variables nor exposed.
 */
export function createMercadoPagoGateway(options: MercadoPagoOptions): Gateway {
  const { accessToken, webhookSecret } = options ?? ({} as MercadoPagoOptions);
  if (typeof accessToken !== 'string' || accessToken === '') {
    throw new InvalidCredentialsError(NAME, 'Falta el accessToken de Mercado Pago');
  }
  const baseUrl = (options.baseUrl ?? API_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 15_000;
  const doFetch = defaultFetch(options.fetch);

  function translateError(
    httpStatus: number,
    data: unknown,
    paymentId?: string,
    subscriptionId?: string,
  ): PaymentsError {
    const body = isObject(data) ? data : {};
    const message = toText(body.message) ?? toText(body.error) ?? `HTTP ${httpStatus}`;
    const hints = `${toText(body.message) ?? ''} ${toText(body.error) ?? ''} ${toText(body.code) ?? ''}`;

    if (httpStatus === 401 || httpStatus === 403 || /invalid_(access_)?token|access_token/i.test(hints)) {
      return new InvalidCredentialsError(NAME, `Mercado Pago rechazó las credenciales: ${message}`);
    }
    if (paymentId !== undefined && httpStatus === 404) return new PaymentNotFoundError(NAME, paymentId);
    if (subscriptionId !== undefined && httpStatus === 404) {
      return new SubscriptionNotFoundError(NAME, subscriptionId);
    }
    if (httpStatus === 400) {
      for (const known of KNOWN_REJECTIONS) {
        const match = known.pattern.exec(message);
        // The original text is kept at the end, to search for it in Mercado Pago's docs.
        if (match) {
          return new InvalidRequestError(NAME, `${known.message(match)} (Mercado Pago: "${message}")`, {
            field: known.field,
          });
        }
      }
      return new InvalidRequestError(NAME, `Mercado Pago rechazó la solicitud: ${message}`);
    }
    return new GatewayError(NAME, `Error de Mercado Pago: ${message}`, {
      httpStatus,
      retryable: httpStatus === 429 || httpStatus >= 500,
    });
  }

  async function request(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: JsonObject,
    paymentId?: string,
    subscriptionId?: string,
  ): Promise<unknown> {
    const { httpStatus, data } = await requestJson({
      gateway: NAME,
      provider: 'Mercado Pago',
      fetch: doFetch,
      url: baseUrl + path,
      method,
      headers: { Authorization: `Bearer ${accessToken}` },
      body,
      timeoutMs,
    });
    if (httpStatus < 200 || httpStatus >= 300) {
      throw translateError(httpStatus, data, paymentId, subscriptionId);
    }
    if (data === undefined) throw unexpectedResponse('el cuerpo no es JSON');
    return data;
  }

  /**
   * Works out what a payment is for. A payment that does not come from a checkout
   * link is either a subscription charge or the card validation Mercado Pago makes
   * when a subscription is authorised; the two look the same on the payment itself,
   * so Mercado Pago is asked whether it is a registered charge of a subscription.
   */
  async function findOrigin(raw: JsonObject): Promise<PaymentOrigin> {
    const metadata = isObject(raw.metadata) ? raw.metadata : {};
    const recurring = toText(metadata.preapproval_id);
    if (recurring) return { kind: 'subscription_charge', subscriptionId: recurring };

    // Payments made through a payment link carry the order and the checkout they came from.
    const fromCheckout =
      (isObject(raw.order) && toText(raw.order.id) !== undefined) || isObject(raw.point_of_interaction);
    const id = toText(raw.id);
    if (fromCheckout || !id) return { kind: 'payment' };

    const query = new URLSearchParams({ payment_id: id });
    const data = await request('GET', `/authorized_payments/search?${query.toString()}`);
    const results = isObject(data) && Array.isArray(data.results) ? data.results : undefined;
    if (!results) throw unexpectedResponse('se esperaba una lista de cobros');
    const charge = results.find(
      (row): row is JsonObject => isObject(row) && isObject(row.payment) && toText(row.payment.id) === id,
    );
    if (charge) return compact({ kind: 'subscription_charge' as const, subscriptionId: toText(charge.preapproval_id) });

    // Not a registered charge. Mercado Pago creates the card validation as an
    // all-or-nothing payment (`binary_mode`), outside any checkout.
    return { kind: raw.binary_mode === true ? 'card_validation' : 'payment' };
  }

  async function updateSubscription(subscriptionId: string, status: string): Promise<Subscription> {
    validateSubscriptionId(NAME, subscriptionId);
    const path = `/preapproval/${encodeURIComponent(subscriptionId)}`;
    return readSubscription(await request('PUT', path, { status }, undefined, subscriptionId));
  }

  return {
    name: NAME,

    async createPaymentLink(linkRequest: CreatePaymentLinkRequest): Promise<PaymentLink> {
      validateLinkRequest(NAME, linkRequest);
      if (!REFERENCE.test(linkRequest.externalReference)) {
        throw new InvalidRequestError(
          NAME,
          'Mercado Pago solo acepta referencias de hasta 64 caracteres con letras, números, guiones y guiones bajos',
          { field: 'externalReference' },
        );
      }
      const now = Date.now();
      const expiresAt = expirationDate(linkRequest.expiration, now);
      const success = linkRequest.successUrl ?? linkRequest.backUrl;
      const back = linkRequest.backUrl ?? linkRequest.successUrl;

      const data = await request(
        'POST',
        '/checkout/preferences',
        compact({
          items: [
            {
              id: linkRequest.externalReference,
              title: linkRequest.description ?? `Pago ${linkRequest.externalReference}`,
              quantity: 1,
              unit_price: linkRequest.amount.value,
              currency_id: linkRequest.amount.currency,
            },
          ],
          external_reference: linkRequest.externalReference,
          payer: buildPayer(linkRequest.payer),
          back_urls: success ? { success, pending: success, failure: back } : undefined,
          auto_return: linkRequest.successUrl ? 'approved' : undefined,
          notification_url: linkRequest.webhookUrl,
          expires: expiresAt ? true : undefined,
          expiration_date_from: expiresAt ? new Date(now).toISOString() : undefined,
          expiration_date_to: expiresAt?.toISOString(),
        }),
      );
      if (!isObject(data)) throw unexpectedResponse('se esperaba un objeto');
      const linkId = toText(data.id);
      const url = toText(data.init_point);
      if (!linkId || !url) throw unexpectedResponse('faltan el id o la URL de pago');
      // No payment exists yet: Mercado Pago creates it when the payer pays.
      return compact({
        linkId,
        url,
        status: 'pending' as const,
        amount: { ...linkRequest.amount },
        externalReference: toText(data.external_reference) ?? linkRequest.externalReference,
        createdAt: toDate(data.date_created),
        // What Mercado Pago stored wins over what was asked for.
        expiresAt: data.expires === false ? undefined : (toDate(data.expiration_date_to) ?? expiresAt),
      });
    },

    async getPayment(paymentId: string): Promise<Payment> {
      validatePaymentId(NAME, paymentId);
      // Payment ids are numeric; anything else (such as a link id) is not a payment.
      if (!PAYMENT_ID.test(paymentId)) throw new PaymentNotFoundError(NAME, paymentId);
      const data = await request('GET', `/v1/payments/${paymentId}`, undefined, paymentId);
      if (!isObject(data)) throw unexpectedResponse('se esperaba un objeto');
      return readPayment(data, await findOrigin(data));
    },

    async findPaymentByReference(externalReference: string): Promise<Payment | null> {
      if (typeof externalReference !== 'string' || externalReference.trim() === '') {
        throw new InvalidRequestError(NAME, 'La referencia externa es obligatoria', {
          field: 'externalReference',
        });
      }
      const query = new URLSearchParams({
        external_reference: externalReference,
        sort: 'date_created',
        criteria: 'desc',
      });
      let data = await request('GET', `/v1/payments/search?${query.toString()}`);
      // The docs example wraps the result in an array; accept both shapes.
      if (Array.isArray(data)) data = data[0];
      const results = isObject(data) && Array.isArray(data.results) ? data.results : undefined;
      if (!results) throw unexpectedResponse('se esperaba una lista de pagos');

      const payments: Payment[] = [];
      for (const row of results) {
        if (!isObject(row) || toText(row.external_reference) !== externalReference) continue;
        const origin = await findOrigin(row);
        // A card validation is not a payment for anything: it never answers this question.
        if (origin.kind !== 'card_validation') payments.push(readPayment(row, origin));
      }
      return payments.find((payment) => payment.status === 'paid') ?? payments[0] ?? null;
    },

    async createSubscription(subscriptionRequest: CreateSubscriptionRequest): Promise<Subscription> {
      validateSubscriptionRequest(NAME, subscriptionRequest);
      const { interval, trial } = subscriptionRequest;
      const data = await request('POST', '/preapproval', {
        reason: subscriptionRequest.description,
        external_reference: subscriptionRequest.externalReference,
        payer_email: subscriptionRequest.payerEmail,
        back_url: subscriptionRequest.backUrl,
        // `pending`: the payer chooses how to pay on Mercado Pago's page.
        status: 'pending',
        auto_recurring: compact({
          frequency: interval.value,
          frequency_type: interval.unit,
          transaction_amount: subscriptionRequest.amount.value,
          currency_id: subscriptionRequest.amount.currency,
          start_date: subscriptionRequest.startAt?.toISOString(),
          end_date: subscriptionRequest.endAt?.toISOString(),
          free_trial: trial ? { frequency: trial.value, frequency_type: trial.unit } : undefined,
        }),
      });
      return readSubscription(data);
    },

    async getSubscription(subscriptionId: string): Promise<Subscription> {
      validateSubscriptionId(NAME, subscriptionId);
      const path = `/preapproval/${encodeURIComponent(subscriptionId)}`;
      return readSubscription(await request('GET', path, undefined, undefined, subscriptionId));
    },

    cancelSubscription: (subscriptionId: string) => updateSubscription(subscriptionId, 'cancelled'),
    pauseSubscription: (subscriptionId: string) => updateSubscription(subscriptionId, 'paused'),
    resumeSubscription: (subscriptionId: string) => updateSubscription(subscriptionId, 'authorized'),

    async listSubscriptionPayments(subscriptionId: string): Promise<Payment[]> {
      validateSubscriptionId(NAME, subscriptionId);
      const query = new URLSearchParams({ preapproval_id: subscriptionId });
      const data = await request('GET', `/authorized_payments/search?${query.toString()}`);
      const results = isObject(data) && Array.isArray(data.results) ? data.results : undefined;
      if (!results) throw unexpectedResponse('se esperaba una lista de cobros');

      const payments: Payment[] = [];
      for (const charge of results) {
        // A charge that is only scheduled has no payment yet.
        if (!isObject(charge) || !isObject(charge.payment) || toText(charge.payment.id) === undefined) continue;
        payments.push(
          readPayment(
            {
              id: charge.payment.id,
              status: charge.payment.status,
              status_detail: charge.payment.status_detail,
              transaction_amount: charge.transaction_amount,
              currency_id: charge.currency_id,
              external_reference: charge.external_reference,
              date_created: charge.date_created,
            },
            { kind: 'subscription_charge', subscriptionId: toText(charge.preapproval_id) ?? subscriptionId },
          ),
        );
      }
      return payments;
    },

    async verifyWebhook(webhook: IncomingWebhook): Promise<WebhookEvent> {
      if (typeof webhookSecret !== 'string' || webhookSecret === '') {
        throw new InvalidCredentialsError(
          NAME,
          'Para verificar avisos hay que pasar webhookSecret al crear la pasarela',
        );
      }
      const body = bodyToBytes(webhook?.body);
      if (!body) {
        throw new InvalidWebhookError(
          NAME,
          'El cuerpo del aviso debe ser el original sin parsear (string o bytes)',
        );
      }
      let data: unknown;
      try {
        data = body.length === 0 ? {} : JSON.parse(body.toString('utf8'));
      } catch (cause) {
        throw new InvalidWebhookError(NAME, 'El cuerpo del aviso no es JSON', { cause });
      }
      const content = isObject(data) ? data : {};

      // Mercado Pago sends every event twice: as a signed webhook (`?data.id=...&type=...`)
      // and through its legacy feed, IPN (`?id=...&topic=...`, body `{ resource, topic }`).
      // The legacy copy cannot be verified with the webhook secret, so it is accepted and
      // ignored: it never identifies a payment. The signed copy is the one that counts.
      const isLegacyFeed =
        readUrlParam(webhook.url, 'data.id') === undefined &&
        !isObject(content.data) &&
        (readUrlParam(webhook.url, 'topic') !== undefined || content.topic !== undefined);
      if (isLegacyFeed) return { gateway: NAME, type: 'other' };

      const signature = readSignature(readHeader(webhook.headers, 'x-signature'));
      if (!signature) throw new InvalidWebhookError(NAME, 'El aviso no trae una firma con el formato esperado');

      // Mercado Pago does not sign the body: it signs the id sent in the URL, the
      // request id and the timestamp. So the payment id is taken from the signed value.
      // The body's id is only a fallback for callers that did not pass the URL.
      const requestId = readHeader(webhook.headers, 'x-request-id')?.trim() || undefined;
      const signedId =
        readUrlParam(webhook.url, 'data.id') ?? (isObject(content.data) ? toText(content.data.id) : undefined);

      const isSignedWith = (id: string | undefined): boolean => {
        const manifest =
          [id && `id:${id}`, requestId && `request-id:${requestId}`, `ts:${signature.ts}`]
            .filter(Boolean)
            .join(';') + ';';
        return signaturesMatch(hmacSha256Hex(webhookSecret, manifest), signature.v1);
      };
      // Alphanumeric ids are signed in lowercase, so try that form too.
      if (!isSignedWith(signedId) && !(signedId !== undefined && isSignedWith(signedId.toLowerCase()))) {
        throw new InvalidWebhookError(NAME, 'La firma del aviso no coincide');
      }

      const type = toText(content.type) ?? readUrlParam(webhook.url, 'type');
      if (type === 'payment' && signedId) return { gateway: NAME, type: 'payment', paymentId: signedId };
      // Sent when a subscription is authorised, paused, resumed or cancelled. Its charges
      // arrive as regular `payment` webhooks carrying the subscription's external reference.
      if (type === 'subscription_preapproval' && signedId) {
        return { gateway: NAME, type: 'subscription', subscriptionId: signedId };
      }
      return { gateway: NAME, type: 'other' };
    },

    async getExchangeRate(): Promise<ExchangeRate> {
      throw new UnsupportedOperationError(NAME, 'getExchangeRate', 'cotizaciones');
    },
  };
}
