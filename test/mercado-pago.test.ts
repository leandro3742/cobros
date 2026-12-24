import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  createMercadoPagoGateway,
  GatewayError,
  handleWebhook,
  InvalidCredentialsError,
  InvalidRequestError,
  InvalidWebhookError,
  PaymentNotFoundError,
  UnsupportedOperationError,
} from '../src';
import errorCredentials400 from './fixtures/mercado-pago/error-credentials-400.json';
import errorCredentials from './fixtures/mercado-pago/error-credentials.json';
import errorInvalidRequest from './fixtures/mercado-pago/error-invalid-request.json';
import errorNotFound from './fixtures/mercado-pago/error-payment-not-found.json';
import paymentApproved from './fixtures/mercado-pago/payment-approved.json';
import preferenceCreated from './fixtures/mercado-pago/preference-created.json';

// Made-up credentials: they do not belong to any account.
const ACCESS_TOKEN = 'test-access-token';
const WEBHOOK_SECRET = 'test-webhook-secret';

const webhookBody = readFileSync(
  new URL('./fixtures/mercado-pago/webhook-payment.json', import.meta.url),
  'utf8',
).trim();

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

/** Fake `fetch`: answers what it is told and records every call. Never touches the network. */
function gatewayWith(status: number, body: unknown, withSecret = true) {
  const calls: Call[] = [];
  const gateway = createMercadoPagoGateway({
    accessToken: ACCESS_TOKEN,
    webhookSecret: withSecret ? WEBHOOK_SECRET : undefined,
    fetch: (async (input: unknown, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: init?.headers as Record<string, string>,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    }) as typeof fetch,
  });
  return { gateway, calls };
}

const linkRequest = {
  amount: { value: 1500.5, currency: 'UYU' },
  externalReference: 'orden-1042',
  description: 'Orden 1042',
};

/** Signs the way Mercado Pago does: `id:<id>;request-id:<request>;ts:<ts>;`. */
function sign(id: string | undefined, requestId: string | undefined, ts = '1704908010', secret = WEBHOOK_SECRET) {
  const manifest =
    [id && `id:${id}`, requestId && `request-id:${requestId}`, `ts:${ts}`].filter(Boolean).join(';') + ';';
  return `ts=${ts},v1=${createHmac('sha256', secret).update(manifest).digest('hex')}`;
}

const validWebhook = {
  body: webhookBody,
  url: '/avisos?data.id=20359978&type=payment',
  headers: { 'x-signature': sign('20359978', 'req-1'), 'x-request-id': 'req-1' },
};

describe('Mercado Pago: creating the gateway', () => {
  it('requires the access token', () => {
    expect(() => createMercadoPagoGateway({ accessToken: '' })).toThrow(InvalidCredentialsError);
  });

  it('does not expose the credentials when the instance is inspected', () => {
    const { gateway } = gatewayWith(200, {});
    const dump = inspect(gateway, { depth: 10, showHidden: true }) + JSON.stringify(gateway);
    expect(dump).not.toContain(ACCESS_TOKEN);
    expect(dump).not.toContain(WEBHOOK_SECRET);
  });
});

