import { describe, expect, it } from 'vitest';
import {
  createGateway,
  createMockGateway,
  GatewayError,
  handleWebhook,
  InvalidRequestError,
  InvalidWebhookError,
  PAYMENT_STATUSES,
  PaymentNotFoundError,
  UnsupportedOperationError,
  type Gateway,
} from '../src';

const linkRequest = {
  amount: { value: 1500.5, currency: 'UYU' },
  externalReference: 'orden-1',
  payer: { name: 'Ana Pereira', email: 'ana@example.com' },
};

describe('mock gateway', () => {
  it('implements the Gateway interface', () => {
    const asGateway: Gateway = createMockGateway();
    expect(asGateway.name).toBe('mock');
  });

  it('runs the whole flow: create link, receive webhook, confirm payment', async () => {
    const gateway = createMockGateway();

    const link = await gateway.createPaymentLink(linkRequest);
    expect(link).toMatchObject({
      status: 'pending',
      amount: { value: 1500.5, currency: 'UYU' },
      externalReference: 'orden-1',
    });
    expect(link.url).toContain(link.paymentId);

    gateway.setPaymentStatus(link.paymentId, 'paid');
    const event = await gateway.verifyWebhook(gateway.buildWebhook(link.paymentId));
    expect(event).toEqual({ gateway: 'mock', type: 'payment', paymentId: link.paymentId });

    const payment = await handleWebhook(gateway, gateway.buildWebhook(link.paymentId));
    expect(payment).toMatchObject({
      id: link.paymentId,
      gateway: 'mock',
      status: 'paid',
      externalReference: 'orden-1',
      payer: { name: 'Ana Pereira', email: 'ana@example.com' },
    });
    expect(payment?.paidAt).toBeInstanceOf(Date);
    expect(link.linkId).toBe(link.paymentId);
  });

  it.each(PAYMENT_STATUSES)('lets you set the status %s', async (status) => {
    const gateway = createMockGateway();
    const link = await gateway.createPaymentLink(linkRequest);
    gateway.setPaymentStatus(link.paymentId, status);
    const payment = await gateway.getPayment(link.paymentId);
    expect(payment.status).toBe(status);
    expect(payment.paidAt !== undefined).toBe(status === 'paid');
  });

  it('credits the whole amount with no fee while a payment is paid, and nothing otherwise', async () => {
    const gateway = createMockGateway();
    const link = await gateway.createPaymentLink(linkRequest);
    expect((await gateway.getPayment(link.paymentId)).credited).toBeUndefined();

    gateway.setPaymentStatus(link.paymentId, 'paid');
    expect(await gateway.getPayment(link.paymentId)).toMatchObject({
      credited: { value: 1500.5, currency: 'UYU' },
      fee: { value: 0, currency: 'UYU' },
    });

    gateway.setPaymentStatus(link.paymentId, 'refunded');
    const refunded = await gateway.getPayment(link.paymentId);
    expect(refunded.credited).toBeUndefined();
    expect(refunded.fee).toBeUndefined();
  });

  it('gives distinct ids and lists the payments created', async () => {
    const gateway = createMockGateway();
    const a = await gateway.createPaymentLink(linkRequest);
    const b = await gateway.createPaymentLink({ ...linkRequest, externalReference: 'orden-2' });
    expect(a.paymentId).not.toBe(b.paymentId);
    expect(gateway.payments().map((payment) => payment.externalReference)).toEqual(['orden-1', 'orden-2']);
  });

  it('returns the expiry date only when an expiration was requested', async () => {
    const gateway = createMockGateway();
    const plain = await gateway.createPaymentLink(linkRequest);
    expect(plain.expiresAt).toBeUndefined();

    const expiring = await gateway.createPaymentLink({
      ...linkRequest,
      externalReference: 'orden-2',
      expiration: { value: 2, unit: 'hours' },
    });
    expect(expiring.expiresAt!.getTime() - expiring.createdAt!.getTime()).toBe(2 * 60 * 60 * 1000);
  });

  it('does not let its internal state be modified from outside', async () => {
    const gateway = createMockGateway();
    const link = await gateway.createPaymentLink(linkRequest);
    const payment = await gateway.getPayment(link.paymentId);
    payment.status = 'paid';
    payment.amount.value = 1;
    expect(await gateway.getPayment(link.paymentId)).toMatchObject({
      status: 'pending',
      amount: { value: 1500.5 },
    });
  });

  it('validates the request like a real gateway', async () => {
    const gateway = createMockGateway();
    await expect(
      gateway.createPaymentLink({ ...linkRequest, amount: { value: -1, currency: 'UYU' } }),
    ).rejects.toBeInstanceOf(InvalidRequestError);
    await gateway.createPaymentLink(linkRequest);
    const duplicated = await gateway.createPaymentLink(linkRequest).catch((e: unknown) => e);
    expect(duplicated).toBeInstanceOf(InvalidRequestError);
    expect(duplicated).toMatchObject({ field: 'externalReference' });
  });

  it('fails with PaymentNotFoundError when the payment does not exist', async () => {
    const gateway = createMockGateway();
    await expect(gateway.getPayment('MOCK-999')).rejects.toBeInstanceOf(PaymentNotFoundError);
    expect(() => gateway.setPaymentStatus('MOCK-999', 'paid')).toThrow(PaymentNotFoundError);
    expect(() => gateway.buildWebhook('MOCK-999')).toThrow(PaymentNotFoundError);
  });

  it('rejects webhooks that are altered, unsigned or signed by another instance', async () => {
    const gateway = createMockGateway();
    const link = await gateway.createPaymentLink(linkRequest);
    const webhook = gateway.buildWebhook(link.paymentId);

    await expect(
      gateway.verifyWebhook({ ...webhook, body: webhook.body.replace('MOCK-1', 'MOCK-2') }),
    ).rejects.toBeInstanceOf(InvalidWebhookError);
    await expect(gateway.verifyWebhook({ body: webhook.body, headers: {} })).rejects.toBeInstanceOf(
      InvalidWebhookError,
    );

    const other = createMockGateway({ webhookSecret: 'other-secret' });
    await expect(other.verifyWebhook(webhook)).rejects.toBeInstanceOf(InvalidWebhookError);
  });

  it('quotes with the configured rates', async () => {
    const gateway = createMockGateway({ exchangeRates: { UYU: 40 } });
    expect((await gateway.getExchangeRate({ from: 'USD', to: 'UYU' })).rate).toBe(40);
    expect((await gateway.getExchangeRate({ from: 'UYU', to: 'USD' })).rate).toBe(1 / 40);

    gateway.setExchangeRate('ARS', 1000);
    expect((await gateway.getExchangeRate({ from: 'UYU', to: 'ARS' })).rate).toBe(25);

    await expect(gateway.getExchangeRate({ from: 'USD', to: 'JPY' })).rejects.toBeInstanceOf(
      InvalidRequestError,
    );
    expect(() => gateway.setExchangeRate('ARS', 0)).toThrow(InvalidRequestError);
  });

  it('lets you force a failure on the next call, once', async () => {
    const gateway = createMockGateway();
    gateway.failNextCall(new GatewayError('mock', 'Caída simulada', { retryable: true }));
    await expect(gateway.createPaymentLink(linkRequest)).rejects.toBeInstanceOf(GatewayError);
    await expect(gateway.createPaymentLink(linkRequest)).resolves.toMatchObject({ status: 'pending' });
  });

  it('keeps instances isolated', async () => {
    const a = createMockGateway();
    const b = createMockGateway();
    const link = await a.createPaymentLink(linkRequest);
    await expect(b.getPayment(link.paymentId)).rejects.toBeInstanceOf(PaymentNotFoundError);
  });

  it('finds a payment by external reference', async () => {
    const gateway = createMockGateway();
    expect(await gateway.findPaymentByReference('orden-1')).toBeNull();
    const link = await gateway.createPaymentLink(linkRequest);
    expect(await gateway.findPaymentByReference('orden-1')).toMatchObject({
      id: link.paymentId,
      status: 'pending',
    });
  });
});

