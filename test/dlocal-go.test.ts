import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  createDLocalGoGateway,
  GatewayError,
  InvalidCredentialsError,
  InvalidRequestError,
  InvalidWebhookError,
  isPaymentsError,
  PaymentNotFoundError,
  UnsupportedOperationError,
} from '../src';
import errorCredentials from './fixtures/dlocal-go/error-credentials.json';
import errorDuplicateReference from './fixtures/dlocal-go/error-duplicate-reference.json';
import errorInternal from './fixtures/dlocal-go/error-internal.json';
import errorNotFound from './fixtures/dlocal-go/error-payment-not-found.json';
import errorRateLimit from './fixtures/dlocal-go/error-rate-limit.json';
import exchangeRates from './fixtures/dlocal-go/exchange-rates.json';
import paymentCreated from './fixtures/dlocal-go/payment-created.json';
import paymentPaid from './fixtures/dlocal-go/payment-paid.json';

// Made-up keys: they do not belong to any account.
const API_KEY = 'test-api-key';
const SECRET_KEY = 'test-secret-key';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Fake `fetch`: answers what it is told and records every call. Never touches the network. */
function fakeFetch(status: number, body: unknown) {
  const calls: Call[] = [];
  const impl = (async (input: unknown, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: init?.headers as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return new Response(text, { status });
  }) as typeof fetch;
  return { impl, calls };
}

function gatewayWith(status: number, body: unknown, environment: 'sandbox' | 'production' = 'sandbox') {
  const fake = fakeFetch(status, body);
  const gateway = createDLocalGoGateway({
    apiKey: API_KEY,
    secretKey: SECRET_KEY,
    environment,
    fetch: fake.impl,
  });
  return { gateway, calls: fake.calls };
}

const linkRequest = {
  amount: { value: 500, currency: 'BRL' },
  externalReference: '83778',
  description: 'Order 83778 - example.com',
  country: 'BR',
  successUrl: 'https://example.com/gracias',
  backUrl: 'https://example.com/carrito',
  webhookUrl: 'https://example.com/avisos',
};

function sign(body: string, apiKey = API_KEY, secretKey = SECRET_KEY) {
  const signature = createHmac('sha256', secretKey).update(apiKey + body).digest('hex');
  return `V2-HMAC-SHA256, Signature: ${signature}`;
}

describe('dLocal Go: creating the gateway', () => {
  it('requires both keys', () => {
    expect(() => createDLocalGoGateway({ apiKey: '', secretKey: 'x', environment: 'sandbox' })).toThrow(
      InvalidCredentialsError,
    );
    expect(() => createDLocalGoGateway({ apiKey: 'x', secretKey: '', environment: 'sandbox' })).toThrow(
      InvalidCredentialsError,
    );
  });

  it('requires a known environment', () => {
    expect(() =>
      createDLocalGoGateway({ apiKey: 'x', secretKey: 'y', environment: 'staging' as never }),
    ).toThrow(InvalidRequestError);
  });

  it('does not expose the keys when the instance is inspected or serialized', () => {
    const { gateway } = gatewayWith(200, paymentCreated);
    const dump = inspect(gateway, { depth: 10, showHidden: true }) + JSON.stringify(gateway);
    expect(dump).not.toContain(API_KEY);
    expect(dump).not.toContain(SECRET_KEY);
  });

  it('uses the sandbox or the production host depending on the environment', async () => {
    const sandbox = gatewayWith(200, paymentCreated, 'sandbox');
    await sandbox.gateway.createPaymentLink(linkRequest);
    expect(sandbox.calls[0]?.url).toBe('https://api-sbx.dlocalgo.com/v1/payments');

    const production = gatewayWith(200, paymentCreated, 'production');
    await production.gateway.createPaymentLink(linkRequest);
    expect(production.calls[0]?.url).toBe('https://api.dlocalgo.com/v1/payments');
  });

  it('keeps the credentials of each instance separate', async () => {
    const a = fakeFetch(200, paymentCreated);
    const b = fakeFetch(200, paymentCreated);
    const gatewayA = createDLocalGoGateway({ apiKey: 'kA', secretKey: 'sA', environment: 'sandbox', fetch: a.impl });
    const gatewayB = createDLocalGoGateway({ apiKey: 'kB', secretKey: 'sB', environment: 'sandbox', fetch: b.impl });
    await gatewayA.createPaymentLink(linkRequest);
    await gatewayB.createPaymentLink(linkRequest);
    expect(a.calls[0]?.headers.Authorization).toBe('Bearer kA:sA');
    expect(b.calls[0]?.headers.Authorization).toBe('Bearer kB:sB');
  });
});

