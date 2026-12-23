import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  checkSubscription,
  createMercadoPagoGateway,
  createMockGateway,
  createWebhookHandler,
  GatewayError,
  handleWebhook,
  InvalidRequestError,
  type CreateSubscriptionRequest,
  type Payment,
} from '../src';
import paymentApproved from './fixtures/mercado-pago/payment-approved.json';
import cardValidation from './fixtures/mercado-pago/payment-card-validation.json';

// Invented credentials: they do not belong to any account.
const ACCESS_TOKEN = 'test-access-token';
const WEBHOOK_SECRET = 'test-webhook-secret';
const SUBSCRIPTION_ID = '0123456789abcdef0123456789abcdef';

/**
 * When a payer authorises a subscription, Mercado Pago charges a small amount to
 * check the card and refunds it seconds later. On the payment itself it looks
 * exactly like the first real charge of a subscription: same reference, approved,
 * no checkout data. The fixtures follow real payments of both kinds.
 */
const firstCharge = { ...cardValidation, id: 10000000001, transaction_amount: 990 };
const recurringCharge = {
  ...firstCharge,
  id: 10000000003,
  operation_type: 'recurring_payment',
  binary_mode: false,
  metadata: { user_type: 'registered', preapproval_id: SUBSCRIPTION_ID, available_tries: 3 },
};
const noCharges = { paging: { total: 0, limit: 12, offset: 0 }, results: [] };
const chargeOf = (payment: { id: number }) => ({
  paging: { total: 1 },
  results: [
    {
      id: 7000000001,
      preapproval_id: SUBSCRIPTION_ID,
      status: 'processed',
      transaction_amount: 990,
      currency_id: 'UYU',
      external_reference: 'sub-1042',
      payment: { id: payment.id, status: 'approved', status_detail: 'accredited' },
    },
  ],
});

/** Fake `fetch` that answers by URL and records each call. Never touches the network. */
function gatewayWith(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: string[] = [];
  const gateway = createMercadoPagoGateway({
    accessToken: ACCESS_TOKEN,
    webhookSecret: WEBHOOK_SECRET,
    fetch: (async (input: unknown) => {
      const url = new URL(String(input));
      const key = url.pathname + url.search;
      calls.push(key);
      const route = routes[key];
      if (!route) return new Response(JSON.stringify({ message: `unexpected call ${key}` }), { status: 404 });
      return new Response(JSON.stringify(route.body), { status: route.status ?? 200 });
    }) as typeof fetch,
  });
  return { gateway, calls };
}

function webhookFor(paymentId: number) {
  const ts = '1704908010';
  const signature = createHmac('sha256', WEBHOOK_SECRET)
    .update(`id:${paymentId};request-id:req-1;ts:${ts};`)
    .digest('hex');
  return {
    body: JSON.stringify({ type: 'payment', action: 'payment.created', data: { id: String(paymentId) } }),
    url: `/webhooks?data.id=${paymentId}&type=payment`,
    headers: { 'x-signature': `ts=${ts},v1=${signature}`, 'x-request-id': 'req-1' },
  };
}

describe('Mercado Pago: what a payment is for', () => {
  it('recognises the card validation of a subscription: approved, but not a registered charge', async () => {
    const { gateway, calls } = gatewayWith({
      '/v1/payments/10000000015': { body: cardValidation },
      '/authorized_payments/search?payment_id=10000000015': { body: noCharges },
    });
    const payment = await gateway.getPayment('10000000015');
    expect(payment).toMatchObject({
      id: '10000000015',
      kind: 'card_validation',
      status: 'paid', // it does look paid: that is the trap
      amount: { value: 15, currency: 'UYU' },
      externalReference: 'sub-1042',
    });
    expect(payment.subscriptionId).toBeUndefined();
    expect(calls).toEqual(['/v1/payments/10000000015', '/authorized_payments/search?payment_id=10000000015']);
  });

  it('still recognises it after Mercado Pago refunds it', async () => {
    const refunded = { ...cardValidation, status: 'refunded', status_detail: 'refunded', transaction_amount_refunded: 15 };
    const { gateway } = gatewayWith({
      '/v1/payments/10000000015': { body: refunded },
      '/authorized_payments/search?payment_id=10000000015': { body: noCharges },
    });
    expect(await gateway.getPayment('10000000015')).toMatchObject({ kind: 'card_validation', status: 'refunded' });
  });

  it('recognises the first real charge of a subscription, which looks the same on the payment', async () => {
    const { gateway } = gatewayWith({
      '/v1/payments/10000000001': { body: firstCharge },
      '/authorized_payments/search?payment_id=10000000001': { body: chargeOf(firstCharge) },
    });
    expect(await gateway.getPayment('10000000001')).toMatchObject({
      kind: 'subscription_charge',
      subscriptionId: SUBSCRIPTION_ID,
      status: 'paid',
      amount: { value: 990, currency: 'UYU' },
    });
  });

  it('recognises a recurring charge from its own data, without asking again', async () => {
    const { gateway, calls } = gatewayWith({ '/v1/payments/10000000003': { body: recurringCharge } });
    expect(await gateway.getPayment('10000000003')).toMatchObject({
      kind: 'subscription_charge',
      subscriptionId: SUBSCRIPTION_ID,
    });
    expect(calls).toEqual(['/v1/payments/10000000003']);
  });

  it('treats a payment made through a payment link as a regular payment, without asking again', async () => {
    const { gateway, calls } = gatewayWith({ '/v1/payments/20359978': { body: paymentApproved } });
    const payment = await gateway.getPayment('20359978');
    expect(payment.kind).toBe('payment');
    expect(payment.subscriptionId).toBeUndefined();
    expect(calls).toEqual(['/v1/payments/20359978']);
  });

  it('does not call a payment a card validation without the all-or-nothing mark', async () => {
    const other = { ...cardValidation, id: 10000000009, binary_mode: false };
    const { gateway } = gatewayWith({
      '/v1/payments/10000000009': { body: other },
      '/authorized_payments/search?payment_id=10000000009': { body: noCharges },
    });
    expect((await gateway.getPayment('10000000009')).kind).toBe('payment');
  });

  it('ignores charges of other payments in the answer', async () => {
    const { gateway } = gatewayWith({
      '/v1/payments/10000000015': { body: cardValidation },
      '/authorized_payments/search?payment_id=10000000015': { body: chargeOf({ id: 99999 }) },
    });
    expect((await gateway.getPayment('10000000015')).kind).toBe('card_validation');
  });

  it('fails instead of guessing when it cannot ask whether the payment is a charge', async () => {
    const { gateway } = gatewayWith({
      '/v1/payments/10000000015': { body: cardValidation },
      '/authorized_payments/search?payment_id=10000000015': { status: 500, body: { message: 'internal error' } },
    });
    const error = await gateway.getPayment('10000000015').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect(error).toMatchObject({ retryable: true });
  });
});

