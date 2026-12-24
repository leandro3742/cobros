import {
  InvalidRequestError,
  InvalidWebhookError,
  PaymentNotFoundError,
  SubscriptionNotFoundError,
} from './errors';
import type { Gateway } from './gateway';
import {
  bodyToBytes,
  expirationDate,
  hmacSha256Hex,
  readHeader,
  signaturesMatch,
  validateExchangeRateRequest,
  validateLinkRequest,
  validatePaymentId,
  validateSubscriptionId,
  validateSubscriptionRequest,
} from './internal';
import type {
  CreatePaymentLinkRequest,
  CreateSubscriptionRequest,
  Currency,
  ExchangeRate,
  ExchangeRateRequest,
  IncomingWebhook,
  Payment,
  PaymentLink,
  PaymentStatus,
  Subscription,
  SubscriptionStatus,
  WebhookEvent,
} from './types';
import { PAYMENT_STATUSES, SUBSCRIPTION_STATUSES } from './types';

const NAME = 'mock';
const SIGNATURE_HEADER = 'x-mock-signature';

export interface MockGatewayOptions {
  /**
   * How many units of each currency equal one US dollar, e.g.
   * `{ UYU: 40, ARS: 1000 }`. `USD` is always 1.
   */
  exchangeRates?: Record<Currency, number>;
  /** Key used to sign mock webhooks. */
  webhookSecret?: string;
  /** Base of the payment URLs it returns. Nothing listens there. */
  baseUrl?: string;
}

/** In-memory gateway for tests. Implements `Gateway` and adds controls. */
export interface MockGateway extends Gateway {
  /** Same as in `Gateway`, but here the payment exists as soon as the link is created. */
  createPaymentLink(request: CreatePaymentLinkRequest): Promise<PaymentLink & { paymentId: string }>;
  /** Changes a payment's status, as if the payer had paid, left, etc. */
  setPaymentStatus(paymentId: string, status: PaymentStatus): Payment;
  /** Builds the signed webhook the gateway would send for that payment. */
  buildWebhook(paymentId: string): { body: string; headers: Record<string, string> };
  /** Builds the signed webhook the gateway would send when that subscription changes. */
  buildSubscriptionWebhook(subscriptionId: string): { body: string; headers: Record<string, string> };
  /**
   * Records a charge of a subscription, as the gateway does every interval, and
   * returns the payment. It carries the subscription's `externalReference`.
   */
  chargeSubscription(subscriptionId: string, status?: PaymentStatus): Payment;
  /** Sets or changes a currency's rate against the US dollar. */
  setExchangeRate(currency: Currency, unitsPerDollar: number): void;
  /** Makes the next operation reject with that error, once. */
  failNextCall(error: Error): void;
  /** A copy of every payment created, in order. */
  payments(): Payment[];
  /**
   * Changes a subscription's status, as if the payer had authorised it, etc.
   *
   * Moving a `pending` subscription to `active` also records the card validation
   * a real gateway makes at that moment: a small payment of kind
   * `card_validation`, `paid`, with the subscription's reference. Find it with
   * `payments()` to test that your app does not treat it as a charge.
   */
  setSubscriptionStatus(subscriptionId: string, status: SubscriptionStatus): Subscription;
  /** A copy of every subscription created, in order. */
  subscriptions(): Subscription[];
}