describe('dLocal Go: createPaymentLink', () => {
  it('sends the documented request and translates the response', async () => {
    const { gateway, calls } = gatewayWith(200, paymentCreated);
    const link = await gateway.createPaymentLink({
      ...linkRequest,
      payer: {
        name: 'Ana Pereira',
        email: 'ana@example.com',
        phone: '+5511999990000',
        document: { type: 'CPF', number: '00000000191' },
        reference: 'cliente-7',
      },
      expiration: { value: 5, unit: 'days' },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers).toMatchObject({
      Authorization: `Bearer ${API_KEY}:${SECRET_KEY}`,
      'Content-Type': 'application/json',
    });
    expect(calls[0]?.body).toEqual({
      amount: 500,
      currency: 'BRL',
      country: 'BR',
      order_id: '83778',
      description: 'Order 83778 - example.com',
      payer: {
        name: 'Ana Pereira',
        email: 'ana@example.com',
        phone: '+5511999990000',
        document_type: 'CPF',
        document: '00000000191',
        user_reference: 'cliente-7',
      },
      success_url: 'https://example.com/gracias',
      back_url: 'https://example.com/carrito',
      notification_url: 'https://example.com/avisos',
      expiration_type: 'DAYS',
      expiration_value: 5,
    });

    expect(link).toEqual({
      linkId: 'DP-54354',
      paymentId: 'DP-54354',
      url: 'https://checkout-sbx.dlocalgo.com/validate/aBcD1234',
      status: 'pending',
      amount: { value: 500, currency: 'BRL' },
      externalReference: '83778',
      createdAt: new Date('2024-11-25T14:03:12.000Z'),
      // Five days after the creation date reported by dLocal Go.
      expiresAt: new Date('2024-11-30T14:03:12.000Z'),
    });
  });

  it('returns no expiry date when no expiration was requested', async () => {
    const { gateway } = gatewayWith(200, paymentCreated);
    const link = await gateway.createPaymentLink(linkRequest);
    expect(link.expiresAt).toBeUndefined();
  });

  it('computes the expiry from the creation date read as UTC', async () => {
    const { gateway } = gatewayWith(200, { ...paymentCreated, created_date: '2026-12-24T15:44:52' });
    const link = await gateway.createPaymentLink({ ...linkRequest, expiration: { value: 2, unit: 'hours' } });
    expect(link.createdAt?.toISOString()).toBe('2026-12-24T15:44:52.000Z');
    expect(link.expiresAt?.toISOString()).toBe('2026-12-24T17:44:52.000Z');
  });

  it('does not send optional fields that were not given', async () => {
    const { gateway, calls } = gatewayWith(200, paymentCreated);
    await gateway.createPaymentLink({ amount: { value: 500, currency: 'BRL' }, externalReference: '83778' });
    expect(calls[0]?.body).toEqual({ amount: 500, currency: 'BRL', order_id: '83778' });
  });

  it.each([
    ['a zero amount', { ...linkRequest, amount: { value: 0, currency: 'BRL' } }, 'amount.value'],
    ['a non-numeric amount', { ...linkRequest, amount: { value: Number.NaN, currency: 'BRL' } }, 'amount.value'],
    ['a lowercase currency', { ...linkRequest, amount: { value: 10, currency: 'brl' } }, 'amount.currency'],
    ['an empty reference', { ...linkRequest, externalReference: ' ' }, 'externalReference'],
    ['a too long reference', { ...linkRequest, externalReference: 'x'.repeat(129) }, 'externalReference'],
    ['an invalid country', { ...linkRequest, country: 'Brasil' }, 'country'],
    ['an invalid expiration', { ...linkRequest, expiration: { value: 0, unit: 'days' as const } }, 'expiration.value'],
  ])('rejects %s without calling the API', async (_case, badRequest, field) => {
    const { gateway, calls } = gatewayWith(200, paymentCreated);
    const error = await gateway.createPaymentLink(badRequest).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidRequestError);
    expect((error as InvalidRequestError).field).toBe(field);
    expect(calls).toHaveLength(0);
  });

  it('explains a duplicated reference in Spanish and points at the field', async () => {
    const { gateway } = gatewayWith(400, errorDuplicateReference);
    const error = await gateway.createPaymentLink(linkRequest).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidRequestError);
    expect(error).toMatchObject({ code: 'invalid_request', gateway: 'dlocal-go', field: 'externalReference' });
    expect((error as Error).message).toMatch(/La referencia externa ya fue usada/);
    expect((error as Error).message).toContain('Order id is duplicated.'); // the original is kept
  });

  it.each([
    [5016, 'Amount too low.', 'amount.value', /menor al mínimo/],
    [5007, 'Amount exceeded.', 'amount.value', /supera el máximo/],
    [5003, 'Country not supported.', 'country', /no opera en ese país/],
  ])('explains the rejection %i in Spanish', async (code, theirs, field, ours) => {
    const { gateway } = gatewayWith(400, { code, message: theirs });
    const error = await gateway.createPaymentLink(linkRequest).catch((e: unknown) => e);
    expect(error).toMatchObject({ field });
    expect((error as Error).message).toMatch(ours);
  });

  it('passes an unknown rejection through, with the field dLocal Go names', async () => {
    const { gateway } = gatewayWith(400, { code: 5001, message: 'Invalid parameter.', param: 'document' });
    const error = await gateway.createPaymentLink(linkRequest).catch((e: unknown) => e);
    expect((error as Error).message).toBe('dLocal Go rechazó la solicitud: Invalid parameter.');
    expect(error).toMatchObject({ field: 'document' });
  });

  it('fails with GatewayError when the response has no payment URL', async () => {
    const { redirect_url: _omitted, ...withoutUrl } = paymentCreated;
    const { gateway } = gatewayWith(200, withoutUrl);
    await expect(gateway.createPaymentLink(linkRequest)).rejects.toBeInstanceOf(GatewayError);
  });

  it('fails with GatewayError when the status is unknown', async () => {
    const { gateway } = gatewayWith(200, { ...paymentCreated, status: 'SOMETHING_NEW' });
    await expect(gateway.createPaymentLink(linkRequest)).rejects.toBeInstanceOf(GatewayError);
  });
});