describe('Mercado Pago: the card validation never counts as a payment', () => {
  it('does not run onPaid nor onPayment for its webhook', async () => {
    const { gateway } = gatewayWith({
      '/v1/payments/10000000015': { body: cardValidation },
      '/authorized_payments/search?payment_id=10000000015': { body: noCharges },
    });
    const onPaid = vi.fn();
    const onPayment = vi.fn();
    const result = await createWebhookHandler({ gateway, onPaid, onPayment }).handle(webhookFor(10000000015));

    expect(result.status).toBe(200); // accepted, so Mercado Pago does not resend it
    expect(result.payment).toMatchObject({ kind: 'card_validation' });
    expect(onPaid).not.toHaveBeenCalled();
    expect(onPayment).not.toHaveBeenCalled();
  });

  it('runs onPaid for the real first charge, telling which subscription it belongs to', async () => {
    const { gateway } = gatewayWith({
      '/v1/payments/10000000001': { body: firstCharge },
      '/authorized_payments/search?payment_id=10000000001': { body: chargeOf(firstCharge) },
    });
    const onPaid = vi.fn();
    await createWebhookHandler({ gateway, onPaid }).handle(webhookFor(10000000001));
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onPaid.mock.calls[0]?.[0]).toMatchObject({
      kind: 'subscription_charge',
      subscriptionId: SUBSCRIPTION_ID,
      externalReference: 'sub-1042',
    });
  });

  it('asks Mercado Pago to retry, without running onPaid, when the payment cannot be classified', async () => {
    const { gateway } = gatewayWith({
      '/v1/payments/10000000015': { body: cardValidation },
      '/authorized_payments/search?payment_id=10000000015': { status: 503, body: {} },
    });
    const onPaid = vi.fn();
    const result = await createWebhookHandler({ gateway, onPaid }).handle(webhookFor(10000000015));
    expect(result.status).toBe(500);
    expect(onPaid).not.toHaveBeenCalled();
  });

  it('handleWebhook returns null for it', async () => {
    const { gateway } = gatewayWith({
      '/v1/payments/10000000015': { body: cardValidation },
      '/authorized_payments/search?payment_id=10000000015': { body: noCharges },
    });
    expect(await handleWebhook(gateway, webhookFor(10000000015))).toBeNull();
  });

  it('findPaymentByReference does not answer with it', async () => {
    const search = '/v1/payments/search?external_reference=sub-1042&sort=date_created&criteria=desc';
    const onlyValidation = gatewayWith({
      [search]: { body: { results: [cardValidation] } },
      '/authorized_payments/search?payment_id=10000000015': { body: noCharges },
    });
    expect(await onlyValidation.gateway.findPaymentByReference('sub-1042')).toBeNull();

    const withCharge = gatewayWith({
      [search]: { body: { results: [cardValidation, firstCharge] } },
      '/authorized_payments/search?payment_id=10000000015': { body: noCharges },
      '/authorized_payments/search?payment_id=10000000001': { body: chargeOf(firstCharge) },
    });
    expect(await withCharge.gateway.findPaymentByReference('sub-1042')).toMatchObject({
      id: '10000000001',
      kind: 'subscription_charge',
    });
  });
});

