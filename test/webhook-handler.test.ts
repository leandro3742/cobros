import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMockGateway,
  createWebhookHandler,
  GatewayError,
  InvalidRequestError,
  InvalidWebhookError,
  type Gateway,
  type NodeWebhookRequest,
  type Payment,
} from '../src';

const linkRequest = { amount: { value: 1500, currency: 'UYU' }, externalReference: 'order-1' };

async function gatewayWithPayment(status: Payment['status'] = 'paid') {
  const gateway = createMockGateway();
  const link = await gateway.createPaymentLink(linkRequest);
  gateway.setPaymentStatus(link.paymentId, status);
  return { gateway, link, webhook: gateway.buildWebhook(link.paymentId) };
}

describe('createWebhookHandler: options', () => {
  it('requires a gateway and at least one callback', () => {
    const gateway = createMockGateway();
    expect(() => createWebhookHandler({ gateway: undefined as never, onPaid: () => {} })).toThrow(
      InvalidRequestError,
    );
    expect(() => createWebhookHandler({ gateway })).toThrow(InvalidRequestError);
  });
});

describe('createWebhookHandler: handle', () => {
  it('verifies, fetches the payment, calls onPaid and answers 200', async () => {
    const { gateway, link, webhook } = await gatewayWithPayment('paid');
    const onPaid = vi.fn();
    const onPayment = vi.fn();
    const result = await createWebhookHandler({ gateway, onPaid, onPayment }).handle(webhook);

    expect(result.status).toBe(200);
    expect(result.payment).toMatchObject({ id: link.paymentId, status: 'paid', externalReference: 'order-1' });
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onPaid.mock.calls[0]?.[0]).toMatchObject({ status: 'paid', externalReference: 'order-1' });
    expect(onPayment).toHaveBeenCalledTimes(1);
  });

  it.each(['pending', 'rejected', 'expired', 'cancelled', 'refunded', 'disputed'] as const)(
    'does not call onPaid for a %s payment, but calls onPayment',
    async (status) => {
      const { gateway, webhook } = await gatewayWithPayment(status);
      const onPaid = vi.fn();
      const onPayment = vi.fn();
      const result = await createWebhookHandler({ gateway, onPaid, onPayment }).handle(webhook);
      expect(result.status).toBe(200);
      expect(onPaid).not.toHaveBeenCalled();
      expect(onPayment.mock.calls[0]?.[0]).toMatchObject({ status });
    },
  );

  it('answers 400 and calls nothing when the signature is not valid', async () => {
    const { gateway, webhook } = await gatewayWithPayment('paid');
    const onPaid = vi.fn();
    const onError = vi.fn();
    const handler = createWebhookHandler({ gateway, onPaid, onError });
    const result = await handler.handle({ body: webhook.body, headers: {} });

    expect(result).toEqual({ status: 400, payment: null, subscription: null });
    expect(onPaid).not.toHaveBeenCalled();
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(InvalidWebhookError);
  });

  it('answers 500 so the gateway retries when the gateway is down', async () => {
    const { gateway, webhook } = await gatewayWithPayment('paid');
    const onPaid = vi.fn();
    const onError = vi.fn();
    const handler = createWebhookHandler({ gateway, onPaid, onError });
    // verifyWebhook consumes nothing from the gateway, so fail the payment lookup.
    const failing: Gateway = {
      ...gateway,
      getPayment: async () => {
        throw new GatewayError('mock', 'Caída simulada', { retryable: true });
      },
    };
    const result = await createWebhookHandler({ gateway: failing, onPaid, onError }).handle(webhook);

    expect(result.status).toBe(500);
    expect(onPaid).not.toHaveBeenCalled();
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(GatewayError);
    expect((await handler.handle(webhook)).status).toBe(200);
  });

  it('answers 500 when the callback throws, so the webhook is delivered again', async () => {
    const { gateway, webhook } = await gatewayWithPayment('paid');
    const failure = new Error('database is down');
    const onError = vi.fn();
    const handler = createWebhookHandler({
      gateway,
      onPaid: async () => {
        throw failure;
      },
      onError,
    });
    expect((await handler.handle(webhook)).status).toBe(500);
    expect(onError).toHaveBeenCalledWith(failure);
  });

  it('answers 200 without callbacks when the webhook is not about a payment', async () => {
    const base = createMockGateway();
    const gateway: Gateway = { ...base, verifyWebhook: async () => ({ gateway: 'mock', type: 'other' }) };
    const onPayment = vi.fn();
    const result = await createWebhookHandler({ gateway, onPayment }).handle({ body: '{}', headers: {} });
    expect(result).toEqual({ status: 200, payment: null, subscription: null });
    expect(onPayment).not.toHaveBeenCalled();
  });

  it('keeps answering correctly when onError itself throws', async () => {
    const { gateway, webhook } = await gatewayWithPayment('paid');
    const handler = createWebhookHandler({
      gateway,
      onPaid: () => {},
      onError: () => {
        throw new Error('logger is broken');
      },
    });
    expect((await handler.handle({ body: webhook.body, headers: {} })).status).toBe(400);
  });

  it('picks the gateway per request, for apps with one gateway per customer', async () => {
    const a = await gatewayWithPayment('paid');
    const b = createMockGateway({ webhookSecret: 'another-secret' });
    const byCustomer: Record<string, Gateway> = { a: a.gateway, b };
    const onPaid = vi.fn();
    const handler = createWebhookHandler({
      gateway: (webhook) => byCustomer[new URL(webhook.url ?? '', 'http://x').pathname.split('/')[2] ?? '']!,
      onPaid,
    });

    expect((await handler.handle({ ...a.webhook, url: '/webhooks/a' })).status).toBe(200);
    expect(onPaid).toHaveBeenCalledTimes(1);
    // The same webhook sent to another customer's URL fails that customer's signature check.
    expect((await handler.handle({ ...a.webhook, url: '/webhooks/b' })).status).toBe(400);
    expect(onPaid).toHaveBeenCalledTimes(1);
  });

  it('answers 500 when the gateway cannot be resolved', async () => {
    const { webhook } = await gatewayWithPayment('paid');
    const handler = createWebhookHandler({
      gateway: async () => {
        throw new Error('unknown customer');
      },
      onPaid: () => {},
    });
    expect((await handler.handle(webhook)).status).toBe(500);
  });
});

