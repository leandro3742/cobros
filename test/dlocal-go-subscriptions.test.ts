import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  checkSubscription,
  createDLocalGoGateway,
  createWebhookHandler,
  InvalidRequestError,
  InvalidWebhookError,
  SubscriptionNotFoundError,
  UnsupportedOperationError,
  type CreateSubscriptionRequest,
} from '../src';
import execution from './fixtures/dlocal-go/subscription-execution.json';
import plan from './fixtures/dlocal-go/subscription-plan.json';
import subscription from './fixtures/dlocal-go/subscription.json';

// Invented credentials: they do not belong to any account.
const API_KEY = 'test-api-key';
const SECRET_KEY = 'test-secret-key';

/**
 * In dLocal Go a subscription is born when a payer completes a plan's checkout,
 * so the library creates one plan per subscription and identifies it by the
 * plan's id. The fixtures follow real sandbox answers.
 */
const PLAN_ID = String(plan.id); // "10834": the subscription id for the app
const DLOCAL_SUBSCRIPTION_ID = String(subscription.id); // "14457": dLocal Go's own id
const CHARGE_ID = `${execution.order_id}:${DLOCAL_SUBSCRIPTION_ID}`;

const page = (data: unknown[]) => ({ data, total_elements: data.length, total_pages: 1, page: 1, size: 10 });
const PLAN = `/v1/subscription/plan/${PLAN_ID}`;
const SUBSCRIPTIONS = `${PLAN}/subscription/all?page=1&page_size=10`;
const EXECUTIONS = `${PLAN}/subscription/${DLOCAL_SUBSCRIPTION_ID}/execution/all?page=1&page_size=100`;
const EXECUTION = `/v1/subscription/${DLOCAL_SUBSCRIPTION_ID}/execution/${execution.order_id}`;

interface Call {
  method: string;
  path: string;
  body: any;
}

