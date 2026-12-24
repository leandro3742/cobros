import {
  GatewayError,
  InvalidCredentialsError,
  InvalidRequestError,
  InvalidWebhookError,
  PaymentNotFoundError,
  PaymentsError,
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
} from './internal';
import type {
  CreatePaymentLinkRequest,
  ExchangeRate,
  ExchangeRateRequest,
  IncomingWebhook,
  Money,
  Payer,
  Payment,
  PaymentLink,
  PaymentStatus,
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

/** Subscriptions are not implemented for dLocal Go. */
function unsupportedSubscriptions(operation: string) {
  return async (): Promise<never> => {
    throw new UnsupportedOperationError(NAME, operation, 'suscripciones');
  };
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

  function translateError(httpStatus: number, data: unknown, paymentId?: string): PaymentsError {
    const body = isObject(data) ? data : {};
    const code = typeof body.code === 'number' ? body.code : Number(body.code);
    const message = toText(body.message) ?? `HTTP ${httpStatus}`;

    if (httpStatus === 401 || code === 3001 || code === 3003) {
      return new InvalidCredentialsError(NAME, `dLocal Go rechazó las credenciales: ${message}`);
    }
    if (paymentId !== undefined && (httpStatus === 404 || code === 4000)) {
      return new PaymentNotFoundError(NAME, paymentId);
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

  async function request(method: 'GET' | 'POST', path: string, body?: JsonObject, paymentId?: string): Promise<unknown> {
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
    if (httpStatus < 200 || httpStatus >= 300) throw translateError(httpStatus, data, paymentId);
    if (data === undefined) throw unexpectedResponse('el cuerpo no es JSON');
    return data;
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
      const data = await request('GET', `/v1/payments/${encodeURIComponent(paymentId)}`, undefined, paymentId);
      if (!isObject(data)) throw unexpectedResponse('se esperaba un objeto');
      return compact({
        id: toText(data.id) ?? paymentId,
        gateway: NAME,
        kind: 'payment' as const,
        status: readStatus(data),
        amount: readAmount(data),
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

    createSubscription: unsupportedSubscriptions('createSubscription'),
    getSubscription: unsupportedSubscriptions('getSubscription'),
    cancelSubscription: unsupportedSubscriptions('cancelSubscription'),
    pauseSubscription: unsupportedSubscriptions('pauseSubscription'),
    resumeSubscription: unsupportedSubscriptions('resumeSubscription'),
    listSubscriptionPayments: unsupportedSubscriptions('listSubscriptionPayments'),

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
      const paymentId = isObject(data) ? toText(data.payment_id) : undefined;
      if (!paymentId) throw new InvalidWebhookError(NAME, 'El aviso no indica a qué pago se refiere');
      return { gateway: NAME, type: 'payment', paymentId };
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
