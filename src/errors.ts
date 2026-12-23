export type ErrorCode =
  | 'invalid_credentials'
  | 'payment_not_found'
  | 'subscription_not_found'
  | 'invalid_webhook'
  | 'invalid_request'
  | 'unsupported_operation'
  | 'gateway_error';

/** Base class of every error thrown by this library. Messages are in Spanish. */
export class PaymentsError extends Error {
  readonly code: ErrorCode;
  /** Name of the gateway where it happened. */
  readonly gateway: string;

  constructor(code: ErrorCode, gateway: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
    this.gateway = gateway;
  }
}

/** The gateway rejected the credentials, or a required credential is missing. */
export class InvalidCredentialsError extends PaymentsError {
  constructor(gateway: string, message = 'Credenciales inválidas', options?: { cause?: unknown }) {
    super('invalid_credentials', gateway, message, options);
  }
}

/** No payment with that identifier exists in the gateway. */
export class PaymentNotFoundError extends PaymentsError {
  readonly paymentId: string;

  constructor(gateway: string, paymentId: string, options?: { cause?: unknown }) {
    super('payment_not_found', gateway, `Pago no encontrado: ${paymentId}`, options);
    this.paymentId = paymentId;
  }
}

/** No subscription with that identifier exists in the gateway. */
export class SubscriptionNotFoundError extends PaymentsError {
  readonly subscriptionId: string;

  constructor(gateway: string, subscriptionId: string, options?: { cause?: unknown }) {
    super('subscription_not_found', gateway, `Suscripción no encontrada: ${subscriptionId}`, options);
    this.subscriptionId = subscriptionId;
  }
}

/** The webhook has no valid signature, or its content cannot be read. */
export class InvalidWebhookError extends PaymentsError {
  constructor(gateway: string, message = 'Aviso no válido', options?: { cause?: unknown }) {
    super('invalid_webhook', gateway, message, options);
  }
}

/** The data sent is not acceptable: amount, currency, duplicated reference, etc. */
export class InvalidRequestError extends PaymentsError {
  /** The field that caused the rejection, when known. */
  readonly field?: string;

  constructor(gateway: string, message: string, options?: { field?: string; cause?: unknown }) {
    super('invalid_request', gateway, message, options);
    this.field = options?.field;
  }
}

/** The gateway does not offer that operation. */
export class UnsupportedOperationError extends PaymentsError {
  readonly operation: string;

  constructor(gateway: string, operation: string, description: string) {
    super('unsupported_operation', gateway, `La pasarela ${gateway} no ofrece ${description}`);
    this.operation = operation;
  }
}

/** A failure on the gateway's side: outage, timeout, rate limit, unexpected response. */
export class GatewayError extends PaymentsError {
  /** `true` when retrying later makes sense (network, timeout, 429, 5xx). */
  readonly retryable: boolean;
  readonly httpStatus?: number;

  constructor(
    gateway: string,
    message: string,
    options?: { retryable?: boolean; httpStatus?: number; cause?: unknown },
  ) {
    super('gateway_error', gateway, message, options);
    this.retryable = options?.retryable ?? false;
    this.httpStatus = options?.httpStatus;
  }
}

const CODES: readonly string[] = [
  'invalid_credentials',
  'payment_not_found',
  'subscription_not_found',
  'invalid_webhook',
  'invalid_request',
  'unsupported_operation',
  'gateway_error',
];

/**
 * Tells whether a value is an error from this library. Useful when `instanceof`
 * is not enough, for example when two copies of the package are loaded.
 */
export function isPaymentsError(value: unknown): value is PaymentsError {
  if (value instanceof PaymentsError) return true;
  if (!(value instanceof Error)) return false;
  const candidate = value as { code?: unknown; gateway?: unknown };
  return (
    typeof candidate.code === 'string' && CODES.includes(candidate.code) && typeof candidate.gateway === 'string'
  );
}