/** Fake `fetch` that answers by method and path, and records each call. Never touches the network. */
function gatewayWith(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const gateway = createDLocalGoGateway({
    apiKey: API_KEY,
    secretKey: SECRET_KEY,
    environment: 'sandbox',
    fetch: (async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = url.pathname + url.search;
      const method = init?.method ?? 'GET';
      calls.push({ method, path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      const route = routes[`${method} ${path}`];
      if (!route) return new Response(JSON.stringify({ code: 4001, message: 'Not Found' }), { status: 404 });
      return new Response(JSON.stringify(route.body), { status: route.status ?? 200 });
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
  country: 'UY',
  webhookUrl: 'https://example.com/webhooks/dlocal-go',
};

const sign = (body: string) =>
  `V2-HMAC-SHA256, Signature: ${createHmac('sha256', SECRET_KEY).update(API_KEY + body).digest('hex')}`;

describe('dLocal Go: createSubscription', () => {
  it('creates a plan for the subscription and returns the link where the payer subscribes', async () => {
    const { gateway, calls } = gatewayWith({ 'POST /v1/subscription/plan': { body: plan } });
    const created = await gateway.createSubscription(request);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({
      name: 'Monthly plan',
      description: 'Monthly plan · sub-1042', // the reference is kept in the plan to read it back
      country: 'UY',
      currency: 'UYU',
      amount: 990,
      frequency_type: 'MONTHLY',
      frequency_value: 1,
      notification_url: 'https://example.com/webhooks/dlocal-go',
      success_url: 'https://example.com/back',
      back_url: 'https://example.com/back',
      error_url: 'https://example.com/back',
    });
    expect(created).toMatchObject({
      id: PLAN_ID,
      gateway: 'dlocal-go',
      status: 'pending',
      amount: { value: 990, currency: 'UYU' },
      interval: { value: 1, unit: 'months' },
      externalReference: 'sub-1042',
      description: 'Monthly plan',
    });
    // The reference and the email ride on the link, so every charge carries the reference back.
    const link = new URL(created.url!);
    expect(link.origin + link.pathname).toBe(plan.subscribe_url);
    expect(Object.fromEntries(link.searchParams)).toEqual({ external_id: 'sub-1042', email: 'buyer@example.com' });
  });

  it('sends a daily interval', async () => {
    const { gateway, calls } = gatewayWith({ 'POST /v1/subscription/plan': { body: plan } });
    await gateway.createSubscription({ ...request, interval: { value: 15, unit: 'days' } });
    expect(calls[0]?.body).toMatchObject({ frequency_type: 'DAILY', frequency_value: 15 });
    expect(calls[0]?.body.free_trial_days).toBeUndefined();
  });

  it('refuses a free trial: dLocal Go charges in full on subscribing even when the plan has one', async () => {
    // Seen on the sandbox: a plan with free_trial_days 7 charged the whole amount at once.
    const { gateway, calls } = gatewayWith({ 'POST /v1/subscription/plan': { body: plan } });
    for (const trial of [{ value: 7, unit: 'days' as const }, { value: 1, unit: 'months' as const }]) {
      const error = await gateway.createSubscription({ ...request, trial }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidRequestError);
      expect(error).toMatchObject({ field: 'trial' });
      expect((error as Error).message).toMatch(/cobra el monto completo al suscribirse/);
    }
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['no country with a currency other than USD', { country: undefined }, 'country'],
    ['a start date', { startAt: new Date('2027-01-01') }, 'startAt'],
    ['an end date', { endAt: new Date('2028-01-01') }, 'endAt'],
    ['a webhook URL that is not https', { webhookUrl: 'http://example.com/hooks' }, 'webhookUrl'],
    ['a missing payer email', { payerEmail: '' }, 'payerEmail'],
  ])('rejects %s without calling the API', async (_case, override, field) => {
    const { gateway, calls } = gatewayWith({ 'POST /v1/subscription/plan': { body: plan } });
    const error = await gateway.createSubscription({ ...request, ...override }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidRequestError);
    expect(error).toMatchObject({ field, gateway: 'dlocal-go' });
    expect(calls).toHaveLength(0);
  });

  it('does not need the country when charging in USD', async () => {
    const { gateway, calls } = gatewayWith({ 'POST /v1/subscription/plan': { body: { ...plan, currency: 'USD' } } });
    await gateway.createSubscription({ ...request, country: undefined, amount: { value: 20, currency: 'USD' } });
    expect(calls[0]?.body.country).toBeUndefined();
  });
});

describe('dLocal Go: getSubscription', () => {
  it('is pending while nobody has subscribed, and keeps offering the link with the reference', async () => {
    const { gateway } = gatewayWith({ [`GET ${PLAN}`]: { body: plan }, [`GET ${SUBSCRIPTIONS}`]: { body: page([]) } });
    const found = await gateway.getSubscription(PLAN_ID);
    expect(found).toMatchObject({ id: PLAN_ID, status: 'pending', externalReference: 'sub-1042' });
    expect(new URL(found.url!).searchParams.get('external_id')).toBe('sub-1042');
    expect(found.nextPaymentAt).toBeUndefined();
  });

  it('is active once the payer subscribed, with the next charge date read as UTC', async () => {
    const { gateway } = gatewayWith({
      [`GET ${PLAN}`]: { body: plan },
      [`GET ${SUBSCRIPTIONS}`]: { body: page([subscription]) },
    });
    const found = await gateway.getSubscription(PLAN_ID);
    expect(found).toMatchObject({
      id: PLAN_ID,
      status: 'active',
      amount: { value: 990, currency: 'UYU' },
      interval: { value: 1, unit: 'months' },
      externalReference: 'sub-1042',
      description: 'Monthly plan',
    });
    expect(found.nextPaymentAt?.toISOString()).toBe('2026-12-25T20:13:37.000Z');
    expect(found.url).toBeUndefined();
  });

  it.each([
    ['the payer started but has not paid yet', plan, { ...subscription, status: 'CREATED' }, 'pending'],
    ['the subscription was deactivated', plan, { ...subscription, active: false }, 'cancelled'],
    ['the plan was deactivated', { ...plan, active: false }, subscription, 'cancelled'],
  ])('reads the status when %s', async (_case, planBody, subscriptionBody, status) => {
    const { gateway } = gatewayWith({
      [`GET ${PLAN}`]: { body: planBody },
      [`GET ${SUBSCRIPTIONS}`]: { body: page([subscriptionBody]) },
    });
    expect((await gateway.getSubscription(PLAN_ID)).status).toBe(status);
  });

  it.each([
    ['WEEKLY', 2, { value: 14, unit: 'days' }],
    ['YEARLY', 1, { value: 12, unit: 'months' }],
  ])('reads a %s plan as an interval', async (frequency_type, frequency_value, interval) => {
    const { gateway } = gatewayWith({
      [`GET ${PLAN}`]: { body: { ...plan, frequency_type, frequency_value } },
      [`GET ${SUBSCRIPTIONS}`]: { body: page([]) },
    });
    expect((await gateway.getSubscription(PLAN_ID)).interval).toEqual(interval);
  });

  it('fails on an unknown status instead of guessing', async () => {
    const { gateway } = gatewayWith({
      [`GET ${PLAN}`]: { body: plan },
      [`GET ${SUBSCRIPTIONS}`]: { body: page([{ ...subscription, status: 'SOMETHING_NEW' }]) },
    });
    await expect(gateway.getSubscription(PLAN_ID)).rejects.toMatchObject({ code: 'gateway_error' });
  });

  it('translates a missing plan to SubscriptionNotFoundError', async () => {
    const { gateway } = gatewayWith({});
    const error = await gateway.getSubscription('999999999').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SubscriptionNotFoundError);
    expect(error).toMatchObject({ subscriptionId: '999999999', gateway: 'dlocal-go' });
  });

  it('treats an id that is not a plan id as not found, without calling the API', async () => {
    const { gateway, calls } = gatewayWith({});
    await expect(gateway.getSubscription('not-a-plan')).rejects.toBeInstanceOf(SubscriptionNotFoundError);
    expect(calls).toHaveLength(0);
  });
});

describe('dLocal Go: cancel, pause and resume', () => {
  it('cancels by deactivating the plan', async () => {
    const { gateway, calls } = gatewayWith({ [`PATCH ${PLAN}/deactivate`]: { body: { ...plan, active: false } } });
    const cancelled = await gateway.cancelSubscription(PLAN_ID);
    expect(calls[0]).toMatchObject({ method: 'PATCH', path: `${PLAN}/deactivate` });
    expect(cancelled).toMatchObject({ id: PLAN_ID, status: 'cancelled', externalReference: 'sub-1042' });
  });

  it('reports that it cannot pause nor resume', async () => {
    const { gateway, calls } = gatewayWith({});
    for (const operation of ['pauseSubscription', 'resumeSubscription'] as const) {
      const error = await gateway[operation](PLAN_ID).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UnsupportedOperationError);
      expect(error).toMatchObject({ operation, gateway: 'dlocal-go' });
    }
    expect(calls).toHaveLength(0);
  });
});

describe('dLocal Go: the charges of a subscription', () => {
  const routes = {
    [`GET ${PLAN}`]: { body: plan },
    [`GET ${SUBSCRIPTIONS}`]: { body: page([subscription]) },
    [`GET ${EXECUTIONS}`]: { body: page([execution]) },
    [`GET ${EXECUTION}`]: { body: { ...execution, subscription } },
  };
  const charge = {
    id: CHARGE_ID,
    gateway: 'dlocal-go',
    kind: 'subscription_charge',
    subscriptionId: PLAN_ID,
    status: 'paid',
    amount: { value: 990, currency: 'UYU' },
    credited: { value: 23.9, currency: 'USD' }, // dLocal Go credits this account in dollars
    externalReference: 'sub-1042',
    createdAt: new Date('2026-12-24T20:13:37.000Z'),
    paidAt: new Date('2026-12-24T20:14:14.000Z'),
  };

  it('lists them as payments carrying the reference', async () => {
    const { gateway } = gatewayWith(routes);
    expect(await gateway.listSubscriptionPayments(PLAN_ID)).toEqual([charge]);
  });

  it('returns an empty list while nobody has subscribed', async () => {
    const { gateway } = gatewayWith({ [`GET ${PLAN}`]: { body: plan }, [`GET ${SUBSCRIPTIONS}`]: { body: page([]) } });
    expect(await gateway.listSubscriptionPayments(PLAN_ID)).toEqual([]);
  });

  it.each([
    ['COMPLETED', 'paid'],
    ['PENDING', 'pending'],
    ['DECLINED', 'rejected'],
  ])('translates the status %s to %s', async (theirs, ours) => {
    const { gateway } = gatewayWith({ ...routes, [`GET ${EXECUTIONS}`]: { body: page([{ ...execution, status: theirs }]) } });
    const [payment] = await gateway.listSubscriptionPayments(PLAN_ID);
    expect(payment?.status).toBe(ours);
    expect(payment?.paidAt !== undefined).toBe(ours === 'paid');
    expect(payment?.credited !== undefined).toBe(ours === 'paid');
  });

  it('reads an attempt whose card was rejected: no amount nor reference on it, so both come from the plan', async () => {
    // The real answer for a subscription whose first charge was rejected.
    const attempt = {
      id: 80670,
      status: 'PENDING',
      order_id: execution.order_id,
      merchant_checkout_id: 310138,
      currency: 'UYU',
      created_at: '2026-12-24T20:35:15',
      updated_at: '2026-12-24T20:35:15',
      subscription: { id: subscription.id, status: 'CREATED', active: false, plan },
    };
    const { gateway } = gatewayWith({ [`GET ${EXECUTION}`]: { body: attempt } });
    const payment = await gateway.getPayment(CHARGE_ID);
    expect(payment).toMatchObject({
      kind: 'subscription_charge',
      subscriptionId: PLAN_ID,
      status: 'pending',
      amount: { value: 990, currency: 'UYU' },
      externalReference: 'sub-1042',
    });
    expect(payment.paidAt).toBeUndefined();
  });

  it('accepts the webhook of a rejected attempt without running onPaid', async () => {
    const attempt = { status: 'PENDING', order_id: execution.order_id, currency: 'UYU', subscription: { id: subscription.id, plan } };
    const { gateway } = gatewayWith({ [`GET ${EXECUTION}`]: { body: attempt } });
    // That webhook comes without the reference.
    const body = JSON.stringify({ invoiceId: execution.order_id, mid: 1, subscriptionId: subscription.id });
    const onPaid = vi.fn();
    const result = await createWebhookHandler({ gateway, onPaid }).handle({ body, headers: { authorization: sign(body) } });
    expect(result.status).toBe(200);
    expect(result.payment).toMatchObject({ status: 'pending', externalReference: 'sub-1042' });
    expect(onPaid).not.toHaveBeenCalled();
  });

  it('reads a single charge by its payment id, which is not a regular payment in dLocal Go', async () => {
    const { gateway, calls } = gatewayWith(routes);
    expect(await gateway.getPayment(CHARGE_ID)).toEqual(charge);
    expect(calls.map((call) => call.path)).toEqual([EXECUTION]);
  });

  it('answers whether the subscription is up to date', async () => {
    const { gateway } = gatewayWith(routes);
    expect(await checkSubscription(gateway, PLAN_ID)).toMatchObject({ active: true, paid: true });
  });
});

describe('dLocal Go: subscription webhooks', () => {
  // The real body of the webhook sent for a subscription charge.
  const body = JSON.stringify({
    invoiceId: execution.order_id,
    mid: 1,
    subscriptionId: subscription.id,
    externalId: 'sub-1042',
  });

  it('reads a charge webhook as a payment to fetch', async () => {
    const { gateway, calls } = gatewayWith({});
    const event = await gateway.verifyWebhook({ body, headers: { authorization: sign(body) } });
    expect(event).toEqual({ gateway: 'dlocal-go', type: 'payment', paymentId: CHARGE_ID });
    expect(calls).toHaveLength(0);
  });

  it('runs onPaid for the charge, with the subscription and the reference', async () => {
    const { gateway } = gatewayWith({ [`GET ${EXECUTION}`]: { body: { ...execution, subscription } } });
    const onPaid = vi.fn();
    const result = await createWebhookHandler({ gateway, onPaid }).handle({ body, headers: { authorization: sign(body) } });
    expect(result.status).toBe(200);
    expect(onPaid.mock.calls[0]?.[0]).toMatchObject({
      kind: 'subscription_charge',
      subscriptionId: PLAN_ID,
      status: 'paid',
      externalReference: 'sub-1042',
    });
  });

  it('does not run onPaid for a declined charge', async () => {
    const declined = { ...execution, status: 'DECLINED', subscription };
    const { gateway } = gatewayWith({ [`GET ${EXECUTION}`]: { body: declined } });
    const onPaid = vi.fn();
    const onPayment = vi.fn();
    await createWebhookHandler({ gateway, onPaid, onPayment }).handle({ body, headers: { authorization: sign(body) } });
    expect(onPaid).not.toHaveBeenCalled();
    expect(onPayment.mock.calls[0]?.[0]).toMatchObject({ status: 'rejected' });
  });

  it('rejects it when the body was altered', async () => {
    const { gateway } = gatewayWith({});
    const altered = body.replace(String(subscription.id), '14458');
    await expect(gateway.verifyWebhook({ body: altered, headers: { authorization: sign(body) } })).rejects.toBeInstanceOf(
      InvalidWebhookError,
    );
  });

  it('accepts and ignores a subscription webhook that is not about a charge', async () => {
    const { gateway } = gatewayWith({});
    const other = JSON.stringify({ mid: 1, subscriptionId: subscription.id });
    expect(await gateway.verifyWebhook({ body: other, headers: { authorization: sign(other) } })).toEqual({
      gateway: 'dlocal-go',
      type: 'other',
    });
  });
});