describe('helpers', () => {
  it('createGateway picks the gateway by name', () => {
    expect(createGateway({ gateway: 'mock' }).name).toBe('mock');
    expect(
      createGateway({ gateway: 'dlocal-go', apiKey: 'a', secretKey: 'b', environment: 'sandbox' }).name,
    ).toBe('dlocal-go');
    expect(createGateway({ gateway: 'mercado-pago', accessToken: 'a' }).name).toBe('mercado-pago');
  });

  it('createGateway rejects an unknown name', () => {
    expect(() => createGateway({ gateway: 'other' } as never)).toThrow(InvalidRequestError);
  });

  it('handleWebhook rejects a webhook without a valid signature and fetches nothing', async () => {
    const gateway = createMockGateway();
    const link = await gateway.createPaymentLink(linkRequest);
    const webhook = gateway.buildWebhook(link.paymentId);
    await expect(handleWebhook(gateway, { body: webhook.body, headers: {} })).rejects.toBeInstanceOf(
      InvalidWebhookError,
    );
  });

  it('handleWebhook returns null when the webhook is not about a payment', async () => {
    const base = createMockGateway();
    const gateway: Gateway = {
      ...base,
      verifyWebhook: async () => ({ gateway: 'mock', type: 'other' }),
      getPayment: async () => {
        throw new UnsupportedOperationError('mock', 'getPayment', 'esta consulta en el test');
      },
    };
    expect(await handleWebhook(gateway, { body: '{}', headers: {} })).toBeNull();
  });
});
