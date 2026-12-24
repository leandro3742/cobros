/** ISO 4217 currency code in uppercase, e.g. `"UYU"`, `"USD"`, `"BRL"`. */
export type Currency = string;

/**
 * An amount of money in major units (pesos, dollars; not cents).
 * Example: `{ value: 1500.5, currency: "UYU" }`.
 */
export interface Money {
  value: number;
  currency: Currency;
}

export const PAYMENT_STATUSES = [
  'pending',
  'paid',
  'rejected',
  'expired',
  'cancelled',
  'refunded',
  'disputed',
] as const;

/**
 * Status of a payment, the same for every gateway.
 *
 * - `refunded`: the money went back to the payer (refund or chargeback).
 * - `disputed`: the payer opened a claim on a payment that was already collected.
 */
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export interface PayerDocument {
  /** Document type for the payer's country, e.g. `"CI"`, `"DNI"`, `"CPF"`. */
  type: string;
  number: string;
}

export interface Payer {
  name?: string;
  email?: string;
  phone?: string;
  document?: PayerDocument;
  /** The payer's identifier in the app that is charging. */
  reference?: string;
}

export interface Expiration {
  value: number;
  unit: 'minutes' | 'hours' | 'days';
}

export interface CreatePaymentLinkRequest {
  amount: Money;
  /**
   * The charge's identifier in your app (order number, invoice id). It must be
   * unique, and it is how you match a payment to your own record on every
   * gateway. Use only letters, digits, hyphens and underscores, up to 64 chars.
   */
  externalReference: string;
  description?: string;
  /** Payer's country, ISO 3166-1 alpha-2 (`"UY"`, `"AR"`). */
  country?: string;
  payer?: Payer;
  /** Where the payer lands after a successful payment. */
  successUrl?: string;
  /** Where the payer lands when leaving the checkout without paying. */
  backUrl?: string;
  /** Where the gateway sends webhooks for this payment. */
  webhookUrl?: string;
  expiration?: Expiration;
}

export interface PaymentLink {
  /** The link's identifier in the gateway. */
  linkId: string;
  /**
   * The payment's identifier, only when the gateway assigns it at creation.
   * On some gateways the payment is born when the payer pays; there it arrives
   * in the webhook or is looked up with `findPaymentByReference`.
   */
  paymentId?: string;
  /** URL to send the payer to. */
  url: string;
  status: PaymentStatus;
  amount: Money;
  externalReference: string;
  createdAt?: Date;
  /**
   * When the link stops accepting payments, if an `expiration` was requested.
   * Gateways send no webhook for a link that expires unused, so store this
   * date and treat the charge as lapsed once it passes without a payment.
   */
  expiresAt?: Date;
}

/**
 * What a payment is for.
 *
 * - `payment`: a regular payment, such as one made through a payment link.
 * - `subscription_charge`: a charge of a subscription. `subscriptionId` says which.
 * - `card_validation`: a small charge the gateway makes to check the payer's card
 *   when they authorise a subscription, and refunds right away. **It is not a
 *   payment for anything**: it shows up as `paid` for a moment, carrying the
 *   subscription's `externalReference`, and then becomes `refunded`. Never grant
 *   anything because of it.
 */
export type PaymentKind = 'payment' | 'subscription_charge' | 'card_validation';

export interface Payment {
  /** The payment's identifier in the gateway. */
  id: string;
  /** Name of the gateway that processed it. */
  gateway: string;
  /** What the payment is for. Check it before acting on a `paid` status. */
  kind: PaymentKind;
  /** The subscription this payment belongs to, when it is a subscription charge. */
  subscriptionId?: string;
  status: PaymentStatus;
  /** What the payer was charged. */
  amount: Money;
  /**
   * What the gateway credited to your account for this payment: the amount after
   * its fees and, when the gateway converts, in the currency it settles in (so it
   * can differ from `amount.currency`). Only present while the payment is `paid`
   * and the gateway reports it; a refunded payment has none.
   */
  credited?: Money;
  /** The gateway's fee on this payment, in the same currency as `credited`. */
  fee?: Money;
  externalReference: string;
  payer?: Payer;
  createdAt?: Date;
  paidAt?: Date;
}

