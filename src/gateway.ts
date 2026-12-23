import type {
  CreatePaymentLinkRequest,
  CreateSubscriptionRequest,
  ExchangeRate,
  ExchangeRateRequest,
  IncomingWebhook,
  Payment,
  PaymentLink,
  Subscription,
  WebhookEvent,
} from './types';

/**
 * Common interface of a payment gateway. Each instance carries its own
 * credentials, so an app can hold one per customer.
 *
 * Every operation rejects with a subclass of `PaymentsError`.
 */
export interface Gateway {
  /** Stable name of the gateway, e.g. `"mercado-pago"`. */
  readonly name: string;

  /** Creates a charge and returns the URL to send the payer to. */
  createPaymentLink(request: CreatePaymentLinkRequest): Promise<PaymentLink>;

  /** Returns the current status of a payment. */
  getPayment(paymentId: string): Promise<Payment>;

  /**
   * Finds the payment of a charge by the app's external reference. Returns
   * `null` when there is no payment yet (the payer has not paid). With several
   * attempts it returns the paid one, or else the most recent.
   * Rejects with `UnsupportedOperationError` if the gateway cannot search this way.
   */
  findPaymentByReference(externalReference: string): Promise<Payment | null>;

  /**
   * Creates a recurring charge and returns it with the `url` where the payer
   * authorises it. Nothing is charged until they do.
   * Rejects with `UnsupportedOperationError` if the gateway has no subscriptions.
   */
  createSubscription(request: CreateSubscriptionRequest): Promise<Subscription>;

  /** Returns the current state of a subscription. */
  getSubscription(subscriptionId: string): Promise<Subscription>;

  /** Ends a subscription for good. It cannot be resumed afterwards. */
  cancelSubscription(subscriptionId: string): Promise<Subscription>;

  /** Stops charging an active subscription until it is resumed. */
  pauseSubscription(subscriptionId: string): Promise<Subscription>;

  /** Starts charging a paused subscription again. */
  resumeSubscription(subscriptionId: string): Promise<Subscription>;

  /**
   * Lists the charges a subscription has attempted so far, as payments. Each
   * one carries the subscription's `externalReference`. Use it to confirm
   * recurring charges without depending on webhooks, for example from a daily job.
   */
  listSubscriptionPayments(subscriptionId: string): Promise<Payment[]>;

  /**
   * Checks that the webhook comes from the gateway and returns which payment it
   * is about. Does not call the gateway.
   * Rejects with `InvalidWebhookError` if the signature or content is not valid.
   */
  verifyWebhook(webhook: IncomingWebhook): Promise<WebhookEvent>;

  /**
   * Exchange rate between two currencies according to the gateway. Rejects with
   * `UnsupportedOperationError` if the gateway does not publish rates.
   */
  getExchangeRate(request: ExchangeRateRequest): Promise<ExchangeRate>;
}
