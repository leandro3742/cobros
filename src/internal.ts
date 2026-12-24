import { createHmac, timingSafeEqual } from 'node:crypto';
import { GatewayError, InvalidRequestError } from './errors';
import type {
  BillingInterval,
  CreatePaymentLinkRequest,
  CreateSubscriptionRequest,
  ExchangeRateRequest,
  Expiration,
  IncomingWebhook,
} from './types';

const CURRENCY = /^[A-Z]{3}$/;
const COUNTRY = /^[A-Z]{2}$/;

function validateCurrency(gateway: string, currency: unknown, field: string): void {
  if (typeof currency !== 'string' || !CURRENCY.test(currency)) {
    throw new InvalidRequestError(
      gateway,
      `La moneda debe ser un código ISO 4217 en mayúsculas (campo ${field})`,
      { field },
    );
  }
}

export function validateLinkRequest(gateway: string, request: CreatePaymentLinkRequest): void {
  const value = request?.amount?.value;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new InvalidRequestError(gateway, 'El monto debe ser un número mayor que cero', {
      field: 'amount.value',
    });
  }
  validateCurrency(gateway, request.amount.currency, 'amount.currency');
  const reference = request.externalReference;
  if (typeof reference !== 'string' || reference.trim() === '' || reference.length > 128) {
    throw new InvalidRequestError(
      gateway,
      'La referencia externa es obligatoria y no puede superar los 128 caracteres',
      { field: 'externalReference' },
    );
  }
  if (request.country !== undefined && !COUNTRY.test(request.country)) {
    throw new InvalidRequestError(
      gateway,
      'El país debe ser un código ISO 3166-1 de dos letras en mayúsculas',
      { field: 'country' },
    );
  }
  const expiration = request.expiration;
  if (expiration && (!Number.isInteger(expiration.value) || expiration.value <= 0)) {
    throw new InvalidRequestError(gateway, 'El vencimiento debe ser un entero mayor que cero', {
      field: 'expiration.value',
    });
  }
}

function validateInterval(gateway: string, interval: BillingInterval | undefined, field: string): void {
  const validUnit = interval?.unit === 'days' || interval?.unit === 'months';
  if (!interval || !validUnit || !Number.isInteger(interval.value) || interval.value <= 0) {
    throw new InvalidRequestError(
      gateway,
      `El intervalo (${field}) debe tener un valor entero mayor que cero y la unidad "days" o "months"`,
      { field },
    );
  }
}

export function validateSubscriptionRequest(gateway: string, request: CreateSubscriptionRequest): void {
  const value = request?.amount?.value;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new InvalidRequestError(gateway, 'El monto debe ser un número mayor que cero', {
      field: 'amount.value',
    });
  }
  validateCurrency(gateway, request.amount.currency, 'amount.currency');
  validateInterval(gateway, request.interval, 'interval');
  if (request.trial !== undefined) validateInterval(gateway, request.trial, 'trial');
  const reference = request.externalReference;
  if (typeof reference !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(reference)) {
    throw new InvalidRequestError(
      gateway,
      'La referencia externa es obligatoria: hasta 64 caracteres con letras, números, guiones y guiones bajos',
      { field: 'externalReference' },
    );
  }
  const description = request.description;
  if (typeof description !== 'string' || description.trim() === '' || description.length > 60) {
    throw new InvalidRequestError(gateway, 'La descripción es obligatoria y no puede superar los 60 caracteres', {
      field: 'description',
    });
  }
  if (typeof request.payerEmail !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(request.payerEmail)) {
    throw new InvalidRequestError(gateway, 'El email del pagador es obligatorio y debe ser válido', {
      field: 'payerEmail',
    });
  }
  if (typeof request.backUrl !== 'string' || !/^https:\/\/\S+$/.test(request.backUrl)) {
    throw new InvalidRequestError(gateway, 'La URL de retorno (backUrl) es obligatoria y debe ser https', {
      field: 'backUrl',
    });
  }
  if (request.country !== undefined && !COUNTRY.test(request.country)) {
    throw new InvalidRequestError(
      gateway,
      'El país debe ser un código ISO 3166-1 de dos letras en mayúsculas',
      { field: 'country' },
    );
  }
  if (request.webhookUrl !== undefined && !/^https:\/\/\S+$/.test(request.webhookUrl)) {
    throw new InvalidRequestError(gateway, 'La URL de avisos (webhookUrl) debe ser https', {
      field: 'webhookUrl',
    });
  }
  for (const field of ['startAt', 'endAt'] as const) {
    const date = request[field];
    if (date !== undefined && !(date instanceof Date && !Number.isNaN(date.getTime()))) {
      throw new InvalidRequestError(gateway, `La fecha ${field} no es válida`, { field });
    }
  }
  if (request.startAt && request.endAt && request.endAt <= request.startAt) {
    throw new InvalidRequestError(gateway, 'La fecha de fin (endAt) debe ser posterior a la de inicio', {
      field: 'endAt',
    });
  }
}