describe('mock gateway: card validation', () => {
  const request: CreateSubscriptionRequest = {
    amount: { value: 1490, currency: 'UYU' },
    interval: { value: 1, unit: 'months' },
    externalReference: 'sub-1',
    description: 'Monthly plan',
    payerEmail: 'buyer@example.com',
    backUrl: 'https://example.com/back',
    trial: { value: 14, unit: 'days' },
  };

  async function authorised() {
    const gateway = createMockGateway();
    const subscription = await gateway.createSubscription(request);
    gateway.setSubscriptionStatus(subscription.id, 'active'); // the payer authorised it
    const validation = gateway.payments().find((payment) => payment.kind === 'card_validation')!;
    return { gateway, subscription, validation };
  }

  it('records a card validation when the payer authorises, like a real gateway', async () => {
    const { validation } = await authorised();
    expect(validation).toMatchObject({
      kind: 'card_validation',
      status: 'paid',
      amount: { value: 15, currency: 'UYU' },
      externalReference: 'sub-1',
    });
  });

  it('records it only once, when the subscription goes from pending to active', async () => {
    const { gateway, subscription } = await authorised();
    await gateway.pauseSubscription(subscription.id);
    await gateway.resumeSubscription(subscription.id);
    gateway.setSubscriptionStatus(subscription.id, 'active');
    expect(gateway.payments().filter((payment) => payment.kind === 'card_validation')).toHaveLength(1);
  });

  it('lets an app test that it does not grant access because of it', async () => {
    const { gateway, validation, subscription } = await authorised();
    // The handler the integration guide suggests: mark as paid whatever onPaid receives.
    const markedAsPaid: string[] = [];
    const onPaid = (payment: Payment) => void markedAsPaid.push(payment.externalReference);
    const webhooks = createWebhookHandler({ gateway, onPaid });

    expect((await webhooks.handle(gateway.buildWebhook(validation.id))).status).toBe(200);
    expect(markedAsPaid).toEqual([]); // nothing was charged for the subscription yet

    const charge = gateway.chargeSubscription(subscription.id); // the trial ended: first real charge
    await webhooks.handle(gateway.buildWebhook(charge.id));
    expect(markedAsPaid).toEqual(['sub-1']);
  });

  it('keeps it out of the charges, the reference lookup and the paid check', async () => {
    const { gateway, subscription } = await authorised();
    expect(await gateway.listSubscriptionPayments(subscription.id)).toEqual([]);
    expect(await gateway.findPaymentByReference('sub-1')).toBeNull();
    expect(await checkSubscription(gateway, subscription.id)).toMatchObject({ active: true, paid: false });
  });

  it('marks real charges as subscription charges, with their subscription', async () => {
    const { gateway, subscription } = await authorised();
    const charge = gateway.chargeSubscription(subscription.id);
    expect(charge).toMatchObject({ kind: 'subscription_charge', subscriptionId: subscription.id });
    expect(await gateway.findPaymentByReference('sub-1')).toMatchObject({ id: charge.id });
  });
});

describe('Mercado Pago: rejections explained in Spanish', () => {
  const request: CreateSubscriptionRequest = {
    amount: { value: 990, currency: 'UYU' },
    interval: { value: 1, unit: 'months' },
    externalReference: 'sub-1042',
    description: 'Monthly plan',
    payerEmail: 'buyer@example.com',
    backUrl: 'https://example.com/back',
  };

  it.each([
    ['Both payer and collector must be real or test users', /las dos reales o las dos de prueba/],
    ['Payer is associated with a different site', /del mismo país que el vendedor/],
  ])('explains "%s" and points at the payer email', async (theirs, ours) => {
    const { gateway } = gatewayWith({ '/preapproval': { status: 400, body: { message: theirs, status: 400 } } });
    const error = await gateway.createSubscription(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidRequestError);
    expect(error).toMatchObject({ field: 'payerEmail', code: 'invalid_request' });
    expect((error as Error).message).toMatch(ours);
    expect((error as Error).message).toContain(theirs); // the original is kept for searching
  });

  it.each([
    ['Invalid transition from pending to paused', /de "pending" a "paused"/],
    ['You cannot authorize a preapproval, only the payer can', /Solo el pagador puede autorizar/],
    ['You can not modify a cancelled preapproval.', /está cancelada/],
  ])('explains "%s"', async (theirs, ours) => {
    const { gateway } = gatewayWith({
      [`/preapproval/${SUBSCRIPTION_ID}`]: { status: 400, body: { message: theirs, status: 400 } },
    });
    const error = await gateway.pauseSubscription(SUBSCRIPTION_ID).catch((e: unknown) => e);
    expect(error).toMatchObject({ field: 'status', code: 'invalid_request' });
    expect((error as Error).message).toMatch(ours);
  });

  it('passes an unknown rejection through as it comes', async () => {
    const { gateway } = gatewayWith({
      '/preapproval': { status: 400, body: { message: 'Some new rule we never saw', status: 400 } },
    });
    const error = await gateway.createSubscription(request).catch((e: unknown) => e);
    expect((error as Error).message).toBe('Mercado Pago rechazó la solicitud: Some new rule we never saw');
    expect((error as InvalidRequestError).field).toBeUndefined();
  });
});