describe('dLocal Go: getPayment', () => {
  it('fetches by id and translates the payment', async () => {
    const { gateway, calls } = gatewayWith(200, paymentPaid);
    const payment = await gateway.getPayment('DP-54354');

    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe('https://api-sbx.dlocalgo.com/v1/payments/DP-54354');
    expect(calls[0]?.body).toBeUndefined();
    expect(payment).toEqual({
      id: 'DP-54354',
      gateway: 'dlocal-go',
      kind: 'payment',
      status: 'paid',
      amount: { value: 500, currency: 'BRL' },
      credited: { value: 480.25, currency: 'BRL' },
      fee: { value: 19.75, currency: 'BRL' },
      externalReference: '83778',
      payer: {
        name: 'Ana Pereira',
        email: 'ana@example.com',
        document: { type: 'CPF', number: '00000000191' },
      },
      createdAt: new Date('2024-11-25T14:03:12.000Z'),
      paidAt: new Date('2024-11-25T14:05:40.000Z'),
    });
  });

  it.each([
    ['PENDING', 'pending'],
    ['PAID', 'paid'],
    ['REJECTED', 'rejected'],
    ['CANCELLED', 'cancelled'],
    ['EXPIRED', 'expired'],
  ])('translates status %s to %s', async (fromDLocal, own) => {
    const { gateway } = gatewayWith(200, { ...paymentPaid, status: fromDLocal });
    expect((await gateway.getPayment('DP-54354')).status).toBe(own);
  });

  it('reports what was credited in the balance currency, which can differ from the charged one', async () => {
    // Real sandbox answer: UYU 100 charged, credited as USD 2.42 with no fee.
    const real = { ...paymentPaid, amount: 100, currency: 'UYU', balance_amount: 2.42, balance_fee: 0, balance_currency: 'USD' };
    const { gateway } = gatewayWith(200, real);
    const payment = await gateway.getPayment('DP-54354');
    expect(payment.amount).toEqual({ value: 100, currency: 'UYU' });
    expect(payment.credited).toEqual({ value: 2.42, currency: 'USD' });
    expect(payment.fee).toEqual({ value: 0, currency: 'USD' });
  });

  it('reports nothing credited while the payment is not paid', async () => {
    // Real sandbox answer for a pending payment: only the balance currency is there.
    const pending = { ...paymentCreated, balance_currency: 'USD' };
    const { gateway } = gatewayWith(200, pending);
    const payment = await gateway.getPayment('DP-54354');
    expect(payment.status).toBe('pending');
    expect(payment.credited).toBeUndefined();
    expect(payment.fee).toBeUndefined();
  });

  it('reads dates without a time zone as UTC, as dLocal Go really sends them', async () => {
    // Real answers look like "2026-12-24T15:49:24": no zone, and the time is UTC.
    const real = { ...paymentPaid, created_date: '2026-12-24T15:48:26', approved_date: '2026-12-24T15:49:24' };
    const { gateway } = gatewayWith(200, real);
    const payment = await gateway.getPayment('DP-54354');
    expect(payment.createdAt?.toISOString()).toBe('2026-12-24T15:48:26.000Z');
    expect(payment.paidAt?.toISOString()).toBe('2026-12-24T15:49:24.000Z');
  });

  it('escapes the id in the URL', async () => {
    const { gateway, calls } = gatewayWith(200, paymentPaid);
    await gateway.getPayment('DP/1?x=1');
    expect(calls[0]?.url).toBe('https://api-sbx.dlocalgo.com/v1/payments/DP%2F1%3Fx%3D1');
  });

  it('translates a 404 to PaymentNotFoundError', async () => {
    const { gateway } = gatewayWith(404, errorNotFound);
    const error = await gateway.getPayment('DP-0').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentNotFoundError);
    expect(error).toMatchObject({ code: 'payment_not_found', paymentId: 'DP-0' });
  });

  it('rejects an empty id without calling the API', async () => {
    const { gateway, calls } = gatewayWith(200, paymentPaid);
    await expect(gateway.getPayment('')).rejects.toBeInstanceOf(InvalidRequestError);
    expect(calls).toHaveLength(0);
  });
});