export const SUBSCRIPTION_STATUSES = ['pending', 'active', 'paused', 'cancelled'] as const;

/**
 * Status of a subscription, the same for every gateway.
 *
 * - `pending`: created, the payer has not authorised it yet. Nothing is charged.
 * - `active`: authorised; the gateway charges every interval.
 * - `paused`: no charges until it is resumed.
 * - `cancelled`: ended. This is final; charging again needs a new subscription.
 */
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/** How often something happens: every `value` days or months. */
export interface BillingInterval {
  value: number;
  unit: 'days' | 'months';
}

export interface CreateSubscriptionRequest {
  /** Amount charged every interval. */
  amount: Money;
  /** How often the payer is charged, e.g. `{ value: 1, unit: 'months' }`. */
  interval: BillingInterval;
  /** The subscription's identifier in your app. Same rules as for payment links. */
  externalReference: string;
  /** What the payer is subscribing to. Shown at checkout. Up to 60 characters. */
  description: string;
  /** The payer's email. On Mercado Pago it must be the email of their account. */
  payerEmail: string;
  /** Where the payer lands after authorising the subscription. Must be `https`. */
  backUrl: string;
  /**
   * Payer's country, ISO 3166-1 alpha-2 (`"UY"`). dLocal Go needs it unless the
   * currency is USD; Mercado Pago does not use it.
   */
  country?: string;
  /**
   * Where the gateway sends webhooks for this subscription. dLocal Go only
   * notifies if it is given. Mercado Pago ignores it: there, webhooks go to
   * the URL configured in its panel.
   */
  webhookUrl?: string;
  /** Free period before the first charge. Cannot be changed later. */
  trial?: BillingInterval;
  /** When charging starts. Defaults to when the payer authorises. */
  startAt?: Date;
  /** When the subscription ends on its own. Without it, it runs until cancelled. */
  endAt?: Date;
}

export interface Subscription {
  /** The subscription's identifier in the gateway. */
  id: string;
  gateway: string;
  status: SubscriptionStatus;
  amount: Money;
  interval: BillingInterval;
  externalReference: string;
  description?: string;
  /** URL where the payer authorises the subscription. Send them there while it is `pending`. */
  url?: string;
  nextPaymentAt?: Date;
  createdAt?: Date;
}

/**
 * The HTTP request exactly as it reached the webhook endpoint. The body must be
 * the original, unparsed one: signatures are computed over those exact bytes.
 */
export interface IncomingWebhook {
  body: string | Uint8Array;
  headers: Headers | Record<string, string | string[] | undefined>;
  /**
   * Request URL with its query string (`req.originalUrl` in Express). Some
   * gateways sign a URL parameter, so always pass it.
   */
  url?: string;
}

/**
 * A verified webhook.
 *
 * - `type: 'payment'`: something changed on that payment. Get its current
 *   status with `getPayment(paymentId)`, which is the source of truth.
 * - `type: 'subscription'`: something changed on that subscription (authorised,
 *   paused, cancelled). Get its current state with `getSubscription(subscriptionId)`.
 * - `type: 'other'`: nothing to act on. Answer 200 and do nothing.
 */
export type WebhookEvent =
  | { gateway: string; type: 'payment'; paymentId: string }
  | { gateway: string; type: 'subscription'; subscriptionId: string }
  | { gateway: string; type: 'other' };

export interface ExchangeRateRequest {
  from: Currency;
  to: Currency;
}

/** Exchange rate: one unit of `from` equals `rate` units of `to`. */
export interface ExchangeRate {
  from: Currency;
  to: Currency;
  rate: number;
  fetchedAt: Date;
}
