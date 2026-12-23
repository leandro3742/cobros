import { createDLocalGoGateway, type DLocalGoOptions } from './dlocal-go';
import { InvalidRequestError } from './errors';
import type { Gateway } from './gateway';
import { createMercadoPagoGateway, type MercadoPagoOptions } from './mercado-pago';
import { createMockGateway, type MockGatewayOptions } from './mock';
import type { IncomingWebhook, Payment, Subscription } from './types';

/**
 * A gateway's configuration, picked by name. It is a plain object, so it can be
 * stored per customer and passed as is.
 */
export type GatewayConfig =
  | ({ gateway: 'mercado-pago' } & MercadoPagoOptions)
  | ({ gateway: 'dlocal-go' } & DLocalGoOptions)
  | ({ gateway: 'mock' } & MockGatewayOptions);

/**
 * Creates the gateway named in `config.gateway` with its credentials.
 *
 * Integration guide for developers and AI assistants: see `INTEGRATION.md` in
 * this package (`node_modules/latam-payments/INTEGRATION.md`).
 */
export function createGateway(config: GatewayConfig): Gateway {
  switch (config?.gateway) {
    case 'mercado-pago':
      return createMercadoPagoGateway(config);
    case 'dlocal-go':
      return createDLocalGoGateway(config);
    case 'mock':
      return createMockGateway(config);
    default:
      throw new InvalidRequestError(
        String((config as { gateway?: unknown } | undefined)?.gateway),
        'Pasarela desconocida. Las disponibles son "mercado-pago", "dlocal-go" y "mock"',
        { field: 'gateway' },
      );
  }
}

/**
 * Handles a webhook end to end: verifies the signature and fetches the payment
 * from the gateway. Returns the payment with its current status, or `null`
 * when the webhook is authentic but not about a payment to act on. That includes
 * the card validation a gateway makes when a subscription is authorised.
 *
 * Rejects with `InvalidWebhookError` if the webhook does not come from the gateway.
 * Prefer `createWebhookHandler`, which also takes care of the HTTP response.
 */
export async function handleWebhook(gateway: Gateway, webhook: IncomingWebhook): Promise<Payment | null> {
  const event = await gateway.verifyWebhook(webhook);
  if (event.type !== 'payment') return null;
  const payment = await gateway.getPayment(event.paymentId);
  return payment.kind === 'card_validation' ? null : payment;
}

export interface SubscriptionCheck {
  /** The subscription with its current status. */
  subscription: Subscription;
  /** Every charge attempted so far, oldest first. */
  payments: Payment[];
  /** The most recent charge attempt, whatever its status. `null` if none yet. */
  lastPayment: Payment | null;
  /** The most recent charge that was collected. `null` if none yet. */
  lastPaid: Payment | null;
  /** `true` when the payer authorised the subscription and it is running. */
  active: boolean;
  /**
   * `true` when the subscription is active and its most recent charge was
   * collected. This is the answer to "is this customer up to date?".
   *
   * It is `false` during a free trial (active, but nothing charged yet): use
   * `active` there if the trial should grant access.
   */
  paid: boolean;
}

/**
 * Asks the gateway whether a subscription is up to date, in one call. Use it
 * when the payer comes back from authorising (to grant access right away),
 * from a daily job, or inside a webhook callback.
 *
 * It queries the gateway, so the answer does not depend on any webhook.
 */
export async function checkSubscription(gateway: Gateway, subscriptionId: string): Promise<SubscriptionCheck> {
  const subscription = await gateway.getSubscription(subscriptionId);
  const listed = await gateway.listSubscriptionPayments(subscriptionId);
  // Oldest first, keeping the gateway's order for charges without a date.
  const payments = [...listed].sort(
    (a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0),
  );
  const lastPayment = payments.at(-1) ?? null;
  const lastPaid = payments.filter((payment) => payment.status === 'paid').at(-1) ?? null;
  const active = subscription.status === 'active';
  return { subscription, payments, lastPayment, lastPaid, active, paid: active && lastPayment?.status === 'paid' };
}