describe('Mercado Pago: createPaymentLink', () => {
  it('creates a preference and returns the payment URL', async () => {
    const { gateway, calls } = gatewayWith(201, preferenceCreated);
    const link = await gateway.createPaymentLink({
      ...linkRequest,
      payer: {
        name: 'Ana Pereira',
        email: 'ana@example.com',
        phone: '099123456',
        document: { type: 'CI', number: '12345672' },
      },
      successUrl: 'https://example.com/gracias',
      backUrl: 'https://example.com/carrito',
      webhookUrl: 'https://example.com/avisos',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.mercadopago.com/checkout/preferences');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers).toMatchObject({
      Authorization: `Bearer ${ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    });
    expect(calls[0]?.body).toEqual({
      items: [{ id: 'orden-1042', title: 'Orden 1042', quantity: 1, unit_price: 1500.5, currency_id: 'UYU' }],
      external_reference: 'orden-1042',
      payer: {
        name: 'Ana Pereira',
        email: 'ana@example.com',
        phone: { number: '099123456' },
        identification: { type: 'CI', number: '12345672' },
      },
      back_urls: {
        success: 'https://example.com/gracias',
        pending: 'https://example.com/gracias',
        failure: 'https://example.com/carrito',
      },
      auto_return: 'approved',
      notification_url: 'https://example.com/avisos',
    });

    expect(link).toEqual({
      linkId: '202809963-920c288b-4ebb-40be-966f-700250fa5370',
      url: preferenceCreated.init_point,
      status: 'pending',
      amount: { value: 1500.5, currency: 'UYU' },
      externalReference: 'orden-1042',
      createdAt: new Date('2024-11-25T14:03:12.000Z'),
    });
    // The payment is born when the payer pays: there is no payment id yet.
    expect(link.paymentId).toBeUndefined();
  });

  it('sends the minimum when no optional fields are given', async () => {
    const { gateway, calls } = gatewayWith(201, preferenceCreated);
    await gateway.createPaymentLink({ amount: { value: 100, currency: 'UYU' }, externalReference: 'orden-1042' });
    expect(calls[0]?.body).toEqual({
      items: [{ id: 'orden-1042', title: 'Pago orden-1042', quantity: 1, unit_price: 100, currency_id: 'UYU' }],
      external_reference: 'orden-1042',
    });
  });

  it('translates the expiration to expiration dates', async () => {
    const { gateway, calls } = gatewayWith(201, preferenceCreated);
    await gateway.createPaymentLink({ ...linkRequest, expiration: { value: 2, unit: 'hours' } });
    const body = calls[0]?.body;
    expect(body.expires).toBe(true);
    const from = new Date(body.expiration_date_from).getTime();
    const to = new Date(body.expiration_date_to).getTime();
    expect(to - from).toBe(2 * 60 * 60 * 1000);
    expect(Math.abs(from - Date.now())).toBeLessThan(5000);
  });

  it('returns the expiry date that Mercado Pago stored', async () => {
    const stored = {
      ...preferenceCreated,
      expires: true,
      expiration_date_from: '2026-12-21T16:57:22.604+00:00',
      expiration_date_to: '2026-12-21T16:58:22.604+00:00',
    };
    const { gateway } = gatewayWith(201, stored);
    const link = await gateway.createPaymentLink({ ...linkRequest, expiration: { value: 1, unit: 'minutes' } });
    expect(link.expiresAt).toEqual(new Date('2026-12-21T16:58:22.604Z'));
  });

  it('falls back to the requested expiry when the response does not echo it', async () => {
    const { expires: _expires, ...withoutExpiry } = preferenceCreated;
    const { gateway } = gatewayWith(201, withoutExpiry);
    const before = Date.now();
    const link = await gateway.createPaymentLink({ ...linkRequest, expiration: { value: 3, unit: 'days' } });
    const expected = before + 3 * 24 * 60 * 60 * 1000;
    expect(Math.abs((link.expiresAt?.getTime() ?? 0) - expected)).toBeLessThan(5000);
  });

  it('returns no expiry date when the link does not expire', async () => {
    const { gateway } = gatewayWith(201, preferenceCreated);
    expect((await gateway.createPaymentLink(linkRequest)).expiresAt).toBeUndefined();
  });

  it.each([
    ['with spaces', 'orden 1042'],
    ['with special characters', 'orden#1042'],
    ['longer than 64 characters', 'x'.repeat(65)],
  ])('rejects a reference %s without calling the API', async (_case, externalReference) => {
    const { gateway, calls } = gatewayWith(201, preferenceCreated);
    const error = await gateway.createPaymentLink({ ...linkRequest, externalReference }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidRequestError);
    expect(error).toMatchObject({ field: 'externalReference', gateway: 'mercado-pago' });
    expect(calls).toHaveLength(0);
  });

  it('rejects an invalid amount without calling the API', async () => {
    const { gateway, calls } = gatewayWith(201, preferenceCreated);
    await expect(
      gateway.createPaymentLink({ ...linkRequest, amount: { value: 0, currency: 'UYU' } }),
    ).rejects.toBeInstanceOf(InvalidRequestError);
    expect(calls).toHaveLength(0);
  });

  it('fails with GatewayError when the response has no payment URL', async () => {
    const { init_point: _omitted, ...withoutUrl } = preferenceCreated;
    const { gateway } = gatewayWith(201, withoutUrl);
    await expect(gateway.createPaymentLink(linkRequest)).rejects.toBeInstanceOf(GatewayError);
  });

  it('translates a validation 400 to InvalidRequestError', async () => {
    const { gateway } = gatewayWith(400, errorInvalidRequest);
    await expect(gateway.createPaymentLink(linkRequest)).rejects.toBeInstanceOf(InvalidRequestError);
  });
});

describe('Mercado Pago: getPayment', () => {
  it('fetches by id and translates the payment', async () => {
    const { gateway, calls } = gatewayWith(200, paymentApproved);
    const payment = await gateway.getPayment('20359978');
    expect(calls[0]?.url).toBe('https://api.mercadopago.com/v1/payments/20359978');
    expect(calls[0]?.method).toBe('GET');
    expect(payment).toEqual({
      id: '20359978',
      gateway: 'mercado-pago',
      kind: 'payment',
      status: 'paid',
      amount: { value: 1500.5, currency: 'UYU' },
      credited: { value: 1409.12, currency: 'UYU' },
      fee: { value: 91.38, currency: 'UYU' },
      externalReference: 'orden-1042',
      payer: {
        name: 'Ana Pereira',
        email: 'ana@example.com',
        document: { type: 'CI', number: '12345672' },
      },
      createdAt: new Date('2024-11-25T14:04:58.000Z'),
      paidAt: new Date('2024-11-25T14:05:02.000Z'),
    });
  });

  it.each([
    ['pending', null, 'pending'],
    ['in_process', null, 'pending'],
    ['authorized', null, 'pending'],
    ['approved', 'accredited', 'paid'],
    ['rejected', 'cc_rejected_other_reason', 'rejected'],
    ['cancelled', 'by_payer', 'cancelled'],
    ['cancelled', 'expired', 'expired'],
    ['refunded', null, 'refunded'],
    ['charged_back', null, 'refunded'],
    ['in_mediation', null, 'disputed'],
  ])('translates %s (%s) to %s', async (status, status_detail, own) => {
    const { gateway } = gatewayWith(200, { ...paymentApproved, status, status_detail });
    expect((await gateway.getPayment('20359978')).status).toBe(own);
  });

  it('reports what was credited and the fee, as on a real payment', async () => {
    // Real answer: UYU 100 charged, UYU 93.91 credited, UYU 6.09 of fee.
    const real = {
      ...paymentApproved,
      transaction_amount: 100,
      transaction_details: { net_received_amount: 93.91, total_paid_amount: 100 },
      fee_details: [{ type: 'mercadopago_fee', amount: 6.09, fee_payer: 'collector' }],
    };
    const { gateway } = gatewayWith(200, real);
    const payment = await gateway.getPayment('20359978');
    expect(payment.amount).toEqual({ value: 100, currency: 'UYU' });
    expect(payment.credited).toEqual({ value: 93.91, currency: 'UYU' });
    expect(payment.fee).toEqual({ value: 6.09, currency: 'UYU' });
  });

  it('adds up several fees and leaves out the ones the payer bears', async () => {
    const real = {
      ...paymentApproved,
      fee_details: [
        { type: 'mercadopago_fee', amount: 6.09, fee_payer: 'collector' },
        { type: 'financing_fee', amount: 12.5, fee_payer: 'payer' },
        { type: 'application_fee', amount: 1.1, fee_payer: 'collector' },
      ],
    };
    const { gateway } = gatewayWith(200, real);
    expect((await gateway.getPayment('20359978')).fee).toEqual({ value: 7.19, currency: 'UYU' });
  });

  it.each([
    ['refunded', 93.91], // Mercado Pago keeps reporting the net amount after a refund
    ['pending', 0],
    ['rejected', 0],
  ])('reports nothing credited for a %s payment', async (status, net) => {
    const real = { ...paymentApproved, status, transaction_details: { net_received_amount: net } };
    const { gateway } = gatewayWith(200, real);
    const payment = await gateway.getPayment('20359978');
    expect(payment.credited).toBeUndefined();
    expect(payment.fee).toBeUndefined();
  });

  it('accepts the amount as text and tolerates an empty payer', async () => {
    const { gateway } = gatewayWith(200, { ...paymentApproved, transaction_amount: '24.50', payer: null });
    const payment = await gateway.getPayment('20359978');
    expect(payment.amount.value).toBe(24.5);
    expect(payment.payer).toBeUndefined();
  });

  it('fails with GatewayError on an unknown status', async () => {
    const { gateway } = gatewayWith(200, { ...paymentApproved, status: 'something_new' });
    await expect(gateway.getPayment('20359978')).rejects.toBeInstanceOf(GatewayError);
  });

  it('translates a 404 to PaymentNotFoundError', async () => {
    const { gateway } = gatewayWith(404, errorNotFound);
    const error = await gateway.getPayment('1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentNotFoundError);
    expect(error).toMatchObject({ paymentId: '1', gateway: 'mercado-pago' });
  });

  it('treats an id that is not a payment id as not found, without calling the API', async () => {
    const { gateway, calls } = gatewayWith(200, paymentApproved);
    await expect(gateway.getPayment(preferenceCreated.id)).rejects.toBeInstanceOf(PaymentNotFoundError);
    expect(calls).toHaveLength(0);
  });
});

describe('Mercado Pago: findPaymentByReference', () => {
  const rejected = { ...paymentApproved, id: 20359977, status: 'rejected', date_approved: null };

  it('searches by external reference, newest first', async () => {
    const { gateway, calls } = gatewayWith(200, { paging: { total: 1 }, results: [paymentApproved] });
    const payment = await gateway.findPaymentByReference('orden-1042');
    const url = new URL(calls[0]!.url);
    expect(url.origin + url.pathname).toBe('https://api.mercadopago.com/v1/payments/search');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      external_reference: 'orden-1042',
      sort: 'date_created',
      criteria: 'desc',
    });
    expect(payment).toMatchObject({ id: '20359978', status: 'paid' });
  });

  it('returns null when there are no payments yet', async () => {
    const { gateway } = gatewayWith(200, { paging: { total: 0 }, results: [] });
    expect(await gateway.findPaymentByReference('orden-1042')).toBeNull();
  });

  it('prefers the approved payment even when a newer attempt was rejected', async () => {
    const { gateway } = gatewayWith(200, { results: [rejected, paymentApproved] });
    expect(await gateway.findPaymentByReference('orden-1042')).toMatchObject({ id: '20359978' });
  });

  it('returns the most recent one when none is paid', async () => {
    const older = { ...rejected, id: 20359900 };
    const { gateway } = gatewayWith(200, { results: [rejected, older] });
    expect(await gateway.findPaymentByReference('orden-1042')).toMatchObject({
      id: '20359977',
      status: 'rejected',
    });
  });

  it('discards payments of another reference', async () => {
    const foreign = { ...paymentApproved, external_reference: 'orden-9999' };
    const { gateway } = gatewayWith(200, { results: [foreign] });
    expect(await gateway.findPaymentByReference('orden-1042')).toBeNull();
  });

  it('accepts the response wrapped in a list, as in the documentation example', async () => {
    const { gateway } = gatewayWith(200, [{ paging: {}, results: [paymentApproved] }]);
    expect(await gateway.findPaymentByReference('orden-1042')).toMatchObject({ id: '20359978' });
  });

  it('fails with GatewayError when the response has no results', async () => {
    const { gateway } = gatewayWith(200, { other: 'thing' });
    await expect(gateway.findPaymentByReference('orden-1042')).rejects.toBeInstanceOf(GatewayError);
  });
});

describe('Mercado Pago: gateway errors', () => {
  it.each([
    [401, errorCredentials],
    [403, { message: 'The caller is not authorized to access this resource.' }],
    [400, errorCredentials400],
  ])('translates invalid credentials (HTTP %i)', async (status, body) => {
    const { gateway } = gatewayWith(status, body);
    const error = await gateway.createPaymentLink(linkRequest).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidCredentialsError);
    expect(inspect(error, { depth: 10, showHidden: true })).not.toContain(ACCESS_TOKEN);
  });

  it.each([429, 500, 503])('marks HTTP %i as retryable', async (status) => {
    const { gateway } = gatewayWith(status, { message: 'x' });
    const error = await gateway.getPayment('1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect(error).toMatchObject({ retryable: true, httpStatus: status });
  });

  it('translates a network failure to a retryable GatewayError', async () => {
    const gateway = createMercadoPagoGateway({
      accessToken: ACCESS_TOKEN,
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    });
    const error = await gateway.getPayment('1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect(error).toMatchObject({ retryable: true, gateway: 'mercado-pago' });
  });
});

describe('Mercado Pago: verifyWebhook', () => {
  const { gateway } = gatewayWith(200, paymentApproved);

  it('accepts a correctly signed webhook and does not call the API', async () => {
    const own = gatewayWith(200, paymentApproved);
    expect(await own.gateway.verifyWebhook(validWebhook)).toEqual({
      gateway: 'mercado-pago',
      type: 'payment',
      paymentId: '20359978',
    });
    expect(own.calls).toHaveLength(0);
  });

  it('accepts a full URL, Headers and a body in bytes', async () => {
    const event = await gateway.verifyWebhook({
      body: Buffer.from(webhookBody),
      url: 'https://example.com/avisos?cliente=7&data.id=20359978&type=payment',
      headers: new Headers({ 'X-Signature': sign('20359978', 'req-1'), 'X-Request-Id': 'req-1' }),
    });
    expect(event).toMatchObject({ type: 'payment', paymentId: '20359978' });
  });

  it('uses the id in the body when no URL is given, which must match the signed one', async () => {
    const { url: _noUrl, ...withoutUrl } = validWebhook;
    expect(await gateway.verifyWebhook(withoutUrl)).toMatchObject({ type: 'payment', paymentId: '20359978' });
  });

  it('accepts a webhook without x-request-id when it was signed that way', async () => {
    const event = await gateway.verifyWebhook({
      ...validWebhook,
      headers: { 'x-signature': sign('20359978', undefined) },
    });
    expect(event).toMatchObject({ paymentId: '20359978' });
  });

  it('accepts an alphanumeric id signed in lowercase', async () => {
    const event = await gateway.verifyWebhook({
      body: '{"type":"otra_cosa","data":{"id":"ABC123"}}',
      url: '/avisos?data.id=ABC123',
      headers: { 'x-signature': sign('abc123', 'req-1'), 'x-request-id': 'req-1' },
    });
    expect(event).toEqual({ gateway: 'mercado-pago', type: 'other' });
  });

  it('takes the id from the signed value and not from the body, which is not signed', async () => {
    // Someone replays an authentic webhook, changing the body to point at another payment.
    const event = await gateway.verifyWebhook({
      ...validWebhook,
      body: webhookBody.replace('20359978', '99999999'),
    });
    expect(event).toMatchObject({ paymentId: '20359978' });
  });

  it('returns type "other" for authentic webhooks that are not about payments', async () => {
    const event = await gateway.verifyWebhook({
      body: '{"type":"topic_merchant_order_wh","data":{"id":"555"}}',
      url: '/avisos?data.id=555&type=topic_merchant_order_wh',
      headers: { 'x-signature': sign('555', 'req-2'), 'x-request-id': 'req-2' },
    });
    expect(event).toEqual({ gateway: 'mercado-pago', type: 'other' });
  });

  describe('legacy feed (IPN), sent alongside every signed webhook', () => {
    // Shapes taken from real deliveries: `?id=...&topic=...` with body `{ resource, topic }`.
    // Their signature cannot be verified with the webhook secret.
    const legacyPayment = {
      body: '{"resource":"20359978","topic":"payment"}',
      url: '/webhooks?id=20359978&topic=payment',
      headers: { 'x-signature': 'ts=1704908010,v1=' + 'a'.repeat(64), 'x-request-id': 'req-3' },
    };

    it('is accepted and ignored: it never identifies a payment', async () => {
      expect(await gateway.verifyWebhook(legacyPayment)).toEqual({ gateway: 'mercado-pago', type: 'other' });
    });

    it('is ignored for merchant orders too, and without the URL', async () => {
      const event = await gateway.verifyWebhook({
        body: '{"resource":"https://api.mercadolibre.com/merchant_orders/555","topic":"merchant_order"}',
        headers: {},
      });
      expect(event).toEqual({ gateway: 'mercado-pago', type: 'other' });
    });

    it('does not reach the gateway or the callbacks through handleWebhook', async () => {
      const own = gatewayWith(200, paymentApproved);
      expect(await handleWebhook(own.gateway, legacyPayment)).toBeNull();
      expect(own.calls).toHaveLength(0);
    });

    it('cannot be used to skip the signature: with data.id present, it is verified', async () => {
      const forged = {
        body: '{"topic":"payment","type":"payment","data":{"id":"20359978"}}',
        url: '/webhooks?id=20359978&topic=payment&data.id=20359978&type=payment',
        headers: { 'x-signature': 'ts=1704908010,v1=' + 'a'.repeat(64), 'x-request-id': 'req-3' },
      };
      await expect(gateway.verifyWebhook(forged)).rejects.toBeInstanceOf(InvalidWebhookError);
      const inBody = { ...forged, url: '/webhooks?id=20359978&topic=payment' };
      await expect(gateway.verifyWebhook(inBody)).rejects.toBeInstanceOf(InvalidWebhookError);
    });
  });

  it.each([
    ['without a signature', { ...validWebhook, headers: { 'x-request-id': 'req-1' } }],
    ['with a malformed signature', { ...validWebhook, headers: { 'x-signature': 'v1=abc', 'x-request-id': 'req-1' } }],
    [
      'signed with another secret',
      {
        ...validWebhook,
        headers: { 'x-signature': sign('20359978', 'req-1', '1704908010', 'other'), 'x-request-id': 'req-1' },
      },
    ],
    ['with the id in the URL altered', { ...validWebhook, url: '/avisos?data.id=99999999&type=payment' }],
    ['with another x-request-id', { ...validWebhook, headers: { ...validWebhook.headers, 'x-request-id': 'req-9' } }],
    [
      'with the timestamp altered',
      {
        ...validWebhook,
        headers: {
          'x-signature': sign('20359978', 'req-1').replace('ts=1704908010', 'ts=1704908011'),
          'x-request-id': 'req-1',
        },
      },
    ],
    ['with a body that is not JSON', { ...validWebhook, body: 'hola' }],
    ['with an already parsed body', { ...validWebhook, body: JSON.parse(webhookBody) as never }],
  ])('rejects a webhook %s', async (_case, webhook) => {
    const error = await gateway.verifyWebhook(webhook).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidWebhookError);
    expect(error).toMatchObject({ code: 'invalid_webhook', gateway: 'mercado-pago' });
  });

  it('asks for the webhook secret when it was not configured', async () => {
    const withoutSecret = gatewayWith(200, paymentApproved, false);
    const error = await withoutSecret.gateway.verifyWebhook(validWebhook).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidCredentialsError);
    expect((error as Error).message).toMatch(/webhookSecret/);
  });

  it('handleWebhook verifies and returns the payment with its current status', async () => {
    const own = gatewayWith(200, paymentApproved);
    const payment = await handleWebhook(own.gateway, validWebhook);
    expect(payment).toMatchObject({ id: '20359978', status: 'paid', externalReference: 'orden-1042' });
    expect(own.calls.map((call) => call.url)).toEqual(['https://api.mercadopago.com/v1/payments/20359978']);
  });
});

describe('Mercado Pago: getExchangeRate', () => {
  it('reports it is not available, without calling the API', async () => {
    const { gateway, calls } = gatewayWith(200, {});
    const error = await gateway.getExchangeRate({ from: 'USD', to: 'UYU' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnsupportedOperationError);
    expect(error).toMatchObject({ code: 'unsupported_operation', operation: 'getExchangeRate' });
    expect(calls).toHaveLength(0);
  });
});
