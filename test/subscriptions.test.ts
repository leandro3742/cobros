import { describe, expect, it } from 'vitest';
import {
  checkSubscription,
  createDLocalGoGateway,
  createMercadoPagoGateway,
  createMockGateway,
  InvalidRequestError,
  SubscriptionNotFoundError,
  SUBSCRIPTION_STATUSES,
  UnsupportedOperationError,
  type CreateSubscriptionRequest,
} from '../src';
import { createHmac } from 'node:crypto';
import subscriptionCharges from './fixtures/mercado-pago/subscription-charges.json';
import subscriptionPending from './fixtures/mercado-pago/subscription-pending.json';

// Invented credentials: they do not belong to any account.
const ACCESS_TOKEN = 'test-access-token';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

/** Fake `fetch`: answers what it is told and records each call. Never touches the network. */
function mercadoPagoWith(status: number, responseBody: unknown) {
  const calls: Call[] = [];
  const gateway = createMercadoPagoGateway({
    accessToken: ACCESS_TOKEN,
    fetch: (async (input: unknown, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: init?.headers as Record<string, string>,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify(responseBody), { status });
    }) as typeof fetch,
  });
  return { gateway, calls };
}

const request: CreateSubscriptionRequest = {
  amount: { value: 990, currency: 'UYU' },
  interval: { value: 1, unit: 'months' },
  externalReference: 'sub-1042',
  description: 'Monthly plan',
  payerEmail: 'buyer@example.com',
  backUrl: 'https://example.com/back',
};

const SUBSCRIPTION_ID = subscriptionPending.id;

describe('Mercado Pago: createSubscription', () => {
  it('creates a pending subscription and returns where the payer authorises it', async () => {
    const { gateway, calls } = mercadoPagoWith(201, subscriptionPending);
    const subscription = await gateway.createSubscription(request);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.mercadopago.com/preapproval');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers).toMatchObject({ Authorization: `Bearer ${ACCESS_TOKEN}` });
    expect(calls[0]?.body).toEqual({
      reason: 'Monthly plan',
      external_reference: 'sub-1042',
      payer_email: 'buyer@example.com',
      back_url: 'https://example.com/back',
      status: 'pending',
      auto_recurring: { frequency: 1, frequency_type: 'months', transaction_amount: 990, currency_id: 'UYU' },
    });

    expect(subscription).toEqual({
      id: SUBSCRIPTION_ID,
      gateway: 'mercado-pago',
      status: 'pending',
      amount: { value: 990, currency: 'UYU' },
      interval: { value: 1, unit: 'months' },
      externalReference: 'sub-1042',
      description: 'Monthly plan',
      url: subscriptionPending.init_point,
      nextPaymentAt: new Date('2026-12-21T18:39:06.000Z'),
      createdAt: new Date('2026-12-21T18:39:06.000Z'),
    });
  });

  it('sends the free trial and the start and end dates when given', async () => {
    const { gateway, calls } = mercadoPagoWith(201, subscriptionPending);
    await gateway.createSubscription({
      ...request,
      interval: { value: 15, unit: 'days' },
      trial: { value: 7, unit: 'days' },
      startAt: new Date('2027-01-01T00:00:00.000Z'),
      endAt: new Date('2028-01-01T00:00:00.000Z'),
    });
    expect(calls[0]?.body.auto_recurring).toEqual({
      frequency: 15,
      frequency_type: 'days',
      transaction_amount: 990,
      currency_id: 'UYU',
      start_date: '2027-01-01T00:00:00.000Z',
      end_date: '2028-01-01T00:00:00.000Z',
      free_trial: { frequency: 7, frequency_type: 'days' },
    });
  });

  it.each([
    ['a zero amount', { amount: { value: 0, currency: 'UYU' } }, 'amount.value'],
    ['a lowercase currency', { amount: { value: 10, currency: 'uyu' } }, 'amount.currency'],
    ['a zero interval', { interval: { value: 0, unit: 'months' as const } }, 'interval'],
    ['an unknown interval unit', { interval: { value: 1, unit: 'weeks' as never } }, 'interval'],
    ['an invalid trial', { trial: { value: 1.5, unit: 'days' as const } }, 'trial'],
    ['a reference with spaces', { externalReference: 'sub 1042' }, 'externalReference'],
    ['an empty description', { description: ' ' }, 'description'],
    ['a description over 60 characters', { description: 'x'.repeat(61) }, 'description'],
    ['a missing payer email', { payerEmail: '' }, 'payerEmail'],
    ['a malformed payer email', { payerEmail: 'not-an-email' }, 'payerEmail'],
    ['a back URL that is not https', { backUrl: 'http://example.com/back' }, 'backUrl'],
    ['an invalid start date', { startAt: new Date('nope') }, 'startAt'],
    ['an end date before the start', { startAt: new Date('2027-02-01'), endAt: new Date('2027-01-01') }, 'endAt'],
  ])('rejects %s without calling the API', async (_case, override, field) => {
    const { gateway, calls } = mercadoPagoWith(201, subscriptionPending);
    const error = await gateway.createSubscription({ ...request, ...override }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidRequestError);
    expect(error).toMatchObject({ field, gateway: 'mercado-pago' });
    expect(calls).toHaveLength(0);
  });

  it('translates a rejection from Mercado Pago to InvalidRequestError', async () => {
    // Real answer when the payer email is not an account from the seller's country.
    const { gateway } = mercadoPagoWith(400, { message: 'Payer is associated with a different site', status: 400 });
    const error = await gateway.createSubscription(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidRequestError);
    expect((error as Error).message).toContain('Payer is associated with a different site');
  });
});