describe('createWebhookHandler: subscriptions', () => {
  const subscriptionRequest = {
    amount: { value: 990, currency: 'UYU' },
    interval: { value: 1, unit: 'months' as const },
    externalReference: 'sub-1',
    description: 'Monthly plan',
    payerEmail: 'buyer@example.com',
    backUrl: 'https://example.com/back',
  };

  it('calls onSubscription with the current state when a subscription changes', async () => {
    const gateway = createMockGateway();
    const created = await gateway.createSubscription(subscriptionRequest);
    gateway.setSubscriptionStatus(created.id, 'active'); // the payer authorised it
    const onSubscription = vi.fn();
    const onPaid = vi.fn();

    const result = await createWebhookHandler({ gateway, onSubscription, onPaid }).handle(
      gateway.buildSubscriptionWebhook(created.id),
    );

    expect(result.status).toBe(200);
    expect(result.subscription).toMatchObject({ id: created.id, status: 'active', externalReference: 'sub-1' });
    expect(result.payment).toBeNull();
    expect(onSubscription).toHaveBeenCalledTimes(1);
    expect(onSubscription.mock.calls[0]?.[0]).toMatchObject({ status: 'active', externalReference: 'sub-1' });
    expect(onPaid).not.toHaveBeenCalled();
  });

  it('delivers each charge of a subscription through onPaid, with the subscription reference', async () => {
    const gateway = createMockGateway();
    const created = await gateway.createSubscription(subscriptionRequest);
    gateway.setSubscriptionStatus(created.id, 'active');
    const charge = gateway.chargeSubscription(created.id);
    const onPaid = vi.fn();
    const onSubscription = vi.fn();

    const result = await createWebhookHandler({ gateway, onPaid, onSubscription }).handle(
      gateway.buildWebhook(charge.id),
    );

    expect(result.status).toBe(200);
    expect(onPaid.mock.calls[0]?.[0]).toMatchObject({ id: charge.id, status: 'paid', externalReference: 'sub-1' });
    expect(onSubscription).not.toHaveBeenCalled();
  });

  it('does not call onPaid for a rejected charge', async () => {
    const gateway = createMockGateway();
    const created = await gateway.createSubscription(subscriptionRequest);
    const charge = gateway.chargeSubscription(created.id, 'rejected');
    const onPaid = vi.fn();
    const onPayment = vi.fn();
    await createWebhookHandler({ gateway, onPaid, onPayment }).handle(gateway.buildWebhook(charge.id));
    expect(onPaid).not.toHaveBeenCalled();
    expect(onPayment.mock.calls[0]?.[0]).toMatchObject({ status: 'rejected' });
  });

  it('accepts a subscription webhook without fetching anything when nobody listens for it', async () => {
    const base = createMockGateway();
    const created = await base.createSubscription(subscriptionRequest);
    const getSubscription = vi.fn(base.getSubscription);
    const gateway: Gateway = { ...base, getSubscription };
    const result = await createWebhookHandler({ gateway, onPaid: () => {} }).handle(
      base.buildSubscriptionWebhook(created.id),
    );
    expect(result).toEqual({ status: 200, payment: null, subscription: null });
    expect(getSubscription).not.toHaveBeenCalled();
  });

  it('answers 500 when onSubscription throws, so the webhook is delivered again', async () => {
    const gateway = createMockGateway();
    const created = await gateway.createSubscription(subscriptionRequest);
    const handler = createWebhookHandler({
      gateway,
      onSubscription: async () => {
        throw new Error('database is down');
      },
    });
    expect((await handler.handle(gateway.buildSubscriptionWebhook(created.id))).status).toBe(500);
  });

  it('rejects a subscription webhook with a bad signature', async () => {
    const gateway = createMockGateway();
    const created = await gateway.createSubscription(subscriptionRequest);
    const onSubscription = vi.fn();
    const webhook = gateway.buildSubscriptionWebhook(created.id);
    const result = await createWebhookHandler({ gateway, onSubscription }).handle({ body: webhook.body, headers: {} });
    expect(result.status).toBe(400);
    expect(onSubscription).not.toHaveBeenCalled();
  });
});

