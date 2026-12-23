import type { IncomingMessage, ServerResponse } from 'node:http';
import { InvalidRequestError, isPaymentsError } from './errors';
import type { Gateway } from './gateway';
import type { IncomingWebhook, Payment, Subscription } from './types';

const MAX_BODY_BYTES = 1024 * 1024;

export interface WebhookHandlerOptions {
  /**
   * The gateway that receives the webhooks, or a function that picks it per
   * request (for example by customer, from the URL).
   */
  gateway: Gateway | ((webhook: IncomingWebhook) => Gateway | Promise<Gateway>);
  /**
   * Called when a webhook reports a payment that is paid: a payment link, or a
   * charge of a subscription (`payment.kind` tells which). It can run more than
   * once for the same payment, so it must be safe to repeat. If it throws, the
   * gateway is asked to retry later.
   *
   * It is not called for the card validation a gateway makes when a subscription
   * is authorised, even though that shows up as paid for a moment.
   */
  onPaid?: (payment: Payment) => void | Promise<void>;
  /** Called on every payment webhook, whatever the status. Same rules as `onPaid`. */
  onPayment?: (payment: Payment) => void | Promise<void>;
  /**
   * Called when a subscription changes: authorised (`active`), paused or
   * cancelled. Same rules as `onPaid`. Each charge of a subscription arrives
   * through `onPaid` / `onPayment`, carrying the subscription's `externalReference`.
   */
  onSubscription?: (subscription: Subscription) => void | Promise<void>;
  /** Called with every failure, for logging. Invalid webhooks arrive here too. */
  onError?: (error: unknown) => void;
}

export interface WebhookResult {
  /** HTTP status to answer the gateway with: 200, 400 (invalid) or 500 (retry). */
  status: number;
  /** The payment the webhook was about, if any. */
  payment: Payment | null;
  /** The subscription the webhook was about, if any. */
  subscription: Subscription | null;
}

/** Node request, optionally with what Express adds to it. */
export type NodeWebhookRequest = IncomingMessage & { body?: unknown; originalUrl?: string };

export interface WebhookHandler {
  /** Framework-free core: takes the raw request parts and returns the status to answer. */
  handle(webhook: IncomingWebhook): Promise<WebhookResult>;
  /** For anything built on the Fetch API: Next.js route handlers, Hono, Bun, Deno, Workers. */
  fetch(request: Request): Promise<Response>;
  /** For Express or plain `node:http`. In Express, mount it before `express.json()`. */
  node(req: NodeWebhookRequest, res: ServerResponse): Promise<void>;
}

async function readNodeBody(req: NodeWebhookRequest): Promise<string | Uint8Array> {
  if (typeof req.body === 'string' || req.body instanceof Uint8Array) return req.body;
  if (req.body !== undefined || req.readableEnded) {
    throw new InvalidRequestError(
      'latam-payments',
      'El cuerpo del aviso ya fue leído o parseado. Registrá la ruta de avisos antes de express.json(), o usá express.raw({ type: "*/*" }) en esa ruta',
      { field: 'body' },
    );
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new InvalidRequestError('latam-payments', 'El cuerpo del aviso supera el tamaño máximo', { field: 'body' });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Builds a ready-made webhook endpoint: it verifies the signature, fetches the
 * payment, calls your callback and answers the gateway with the right status.
 *
 * ```ts
 * const webhooks = createWebhookHandler({
 *   gateway,
 *   onPaid: async (payment) => markOrderAsPaid(payment.externalReference),
 * });
 * app.post('/webhooks/payments', webhooks.node); // Express, before express.json()
 * export const POST = webhooks.fetch;            // Next.js route handler
 * ```
 */
export function createWebhookHandler(options: WebhookHandlerOptions): WebhookHandler {
  if (!options?.gateway) {
    throw new InvalidRequestError('latam-payments', 'createWebhookHandler necesita la pasarela (gateway)', {
      field: 'gateway',
    });
  }
  if (![options.onPaid, options.onPayment, options.onSubscription].some((callback) => typeof callback === 'function')) {
    throw new InvalidRequestError('latam-payments', 'createWebhookHandler necesita onPaid, onPayment u onSubscription', {
      field: 'onPaid',
    });
  }

  function report(error: unknown): void {
    try {
      options.onError?.(error);
    } catch {
      // A failing logger must not change the answer to the gateway.
    }
  }

  function statusFor(error: unknown): number {
    return isPaymentsError(error) && error.code === 'invalid_webhook' ? 400 : 500;
  }

  async function handle(webhook: IncomingWebhook): Promise<WebhookResult> {
    try {
      const gateway = typeof options.gateway === 'function' ? await options.gateway(webhook) : options.gateway;
      const event = await gateway.verifyWebhook(webhook);
      if (event.type === 'payment') {
        const payment = await gateway.getPayment(event.paymentId);
        // The card validation of a subscription looks paid for a moment and is then
        // refunded. It is reported in the result, but no callback runs for it.
        if (payment.kind !== 'card_validation') {
          await options.onPayment?.(payment);
          if (payment.status === 'paid') await options.onPaid?.(payment);
        }
        return { status: 200, payment, subscription: null };
      }
      // The subscription is only fetched when someone is listening for it.
      if (event.type === 'subscription' && options.onSubscription) {
        const subscription = await gateway.getSubscription(event.subscriptionId);
        await options.onSubscription(subscription);
        return { status: 200, payment: null, subscription };
      }
      return { status: 200, payment: null, subscription: null };
    } catch (error) {
      report(error);
      return { status: statusFor(error), payment: null, subscription: null };
    }
  }

  return {
    handle,

    async fetch(request: Request): Promise<Response> {
      let body: Uint8Array;
      try {
        body = new Uint8Array(await request.arrayBuffer());
      } catch (error) {
        report(error);
        return new Response(null, { status: 500 });
      }
      const result = await handle({ body, headers: request.headers, url: request.url });
      return new Response(null, { status: result.status });
    },

    async node(req: NodeWebhookRequest, res: ServerResponse): Promise<void> {
      let status: number;
      try {
        const body = await readNodeBody(req);
        status = (await handle({ body, headers: req.headers, url: req.originalUrl ?? req.url })).status;
      } catch (error) {
        report(error);
        status = 500;
      }
      res.statusCode = status;
      res.end();
    },
  };
}