describe('Mercado Pago: getSubscription', () => {
  it('reads a subscription by id', async () => {
    const { gateway, calls } = mercadoPagoWith(200, subscriptionPending);
    const subscription = await gateway.getSubscription(SUBSCRIPTION_ID);
    expect(calls[0]?.url).toBe(`https://api.mercadopago.com/preapproval/${SUBSCRIPTION_ID}`);
    expect(calls[0]?.method).toBe('GET');
    expect(subscription).toMatchObject({ id: SUBSCRIPTION_ID, status: 'pending', externalReference: 'sub-1042' });
  });

  it.each([
    ['pending', 'pending'],
    ['authorized', 'active'],
    ['paused', 'paused'],
    ['cancelled', 'cancelled'],
  ])('translates the status %s to %s', async (theirs, ours) => {
    const { gateway } = mercadoPagoWith(200, { ...subscriptionPending, status: theirs });
    expect((await gateway.getSubscription(SUBSCRIPTION_ID)).status).toBe(ours);
  });

  it('only offers the checkout URL while the subscription is pending', async () => {
    const { gateway } = mercadoPagoWith(200, { ...subscriptionPending, status: 'authorized' });
    expect((await gateway.getSubscription(SUBSCRIPTION_ID)).url).toBeUndefined();
  });

  it('translates the 404 to SubscriptionNotFoundError', async () => {
    const { gateway } = mercadoPagoWith(404, { error: 'resource not found', message: 'x' });
    const error = await gateway.getSubscription('missing').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SubscriptionNotFoundError);
    expect(error).toMatchObject({ code: 'subscription_not_found', subscriptionId: 'missing' });
  });

  it('fails on an unknown status instead of guessing', async () => {
    const { gateway } = mercadoPagoWith(200, { ...subscriptionPending, status: 'something_new' });
    await expect(gateway.getSubscription(SUBSCRIPTION_ID)).rejects.toMatchObject({ code: 'gateway_error' });
  });

  it('rejects an empty id without calling the API', async () => {
    const { gateway, calls } = mercadoPagoWith(200, subscriptionPending);
    await expect(gateway.getSubscription('')).rejects.toBeInstanceOf(InvalidRequestError);
    expect(calls).toHaveLength(0);
  });
});

describe('Mercado Pago: cancel, pause and resume', () => {
  it.each([
    ['cancelSubscription', 'cancelled', 'cancelled'],
    ['pauseSubscription', 'paused', 'paused'],
    ['resumeSubscription', 'authorized', 'active'],
  ] as const)('%s sends the status %s', async (operation, sent, ours) => {
    const { gateway, calls } = mercadoPagoWith(200, { ...subscriptionPending, status: sent });
    const subscription = await gateway[operation](SUBSCRIPTION_ID);
    expect(calls[0]?.url).toBe(`https://api.mercadopago.com/preapproval/${SUBSCRIPTION_ID}`);
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.body).toEqual({ status: sent });
    expect(subscription.status).toBe(ours);
  });

  it('reports a transition Mercado Pago does not allow as InvalidRequestError', async () => {
    // Real answer when pausing a subscription the payer has not authorised yet.
    const { gateway } = mercadoPagoWith(400, { message: 'Invalid transition from pending to paused', status: 400 });
    const error = await gateway.pauseSubscription(SUBSCRIPTION_ID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidRequestError);
    expect((error as Error).message).toContain('Invalid transition from pending to paused');
  });

  it('translates the 404 to SubscriptionNotFoundError', async () => {
    const { gateway } = mercadoPagoWith(404, { error: 'resource not found' });
    await expect(gateway.cancelSubscription('missing')).rejects.toBeInstanceOf(SubscriptionNotFoundError);
  });
});