describe('dLocal Go: findPaymentByReference', () => {
  it('reports it is not available, without calling the API', async () => {
    const { gateway, calls } = gatewayWith(200, paymentPaid);
    const error = await gateway.findPaymentByReference('83778').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnsupportedOperationError);
    expect(error).toMatchObject({
      code: 'unsupported_operation',
      gateway: 'dlocal-go',
      operation: 'findPaymentByReference',
    });
    expect(calls).toHaveLength(0);
  });
});

describe('dLocal Go: gateway errors', () => {
  it('translates invalid credentials', async () => {
    const { gateway } = gatewayWith(403, errorCredentials);
    const error = await gateway.getPayment('DP-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidCredentialsError);
    expect(isPaymentsError(error)).toBe(true);
  });

  it('never includes the keys in the error', async () => {
    const { gateway } = gatewayWith(403, errorCredentials);
    const error = await gateway.createPaymentLink(linkRequest).catch((e: unknown) => e);
    const dump = inspect(error, { depth: 10, showHidden: true });
    expect(dump).not.toContain(API_KEY);
    expect(dump).not.toContain(SECRET_KEY);
  });

  it.each([
    [429, errorRateLimit],
    [500, errorInternal],
  ])('marks HTTP %i as retryable', async (status, body) => {
    const { gateway } = gatewayWith(status, body);
    const error = await gateway.createPaymentLink(linkRequest).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect(error).toMatchObject({ retryable: true, httpStatus: status });
  });

  it('tolerates an error body that is not JSON', async () => {
    const { gateway } = gatewayWith(502, '<html>Bad Gateway</html>');
    const error = await gateway.createPaymentLink(linkRequest).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect(error).toMatchObject({ httpStatus: 502, retryable: true });
  });

  it('fails with GatewayError when a 200 has no JSON', async () => {
    const { gateway } = gatewayWith(200, 'ok');
    const error = await gateway.getPayment('DP-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect(error).toMatchObject({ retryable: false });
  });

  it('translates a network failure to a retryable GatewayError', async () => {
    const gateway = createDLocalGoGateway({
      apiKey: API_KEY,
      secretKey: SECRET_KEY,
      environment: 'sandbox',
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    });
    const error = await gateway.getPayment('DP-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect(error).toMatchObject({ retryable: true });
    expect((error as Error).cause).toBeInstanceOf(TypeError);
  });

  it('aborts the request when the timeout is reached', async () => {
    const gateway = createDLocalGoGateway({
      apiKey: API_KEY,
      secretKey: SECRET_KEY,
      environment: 'sandbox',
      timeoutMs: 20,
      fetch: ((_input: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })) as typeof fetch,
    });
    const error = await gateway.getPayment('DP-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect((error as Error).message).toMatch(/a tiempo/);
  });
});

describe('dLocal Go: verifyWebhook', () => {
  const body = '{"payment_id":"DP-54354"}';
  const { gateway } = gatewayWith(200, paymentPaid);

  it('accepts a correctly signed webhook and does not call the API', async () => {
    const own = gatewayWith(200, paymentPaid);
    const event = await own.gateway.verifyWebhook({
      body,
      headers: { authorization: sign(body) },
    });
    expect(event).toEqual({ gateway: 'dlocal-go', type: 'payment', paymentId: 'DP-54354' });
    expect(own.calls).toHaveLength(0);
  });

  it('accepts the body as bytes and the headers as Headers or with uppercase names', async () => {
    const bytes = new TextEncoder().encode(body);
    await expect(
      gateway.verifyWebhook({ body: bytes, headers: new Headers({ Authorization: sign(body) }) }),
    ).resolves.toMatchObject({ paymentId: 'DP-54354' });
    await expect(
      gateway.verifyWebhook({ body: Buffer.from(body), headers: { Authorization: [sign(body)] } }),
    ).resolves.toMatchObject({ paymentId: 'DP-54354' });
  });

  it('accepts an uppercase signature', async () => {
    const header = sign(body).replace(/[0-9a-f]{64}$/, (hex) => hex.toUpperCase());
    await expect(gateway.verifyWebhook({ body, headers: { authorization: header } })).resolves.toMatchObject({
      paymentId: 'DP-54354',
    });
  });

  it.each([
    ['without a signature header', body, {}],
    ['with another signature scheme', body, { authorization: 'Bearer abc' }],
    ['with a signature of the wrong length', body, { authorization: 'V2-HMAC-SHA256, Signature: abc123' }],
    ['signed with another secret', body, { authorization: sign(body, API_KEY, 'other-secret') }],
    ['signed with another api key', body, { authorization: sign(body, 'other-key') }],
    ['with an altered body', '{"payment_id":"DP-99999"}', { authorization: sign(body) }],
    ['with a reformatted body', '{ "payment_id": "DP-54354" }', { authorization: sign(body) }],
  ])('rejects a webhook %s', async (_case, receivedBody, headers) => {
    const error = await gateway.verifyWebhook({ body: receivedBody, headers }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidWebhookError);
    expect(error).toMatchObject({ code: 'invalid_webhook', gateway: 'dlocal-go' });
  });

  it('rejects an already parsed body', async () => {
    await expect(
      gateway.verifyWebhook({
        body: { payment_id: 'DP-54354' } as never,
        headers: { authorization: sign(body) },
      }),
    ).rejects.toBeInstanceOf(InvalidWebhookError);
  });

  it.each([
    ['that is not JSON', 'hola'],
    ['without payment_id', '{"otra_cosa":1}'],
    ['with an empty payment_id', '{"payment_id":""}'],
    ['that is null', 'null'],
  ])('rejects a correctly signed webhook with a body %s', async (_case, oddBody) => {
    await expect(
      gateway.verifyWebhook({ body: oddBody, headers: { authorization: sign(oddBody) } }),
    ).rejects.toBeInstanceOf(InvalidWebhookError);
  });
});

describe('dLocal Go: getExchangeRate', () => {
  it('fetches the rates and computes the rate from dollars', async () => {
    const { gateway, calls } = gatewayWith(200, exchangeRates);
    const exchangeRate = await gateway.getExchangeRate({ from: 'USD', to: 'UYU' });
    expect(calls[0]?.url).toBe('https://api-sbx.dlocalgo.com/v1/currency-exchanges');
    expect(calls[0]?.method).toBe('GET');
    expect(exchangeRate).toMatchObject({ from: 'USD', to: 'UYU', rate: 40 });
    expect(exchangeRate.fetchedAt).toBeInstanceOf(Date);
  });

  it('computes the rate to dollars and between two non-dollar currencies', async () => {
    const { gateway } = gatewayWith(200, exchangeRates);
    expect((await gateway.getExchangeRate({ from: 'UYU', to: 'USD' })).rate).toBeCloseTo(1 / 40, 10);
    expect((await gateway.getExchangeRate({ from: 'UYU', to: 'BRL' })).rate).toBeCloseTo(6.65227 / 40, 10);
    expect((await gateway.getExchangeRate({ from: 'UYU', to: 'UYU' })).rate).toBe(1);
  });

  it('accepts values that arrive as text', async () => {
    const { gateway } = gatewayWith(200, exchangeRates);
    expect((await gateway.getExchangeRate({ from: 'USD', to: 'ARS' })).rate).toBe(1000.5);
  });

  it('rejects a currency dLocal Go does not quote', async () => {
    const { gateway } = gatewayWith(200, exchangeRates);
    const error = await gateway.getExchangeRate({ from: 'USD', to: 'JPY' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidRequestError);
    expect(error).toMatchObject({ field: 'to' });
  });

  it('rejects a malformed currency code without calling the API', async () => {
    const { gateway, calls } = gatewayWith(200, exchangeRates);
    await expect(gateway.getExchangeRate({ from: 'dolar', to: 'UYU' })).rejects.toBeInstanceOf(
      InvalidRequestError,
    );
    expect(calls).toHaveLength(0);
  });

  it('fails with GatewayError when the response is not a list', async () => {
    const { gateway } = gatewayWith(200, { rates: [] });
    await expect(gateway.getExchangeRate({ from: 'USD', to: 'UYU' })).rejects.toBeInstanceOf(GatewayError);
  });
});