export function validateSubscriptionId(gateway: string, subscriptionId: unknown): asserts subscriptionId is string {
  if (typeof subscriptionId !== 'string' || subscriptionId.trim() === '') {
    throw new InvalidRequestError(gateway, 'El identificador de la suscripción es obligatorio', {
      field: 'subscriptionId',
    });
  }
}

export function validateExchangeRateRequest(gateway: string, request: ExchangeRateRequest): void {
  validateCurrency(gateway, request?.from, 'from');
  validateCurrency(gateway, request.to, 'to');
}

export function validatePaymentId(gateway: string, paymentId: unknown): asserts paymentId is string {
  if (typeof paymentId !== 'string' || paymentId.trim() === '') {
    throw new InvalidRequestError(gateway, 'El identificador del pago es obligatorio', {
      field: 'paymentId',
    });
  }
}

/** Reads a header case-insensitively, from `Headers` or a plain object. */
export function readHeader(headers: IncomingWebhook['headers'] | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== wanted) continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  }
  return undefined;
}

export function bodyToBytes(body: unknown): Buffer | undefined {
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return undefined;
}

export function hmacSha256Hex(key: string, ...parts: (string | Uint8Array)[]): string {
  const hmac = createHmac('sha256', key);
  for (const part of parts) hmac.update(part);
  return hmac.digest('hex');
}

/** Compares two hex signatures in constant time. */
export function signaturesMatch(expectedHex: string, receivedHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'hex');
  const received = Buffer.from(receivedHex, 'hex');
  return expected.length === received.length && timingSafeEqual(expected, received);
}

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function toText(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') return value;
  if (typeof value === 'number') return String(value);
  return undefined;
}

export function toNumber(value: unknown): number | undefined {
  const result = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof result === 'number' && Number.isFinite(result) ? result : undefined;
}

export function toDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const result = new Date(value);
  return Number.isNaN(result.getTime()) ? undefined : result;
}

/** Removes keys whose value is `undefined`, in place. */
export function compact<T extends JsonObject>(object: T): T {
  for (const key of Object.keys(object)) {
    if (object[key] === undefined) delete object[key];
  }
  return object;
}

const EXPIRATION_MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;

/** The moment a requested expiration is reached, counted from `from`. */
export function expirationDate(expiration: Expiration | undefined, from: Date | number): Date | undefined {
  if (!expiration) return undefined;
  return new Date(new Date(from).getTime() + expiration.value * EXPIRATION_MS[expiration.unit]);
}

/** Reads a query parameter from a request URL, absolute or path-only. */
export function readUrlParam(url: string | undefined, name: string): string | undefined {
  if (typeof url !== 'string' || url === '') return undefined;
  try {
    return new URL(url, 'http://local.invalid').searchParams.get(name) ?? undefined;
  } catch {
    return undefined;
  }
}

export interface HttpRequest {
  /** Gateway name, for errors. */
  gateway: string;
  /** Provider name as shown in messages. */
  provider: string;
  fetch: typeof fetch;
  url: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  headers: Record<string, string>;
  body?: JsonObject;
  timeoutMs: number;
}

/**
 * Sends a request and returns the HTTP status and the parsed body (`undefined`
 * when it is not JSON). Network failures and timeouts become `GatewayError`.
 */
export async function requestJson(request: HttpRequest): Promise<{ httpStatus: number; data: unknown }> {
  let httpStatus: number;
  let responseText: string;
  try {
    const response = await request.fetch(request.url, {
      method: request.method,
      headers: {
        ...request.headers,
        Accept: 'application/json',
        ...(request.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: request.body ? JSON.stringify(request.body) : undefined,
      signal: AbortSignal.timeout(request.timeoutMs),
    });
    httpStatus = response.status;
    responseText = await response.text();
  } catch (cause) {
    const timedOut = cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError');
    throw new GatewayError(
      request.gateway,
      timedOut ? `${request.provider} no respondió a tiempo` : `No se pudo conectar con ${request.provider}`,
      { retryable: true, cause },
    );
  }
  let data: unknown;
  try {
    data = responseText === '' ? undefined : JSON.parse(responseText);
  } catch {
    data = undefined;
  }
  return { httpStatus, data };
}

export function defaultFetch(custom: typeof fetch | undefined): typeof fetch {
  return custom ?? ((input, init) => globalThis.fetch(input, init));
}