describe('Mercado Pago: listSubscriptionPayments', () => {
  it('lists the charges of a subscription as payments', async () => {
    const { gateway, calls } = mercadoPagoWith(200, subscriptionCharges);
    const payments = await gateway.listSubscriptionPayments(SUBSCRIPTION_ID);

    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe('https://api.mercadopago.com/authorized_payments/search');
    expect(Object.fromEntries(url.searchParams)).toEqual({ preapproval_id: SUBSCRIPTION_ID });
    // The scheduled charge has no payment yet, so it is left out.
    expect(payments).toEqual([
      {
        id: '10000000001',
        gateway: 'mercado-pago',
        kind: 'subscription_charge',
        subscriptionId: SUBSCRIPTION_ID,
        status: 'paid',
        amount: { value: 990, currency: 'UYU' },
        externalReference: 'sub-1042',
        createdAt: new Date('2026-12-21T18:59:27.000Z'),
      },
      {
        id: '10000000002',
        gateway: 'mercado-pago',
        kind: 'subscription_charge',
        subscriptionId: SUBSCRIPTION_ID,
        status: 'rejected',
        amount: { value: 990, currency: 'UYU' },
        externalReference: 'sub-1042',
        createdAt: new Date('2027-01-21T18:59:27.000Z'),
      },
    ]);
  });

  it('returns an empty list when nothing was charged yet', async () => {
    const { gateway } = mercadoPagoWith(200, { paging: { total: 0 }, results: [] });
    expect(await gateway.listSubscriptionPayments(SUBSCRIPTION_ID)).toEqual([]);
  });

  it('fails with a gateway error when the answer has no results', async () => {
    const { gateway } = mercadoPagoWith(200, { something: 'else' });
    await expect(gateway.listSubscriptionPayments(SUBSCRIPTION_ID)).rejects.toMatchObject({ code: 'gateway_error' });
  });
});