export function createMockGateway(options: MockGatewayOptions = {}): MockGateway {
  const secret = options.webhookSecret ?? 'mock-secret';
  const baseUrl = (options.baseUrl ?? 'https://mock-payments.invalid').replace(/\/+$/, '');
  const perDollar = new Map<string, number>(Object.entries(options.exchangeRates ?? {}));
  perDollar.set('USD', 1);
  const store = new Map<string, Payment>();
  const subscriptionStore = new Map<string, Subscription>();
  const subscriptionPayments = new Map<string, string[]>();
  let sequence = 0;
  let pendingFailure: Error | undefined;

  function failIfRequested(): void {
    if (!pendingFailure) return;
    const error = pendingFailure;
    pendingFailure = undefined;
    throw error;
  }

  function copy(payment: Payment): Payment {
    return structuredClone(payment);
  }

  function find(paymentId: string): Payment {
    validatePaymentId(NAME, paymentId);
    const payment = store.get(paymentId);
    if (!payment) throw new PaymentNotFoundError(NAME, paymentId);
    return payment;
  }

  function findSubscription(subscriptionId: string): Subscription {
    validateSubscriptionId(NAME, subscriptionId);
    const subscription = subscriptionStore.get(subscriptionId);
    if (!subscription) throw new SubscriptionNotFoundError(NAME, subscriptionId);
    return subscription;
  }

  /** Applies a status change with the same rules a real gateway enforces. */
  function moveSubscription(subscriptionId: string, to: SubscriptionStatus, from: SubscriptionStatus[]): Subscription {
    failIfRequested();
    const subscription = findSubscription(subscriptionId);
    if (!from.includes(subscription.status)) {
      throw new InvalidRequestError(
        NAME,
        `Una suscripción en estado ${subscription.status} no puede pasar a ${to}`,
        { field: 'status' },
      );
    }
    subscription.status = to;
    if (to !== 'pending') delete subscription.url;
    return structuredClone(subscription);
  }

  return {
    name: NAME,

    async createPaymentLink(request: CreatePaymentLinkRequest) {
      failIfRequested();
      validateLinkRequest(NAME, request);
      for (const existing of store.values()) {
        if (existing.externalReference === request.externalReference) {
          throw new InvalidRequestError(NAME, 'La referencia externa ya fue usada', {
            field: 'externalReference',
          });
        }
      }
      sequence += 1;
      const payment: Payment = {
        id: `MOCK-${sequence}`,
        gateway: NAME,
        kind: 'payment',
        status: 'pending',
        amount: { ...request.amount },
        externalReference: request.externalReference,
        createdAt: new Date(),
      };
      if (request.payer) payment.payer = structuredClone(request.payer);
      store.set(payment.id, payment);
      return {
        linkId: payment.id,
        paymentId: payment.id,
        url: `${baseUrl}/pay/${payment.id}`,
        status: payment.status,
        amount: { ...payment.amount },
        externalReference: payment.externalReference,
        createdAt: payment.createdAt,
        ...(request.expiration ? { expiresAt: expirationDate(request.expiration, payment.createdAt ?? Date.now()) } : {}),
      };
    },

    async getPayment(paymentId: string): Promise<Payment> {
      failIfRequested();
      return copy(find(paymentId));
    },

    async findPaymentByReference(externalReference: string): Promise<Payment | null> {
      failIfRequested();
      for (const payment of store.values()) {
        // A card validation is not a payment for anything: it never answers this question.
        if (payment.externalReference === externalReference && payment.kind !== 'card_validation') {
          return copy(payment);
        }
      }
      return null;
    },

    async createSubscription(request: CreateSubscriptionRequest): Promise<Subscription> {
      failIfRequested();
      validateSubscriptionRequest(NAME, request);
      for (const existing of subscriptionStore.values()) {
        if (existing.externalReference === request.externalReference) {
          throw new InvalidRequestError(NAME, 'La referencia externa ya fue usada', {
            field: 'externalReference',
          });
        }
      }
      sequence += 1;
      const id = `MOCK-SUB-${sequence}`;
      const subscription: Subscription = {
        id,
        gateway: NAME,
        status: 'pending',
        amount: { ...request.amount },
        interval: { ...request.interval },
        externalReference: request.externalReference,
        description: request.description,
        url: `${baseUrl}/subscribe/${id}`,
        createdAt: new Date(),
      };
      subscriptionStore.set(id, subscription);
      return structuredClone(subscription);
    },

    async getSubscription(subscriptionId: string): Promise<Subscription> {
      failIfRequested();
      return structuredClone(findSubscription(subscriptionId));
    },

    cancelSubscription: async (subscriptionId: string) =>
      moveSubscription(subscriptionId, 'cancelled', ['pending', 'active', 'paused']),
    pauseSubscription: async (subscriptionId: string) => moveSubscription(subscriptionId, 'paused', ['active']),
    resumeSubscription: async (subscriptionId: string) => moveSubscription(subscriptionId, 'active', ['paused']),

    async listSubscriptionPayments(subscriptionId: string): Promise<Payment[]> {
      failIfRequested();
      findSubscription(subscriptionId);
      return (subscriptionPayments.get(subscriptionId) ?? []).map((paymentId) => copy(find(paymentId)));
    },

    async verifyWebhook(webhook: IncomingWebhook): Promise<WebhookEvent> {
      failIfRequested();
      const body = bodyToBytes(webhook?.body);
      if (!body) {
        throw new InvalidWebhookError(
          NAME,
          'El cuerpo del aviso debe ser el original sin parsear (string o bytes)',
        );
      }
      const signature = readHeader(webhook.headers, SIGNATURE_HEADER);
      if (
        !signature ||
        !/^[0-9a-f]{64}$/.test(signature) ||
        !signaturesMatch(hmacSha256Hex(secret, body), signature)
      ) {
        throw new InvalidWebhookError(NAME, 'La firma del aviso no coincide');
      }
      let content: { paymentId?: unknown; subscriptionId?: unknown } | null;
      try {
        content = JSON.parse(body.toString('utf8')) as typeof content;
      } catch (cause) {
        throw new InvalidWebhookError(NAME, 'El cuerpo del aviso no es JSON', { cause });
      }
      const { paymentId, subscriptionId } = content ?? {};
      if (typeof subscriptionId === 'string' && subscriptionId !== '') {
        return { gateway: NAME, type: 'subscription', subscriptionId };
      }
      if (typeof paymentId !== 'string' || paymentId === '') {
        throw new InvalidWebhookError(NAME, 'El aviso no indica a qué pago se refiere');
      }
      return { gateway: NAME, type: 'payment', paymentId };
    },

    async getExchangeRate(request: ExchangeRateRequest): Promise<ExchangeRate> {
      failIfRequested();
      validateExchangeRateRequest(NAME, request);
      const source = perDollar.get(request.from);
      const target = perDollar.get(request.to);
      if (source === undefined || target === undefined) {
        const missing = source === undefined ? request.from : request.to;
        throw new InvalidRequestError(NAME, `No hay cotización cargada para ${missing}`, {
          field: source === undefined ? 'from' : 'to',
        });
      }
      return { from: request.from, to: request.to, rate: target / source, fetchedAt: new Date() };
    },

    setPaymentStatus(paymentId: string, status: PaymentStatus): Payment {
      const payment = find(paymentId);
      if (!PAYMENT_STATUSES.includes(status)) {
        throw new InvalidRequestError(NAME, `Estado de pago desconocido: ${String(status)}`, {
          field: 'status',
        });
      }
      payment.status = status;
      if (status === 'paid') {
        payment.paidAt = new Date();
        // The mock credits the whole amount, with no fee, unless it is a card validation.
        if (payment.kind !== 'card_validation') {
          payment.credited = { ...payment.amount };
          payment.fee = { value: 0, currency: payment.amount.currency };
        }
      } else {
        delete payment.paidAt;
        delete payment.credited;
        delete payment.fee;
      }
      return copy(payment);
    },

    buildWebhook(paymentId: string) {
      find(paymentId);
      const body = JSON.stringify({ paymentId });
      return { body, headers: { [SIGNATURE_HEADER]: hmacSha256Hex(secret, body) } };
    },

    buildSubscriptionWebhook(subscriptionId: string) {
      findSubscription(subscriptionId);
      const body = JSON.stringify({ subscriptionId });
      return { body, headers: { [SIGNATURE_HEADER]: hmacSha256Hex(secret, body) } };
    },

    chargeSubscription(subscriptionId: string, status: PaymentStatus = 'paid'): Payment {
      const subscription = findSubscription(subscriptionId);
      sequence += 1;
      const payment: Payment = {
        id: `MOCK-${sequence}`,
        gateway: NAME,
        kind: 'subscription_charge',
        subscriptionId,
        status,
        amount: { ...subscription.amount },
        externalReference: subscription.externalReference,
        createdAt: new Date(),
      };
      if (status === 'paid') {
        payment.paidAt = new Date();
        payment.credited = { ...subscription.amount };
        payment.fee = { value: 0, currency: subscription.amount.currency };
      }
      store.set(payment.id, payment);
      subscriptionPayments.set(subscriptionId, [...(subscriptionPayments.get(subscriptionId) ?? []), payment.id]);
      return copy(payment);
    },

    setExchangeRate(currency: Currency, unitsPerDollar: number): void {
      if (!Number.isFinite(unitsPerDollar) || unitsPerDollar <= 0) {
        throw new InvalidRequestError(NAME, 'La cotización debe ser un número mayor que cero');
      }
      if (currency !== 'USD') perDollar.set(currency, unitsPerDollar);
    },

    failNextCall(error: Error): void {
      pendingFailure = error;
    },

    payments(): Payment[] {
      return [...store.values()].map(copy);
    },

    setSubscriptionStatus(subscriptionId: string, status: SubscriptionStatus): Subscription {
      const subscription = findSubscription(subscriptionId);
      if (!SUBSCRIPTION_STATUSES.includes(status)) {
        throw new InvalidRequestError(NAME, `Estado de suscripción desconocido: ${String(status)}`, {
          field: 'status',
        });
      }
      const authorised = subscription.status === 'pending' && status === 'active';
      subscription.status = status;
      if (status !== 'pending') delete subscription.url;
      if (authorised) {
        sequence += 1;
        const validation: Payment = {
          id: `MOCK-${sequence}`,
          gateway: NAME,
          kind: 'card_validation',
          status: 'paid',
          amount: { value: Math.min(15, subscription.amount.value), currency: subscription.amount.currency },
          externalReference: subscription.externalReference,
          createdAt: new Date(),
          paidAt: new Date(),
        };
        store.set(validation.id, validation);
      }
      return structuredClone(subscription);
    },

    subscriptions(): Subscription[] {
      return [...subscriptionStore.values()].map((subscription) => structuredClone(subscription));
    },
  };
}