describe('createWebhookHandler: fetch adapter', () => {
  it('reads a Fetch API request and answers with a Response', async () => {
    const { gateway, webhook } = await gatewayWithPayment('paid');
    const onPaid = vi.fn();
    const handler = createWebhookHandler({ gateway, onPaid });
    // Passed detached, as in `export const POST = handler.fetch`.
    const { fetch: post } = handler;

    const ok = await post(
      new Request('https://app.example/webhooks', { method: 'POST', body: webhook.body, headers: webhook.headers }),
    );
    expect(ok.status).toBe(200);
    expect(onPaid).toHaveBeenCalledTimes(1);

    const tampered = await post(
      new Request('https://app.example/webhooks', {
        method: 'POST',
        body: webhook.body.replace('MOCK-1', 'MOCK-2'),
        headers: webhook.headers,
      }),
    );
    expect(tampered.status).toBe(400);
    expect(onPaid).toHaveBeenCalledTimes(1);
  });
});

describe('createWebhookHandler: node adapter', () => {
  let server: Server | undefined;

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  /** Starts a real local HTTP server; `prepare` can mimic what a body parser does. */
  async function listen(
    handler: ReturnType<typeof createWebhookHandler>,
    prepare?: (req: NodeWebhookRequest) => void | Promise<void>,
  ): Promise<string> {
    // Passed detached, as in `app.post('/webhooks', handler.node)`.
    const { node } = handler;
    server = createServer(async (req, res) => {
      await prepare?.(req);
      await node(req, res);
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/webhooks`;
  }

  async function readAll(req: NodeWebhookRequest): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  it('reads the raw body from the stream and answers 200', async () => {
    const { gateway, webhook } = await gatewayWithPayment('paid');
    const onPaid = vi.fn();
    const url = await listen(createWebhookHandler({ gateway, onPaid }));

    const response = await fetch(url, { method: 'POST', body: webhook.body, headers: webhook.headers });
    expect(response.status).toBe(200);
    expect(onPaid).toHaveBeenCalledTimes(1);
  });

  it('accepts a body already read as a Buffer, as express.raw() leaves it', async () => {
    const { gateway, webhook } = await gatewayWithPayment('paid');
    const onPaid = vi.fn();
    const url = await listen(createWebhookHandler({ gateway, onPaid }), async (req) => {
      req.body = await readAll(req);
    });

    const response = await fetch(url, { method: 'POST', body: webhook.body, headers: webhook.headers });
    expect(response.status).toBe(200);
    expect(onPaid).toHaveBeenCalledTimes(1);
  });

  it('answers 400 to a webhook with a bad signature', async () => {
    const { gateway, webhook } = await gatewayWithPayment('paid');
    const onPaid = vi.fn();
    const url = await listen(createWebhookHandler({ gateway, onPaid }));

    const response = await fetch(url, { method: 'POST', body: webhook.body });
    expect(response.status).toBe(400);
    expect(onPaid).not.toHaveBeenCalled();
  });

  it('answers 500 and explains the fix when a JSON parser already consumed the body', async () => {
    const { gateway, webhook } = await gatewayWithPayment('paid');
    const onPaid = vi.fn();
    const onError = vi.fn();
    const url = await listen(createWebhookHandler({ gateway, onPaid, onError }), async (req) => {
      req.body = JSON.parse((await readAll(req)).toString());
    });

    const response = await fetch(url, { method: 'POST', body: webhook.body, headers: webhook.headers });
    expect(response.status).toBe(500);
    expect(onPaid).not.toHaveBeenCalled();
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(InvalidRequestError);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/express\.raw/);
  });

  it('rejects a body over the size limit', async () => {
    const { gateway } = await gatewayWithPayment('paid');
    const onError = vi.fn();
    const url = await listen(createWebhookHandler({ gateway, onPaid: () => {}, onError }));

    const response = await fetch(url, { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) });
    expect(response.status).toBe(500);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/tamaño máximo/);
  });

  it('uses originalUrl when the framework provides it', async () => {
    const { gateway, webhook } = await gatewayWithPayment('paid');
    const seen: (string | undefined)[] = [];
    const url = await listen(
      createWebhookHandler({
        gateway: (incoming) => {
          seen.push(incoming.url);
          return gateway;
        },
        onPaid: () => {},
      }),
      (req) => {
        req.originalUrl = '/api/webhooks?customer=7';
      },
    );
    await fetch(url, { method: 'POST', body: webhook.body, headers: webhook.headers });
    expect(seen).toEqual(['/api/webhooks?customer=7']);
  });
});