describe('Mercado Pago: subscription webhooks', () => {
  const WEBHOOK_SECRET = 'test-webhook-secret';
  const gateway = createMercadoPagoGateway({ accessToken: ACCESS_TOKEN, webhookSecret: WEBHOOK_SECRET });
  const sign = (id: string, requestId: string, ts = '1704908010') =>
    `ts=${ts},v1=${createHmac('sha256', WEBHOOK_SECRET).update(`id:${id};request-id:${requestId};ts:${ts};`).digest('hex')}`;

  // Built from Mercado Pago's documentation: no real subscription webhook was ever received.
  it('reports a change on a subscription', async () => {
    const event = await gateway.verifyWebhook({
      body: JSON.stringify({ type: 'subscription_preapproval', action: 'updated', data: { id: SUBSCRIPTION_ID } }),
      url: `/webhooks?data.id=${SUBSCRIPTION_ID}&type=subscription_preapproval`,
      headers: { 'x-signature': sign(SUBSCRIPTION_ID, 'req-1'), 'x-request-id': 'req-1' },
    });
    expect(event).toEqual({ gateway: 'mercado-pago', type: 'subscription', subscriptionId: SUBSCRIPTION_ID });
  });

  it('rejects it when the id was altered', async () => {
    const other = 'ffffffffffffffffffffffffffffffff';
    await expect(
      gateway.verifyWebhook({
        body: JSON.stringify({ type: 'subscription_preapproval', data: { id: other } }),
        url: `/webhooks?data.id=${other}&type=subscription_preapproval`,
        headers: { 'x-signature': sign(SUBSCRIPTION_ID, 'req-1'), 'x-request-id': 'req-1' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_webhook' });
  });

  it.each(['subscription_authorized_payment', 'subscription_preapproval_plan'])(
    'accepts and ignores %s: charges arrive as payment webhooks',
    async (type) => {
      const event = await gateway.verifyWebhook({
        body: JSON.stringify({ type, data: { id: '7000000001' } }),
        url: `/webhooks?data.id=7000000001&type=${type}`,
        headers: { 'x-signature': sign('7000000001', 'req-2'), 'x-request-id': 'req-2' },
      });
      expect(event).toEqual({ gateway: 'mercado-pago', type: 'other' });
    },
  );
});

describe('dLocal Go: subscriptions', () => {
  it.each([
    'createSubscription',
    'getSubscription',
    'cancelSubscription',
    'pauseSubscription',
    'resumeSubscription',
    'listSubscriptionPayments',
  ] as const)('%s reports it is not available', async (operation) => {
    const gateway = createDLocalGoGateway({ apiKey: 'a', secretKey: 'b', environment: 'sandbox' });
    const error = await (gateway[operation] as (argument: unknown) => Promise<unknown>)(request).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(UnsupportedOperationError);
    expect(error).toMatchObject({ operation, gateway: 'dlocal-go' });
  });
});

describe('mock gateway: subscriptions', () => {
  it('runs the whole life of a subscription', async () => {
    const gateway = createMockGateway();
    const created = await gateway.createSubscription(request);
    expect(created).toMatchObject({
      gateway: 'mock',
      status: 'pending',
      amount: { value: 990, currency: 'UYU' },
      interval: { value: 1, unit: 'months' },
      externalReference: 'sub-1042',
      description: 'Monthly plan',
    });
    expect(created.url).toContain(created.id);

    gateway.setSubscriptionStatus(created.id, 'active'); // the payer authorised it
    const active = await gateway.getSubscription(created.id);
    expect(active.status).toBe('active');
    expect(active.url).toBeUndefined();

    expect((await gateway.pauseSubscription(created.id)).status).toBe('paused');
    expect((await gateway.resumeSubscription(created.id)).status).toBe('active');
    expect((await gateway.cancelSubscription(created.id)).status).toBe('cancelled');
    expect(gateway.subscriptions().map((s) => s.status)).toEqual(['cancelled']);
  });

  it('records charges and lists them with the subscription reference', async () => {
    const gateway = createMockGateway();
    const { id } = await gateway.createSubscription(request);
    gateway.setSubscriptionStatus(id, 'active');
    expect(await gateway.listSubscriptionPayments(id)).toEqual([]);

    const first = gateway.chargeSubscription(id);
    gateway.chargeSubscription(id, 'rejected');
    expect(first).toMatchObject({ status: 'paid', amount: { value: 990, currency: 'UYU' }, externalReference: 'sub-1042' });

    const payments = await gateway.listSubscriptionPayments(id);
    expect(payments.map((payment) => payment.status)).toEqual(['paid', 'rejected']);
    expect(await gateway.getPayment(first.id)).toMatchObject({ status: 'paid' });
    await expect(gateway.listSubscriptionPayments('MOCK-SUB-999')).rejects.toBeInstanceOf(SubscriptionNotFoundError);
  });

  it('enforces the same transitions as a real gateway', async () => {
    const gateway = createMockGateway();
    const { id } = await gateway.createSubscription(request);
    await expect(gateway.pauseSubscription(id)).rejects.toBeInstanceOf(InvalidRequestError); // still pending
    await expect(gateway.resumeSubscription(id)).rejects.toBeInstanceOf(InvalidRequestError);
    await gateway.cancelSubscription(id);
    await expect(gateway.cancelSubscription(id)).rejects.toBeInstanceOf(InvalidRequestError); // final
    await expect(gateway.resumeSubscription(id)).rejects.toBeInstanceOf(InvalidRequestError);
  });

  it.each(SUBSCRIPTION_STATUSES)('lets a test put a subscription in the status %s', async (status) => {
    const gateway = createMockGateway();
    const { id } = await gateway.createSubscription(request);
    gateway.setSubscriptionStatus(id, status);
    expect((await gateway.getSubscription(id)).status).toBe(status);
  });

  it('validates the request and rejects a repeated reference', async () => {
    const gateway = createMockGateway();
    await expect(gateway.createSubscription({ ...request, payerEmail: 'x' })).rejects.toBeInstanceOf(
      InvalidRequestError,
    );
    await gateway.createSubscription(request);
    await expect(gateway.createSubscription(request)).rejects.toMatchObject({ field: 'externalReference' });
  });

  it('fails with SubscriptionNotFoundError for an unknown id', async () => {
    const gateway = createMockGateway();
    await expect(gateway.getSubscription('MOCK-SUB-999')).rejects.toBeInstanceOf(SubscriptionNotFoundError);
    expect(() => gateway.setSubscriptionStatus('MOCK-SUB-999', 'active')).toThrow(SubscriptionNotFoundError);
  });

  it('does not let its internal state be modified from outside', async () => {
    const gateway = createMockGateway();
    const created = await gateway.createSubscription(request);
    created.status = 'active';
    created.amount.value = 1;
    expect(await gateway.getSubscription(created.id)).toMatchObject({ status: 'pending', amount: { value: 990 } });
  });
});

describe('checkSubscription', () => {
  it('says a subscription is not active before the payer authorises it', async () => {
    const gateway = createMockGateway();
    const { id } = await gateway.createSubscription(request);
    const check = await checkSubscription(gateway, id);
    expect(check).toMatchObject({ active: false, paid: false, payments: [], lastPayment: null, lastPaid: null });
    expect(check.subscription.status).toBe('pending');
  });

  it('says it is paid once the payer authorised and the charge was collected', async () => {
    const gateway = createMockGateway();
    const { id } = await gateway.createSubscription(request);
    gateway.setSubscriptionStatus(id, 'active');
    const charge = gateway.chargeSubscription(id);

    const check = await checkSubscription(gateway, id);
    expect(check).toMatchObject({ active: true, paid: true });
    expect(check.lastPaid).toMatchObject({ id: charge.id, externalReference: 'sub-1042' });
    expect(check.lastPayment?.id).toBe(charge.id);
  });

  it('is active but not paid during a free trial, when nothing was charged yet', async () => {
    const gateway = createMockGateway();
    const { id } = await gateway.createSubscription({ ...request, trial: { value: 7, unit: 'days' } });
    gateway.setSubscriptionStatus(id, 'active');
    expect(await checkSubscription(gateway, id)).toMatchObject({ active: true, paid: false, lastPaid: null });
  });

  it('stops being paid when the latest charge is rejected, and keeps the last paid one', async () => {
    const gateway = createMockGateway();
    const { id } = await gateway.createSubscription(request);
    gateway.setSubscriptionStatus(id, 'active');
    const first = gateway.chargeSubscription(id);
    const failed = gateway.chargeSubscription(id, 'rejected');

    const check = await checkSubscription(gateway, id);
    expect(check).toMatchObject({ active: true, paid: false });
    expect(check.lastPaid?.id).toBe(first.id);
    expect(check.lastPayment?.id).toBe(failed.id);
    expect(check.payments).toHaveLength(2);
  });

  it('is paid again after a later charge succeeds', async () => {
    const gateway = createMockGateway();
    const { id } = await gateway.createSubscription(request);
    gateway.setSubscriptionStatus(id, 'active');
    gateway.chargeSubscription(id, 'rejected');
    gateway.chargeSubscription(id);
    expect(await checkSubscription(gateway, id)).toMatchObject({ active: true, paid: true });
  });

  it.each(['paused', 'cancelled'] as const)('is neither active nor paid when %s, even with past charges', async (status) => {
    const gateway = createMockGateway();
    const { id } = await gateway.createSubscription(request);
    gateway.setSubscriptionStatus(id, 'active');
    gateway.chargeSubscription(id);
    gateway.setSubscriptionStatus(id, status);
    const check = await checkSubscription(gateway, id);
    expect(check).toMatchObject({ active: false, paid: false });
    expect(check.lastPaid).not.toBeNull();
  });

  it('orders the charges oldest first whatever order the gateway returns', async () => {
    // The real fixture lists an approved charge from December and a rejected one from January.
    const { gateway } = mercadoPagoWith(200, {
      ...subscriptionPending,
      status: 'authorized',
      results: [...subscriptionCharges.results].reverse(),
    });
    const check = await checkSubscription(gateway, SUBSCRIPTION_ID);
    expect(check.payments.map((payment) => payment.id)).toEqual(['10000000001', '10000000002']);
    expect(check).toMatchObject({ active: true, paid: false });
    expect(check.lastPaid?.id).toBe('10000000001');
  });

  it('passes on the error when the subscription does not exist', async () => {
    const gateway = createMockGateway();
    await expect(checkSubscription(gateway, 'MOCK-SUB-999')).rejects.toBeInstanceOf(SubscriptionNotFoundError);
  });

  it('passes on the error when the gateway has no subscriptions', async () => {
    const gateway = createDLocalGoGateway({ apiKey: 'a', secretKey: 'b', environment: 'sandbox' });
    await expect(checkSubscription(gateway, 'x')).rejects.toBeInstanceOf(UnsupportedOperationError);
  });
});
