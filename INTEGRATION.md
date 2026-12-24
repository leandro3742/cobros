# Integrating `latam-payments`

This guide is written for developers and for AI coding assistants. Following it
top to bottom gives a complete, correct payments integration. The whole
integration is three pieces: a config object, a call that creates a payment
link, and a webhook route.

Rule of thumb: **do not write gateway-specific code.** No calls to Mercado Pago
or dLocal Go APIs, no signature checks, no status mapping. The library does all
of it. If you find yourself writing any of that, stop and use the library call.

## 1. Install

```bash
npm install latam-payments
```

Node 18+. Works with `import` and `require`. Types are included.

## 2. Create the gateway from a config object

```ts
import { createGateway, type GatewayConfig } from 'latam-payments';

const config: GatewayConfig = {
  gateway: 'mercado-pago',
  accessToken: '...', // from your secret store or database
  webhookSecret: '...',
};
const gateway = createGateway(config);
```

Config per gateway:

| `gateway` | Required | Notes |
| --- | --- | --- |
| `'mercado-pago'` | `accessToken`, `webhookSecret` | No test server: use a test account's Access Token to test. |
| `'dlocal-go'` | `apiKey`, `secretKey`, `environment` | `environment` is `'sandbox'` or `'production'`. |
| `'mock'` | nothing | In-memory, for automated tests and local development. |

The library never reads environment variables. The app reads its own secrets
and passes them in. For an app with several customers, store one `GatewayConfig`
per customer and call `createGateway` with it when needed; creating a gateway is
cheap and does no network calls.

## 3. Create a payment link

```ts
const link = await gateway.createPaymentLink({
  amount: { value: 1500, currency: 'UYU' }, // major units, not cents
  externalReference: order.id,              // YOUR id for this charge
  description: `Order ${order.id}`,
  successUrl: `https://app.example/orders/${order.id}/thanks`,
  backUrl: `https://app.example/orders/${order.id}`,
  webhookUrl: 'https://app.example/webhooks/payments',
});
// Redirect the payer to link.url
```

- `externalReference` is how a payment is matched to your record on every
  gateway. Make it unique per charge. Letters, digits, `-` and `_`, up to 64 chars.
- All URLs must be `https`.
- If you pass `expiration`, store `link.expiresAt`. No webhook is sent for a link
  that expires unused: once that date passes without a payment, the charge lapsed.
- Do not rely on `link.paymentId`: it only exists on some gateways. Match by
  `externalReference` instead.

## 4. Add the webhook route

```ts
import { createWebhookHandler } from 'latam-payments';

const webhooks = createWebhookHandler({
  gateway,
  onPaid: async (payment) => {
    await markOrderAsPaid(payment.externalReference, payment.id);
  },
  onError: (error) => console.error(error),
});
```

Mount it with the adapter for your framework:

```ts
// Express: register BEFORE app.use(express.json())
app.post('/webhooks/payments', webhooks.node);

// Next.js App Router: app/webhooks/payments/route.ts
export const POST = webhooks.fetch;

// Hono
app.post('/webhooks/payments', (c) => webhooks.fetch(c.req.raw));

// Fastify, Koa, or anything else: pass the raw parts yourself
const { status } = await webhooks.handle({ body: rawBody, headers, url });
```

The handler verifies the signature, fetches the payment from the gateway, calls
your callback and answers the gateway: 200 when processed, 400 for a webhook
that is not authentic, 500 when something failed and the gateway should retry.

For one gateway per customer, pass a function instead of a gateway:

```ts
createWebhookHandler({
  gateway: async (webhook) => createGateway(await loadConfigFor(customerIdFrom(webhook.url))),
  onPaid,
});
```

## Rules that prevent the usual mistakes

1. **`onPaid` must be safe to run twice for the same payment.** Gateways resend
   webhooks. Check whether the order is already paid before acting, or make the
   update idempotent (`UPDATE ... WHERE status = 'pending'`).
2. **The webhook body must reach the handler unparsed.** A JSON body parser
   that runs first breaks signature verification. In Express, register the
   webhook route before `express.json()`.
3. **Never mark an order as paid from the success URL.** The payer can reach it
   before the payment is confirmed, or by typing it. Only `onPaid` (or a
   `getPayment` / `findPaymentByReference` result with `status === 'paid'`)
   confirms a payment.
4. **Let errors from `onPaid` propagate.** If your database is down, throwing
   makes the handler answer 500 and the gateway deliver the webhook again later.
   Do not catch and swallow them.
5. **Never put credentials in code, logs or error messages.** The library never
   includes them in its errors. Never let untrusted input set the `baseUrl` or
   `fetch` options: they decide where requests, credentials included, are sent.
6. **The webhook URL must be public and `https`.** For local development use a
   tunnel, or skip webhooks and poll (below).

## Without a webhook (local development, or as a fallback)

```ts
const payment = await gateway.findPaymentByReference(order.id);
if (payment?.status === 'paid') await markOrderAsPaid(order.id, payment.id);
```

`null` means nobody has paid yet. Supported by `mercado-pago` and `mock`; on
`dlocal-go` use `gateway.getPayment(link.paymentId)`.

## Subscriptions (recurring charges)

Supported by `mercado-pago`, `dlocal-go` and `mock`, with the same code. A fixed
amount is charged every interval.

```ts
const subscription = await gateway.createSubscription({
  amount: { value: 990, currency: 'UYU' },
  interval: { value: 1, unit: 'months' },      // 'days' or 'months'
  externalReference: `sub-${customer.id}`,     // YOUR id for this subscription
  description: 'Monthly plan',                 // up to 60 chars
  payerEmail: customer.email,                  // must be the payer's Mercado Pago account email
  backUrl: 'https://app.example/account',      // https
  country: 'UY',                               // needed by dlocal-go (unless currency is USD)
  webhookUrl: 'https://app.example/webhooks/payments', // needed by dlocal-go to send webhooks
  trial: { value: 7, unit: 'days' },           // optional; mercado-pago only (dlocal-go rejects it)
});
// Store subscription.id, then redirect the payer to subscription.url to authorise it.
```

Other operations: `getSubscription(id)`, `listSubscriptionPayments(id)`,
`pauseSubscription(id)`, `resumeSubscription(id)`, `cancelSubscription(id)` (final).

Statuses: `'pending' | 'active' | 'paused' | 'cancelled'`. Only `'active'` means the
payer authorised it and charges are running.

Every charge of a subscription is a regular payment whose `externalReference`
equals the subscription's. That is how a charge is matched to a customer.

**Decide access with `checkSubscription`.** It asks the gateway, so the answer is
immediate and does not depend on any webhook:

```ts
import { checkSubscription } from 'latam-payments';

const check = await checkSubscription(gateway, subscriptionId);
// check.active  -> the payer authorised it and it is running
// check.paid    -> active AND its most recent charge was collected
// check.lastPaid, check.lastPayment, check.payments, check.subscription
if (check.paid) await grantAccess(customer.id);
else await revokeAccess(customer.id);
```

Call it in three places:

- **Sign-up**: in the route the payer returns to (`backUrl`) after authorising.
  Grant access there if `check.paid`. If it is not paid yet, show "confirming"
  and let the next two catch up. Do not wait for a webhook to sign someone up.
- **A daily job**, for every subscription the app knows about: catches
  renewals, failed charges and cancellations.
- **Inside webhook callbacks**, when the full picture is needed.

During a free trial `check.active` is true and `check.paid` is false: decide
with `check.active` if the trial should grant access.

Add webhooks on top with the same handler: `onPaid` runs for each charge, and
`onSubscription` when the subscription is authorised, paused or cancelled. Keep
the polling job as a fallback; a webhook can be late (minutes) or missed.

On Mercado Pago, subscription webhooks have no per-subscription URL. They are
sent to the Webhooks URL configured in the panel of the application whose
credentials created the subscription, with the events "Planes y suscripciones"
and "Pagos" enabled. **When testing**, that application is not the one in the
real account: test credentials belong to an application inside the test seller
account, and the URL must be set there, in its "Modo productivo" tab, while
logged in as the test seller. If no webhook arrives, check this first.

Rules:

1. Store `subscription.id` when creating it; searching by reference is not reliable.
2. **The card validation is not a charge.** When the payer authorises, Mercado Pago
   charges a small amount (e.g. UYU 15) to check the card and refunds it seconds
   later. It arrives as an approved payment carrying the subscription's
   `externalReference`. The library flags it as `payment.kind === 'card_validation'`
   and does not run `onPaid` / `onPayment` for it, nor return it from
   `listSubscriptionPayments`, `checkSubscription` or `findPaymentByReference`.
   If the app calls `getPayment` itself, it must check `kind` before treating a
   `paid` status as money collected.
3. On Mercado Pago, if the first charge is rejected the subscription becomes
   `'cancelled'`. Create a new one; a cancelled subscription cannot be resumed.
4. A `'pending'` subscription can be cancelled but not paused.
5. Never grant access because the payer came back to `backUrl`. Call `checkSubscription`.
6. Always pass `country` and `webhookUrl`: `dlocal-go` needs both, and
   `mercado-pago` ignores them (its webhooks go to the URL set in its panel).
7. `dlocal-go` cannot pause or resume (`UnsupportedOperationError`) and sends
   no webhook for status changes: `onSubscription` never runs there. Its charge
   webhooks do run `onPaid`. Rely on `checkSubscription` for the status.
8. `dlocal-go` has no free trial: it charges the full amount on subscribing, so
   the library rejects `trial` there (`InvalidRequestError`, `field: 'trial'`).
9. On `dlocal-go` a rejected card leaves things `'pending'`, not `'rejected'`:
   the payer can retry on the same link. Only `'paid'` means money collected.
10. With a free trial, nothing is charged at authorisation (only the card
   validation). `checkSubscription` answers `active: true, paid: false` until the
   first real charge.

In tests: `createMockGateway()` plus `setSubscriptionStatus(id, 'active')`,
`chargeSubscription(id)` and `buildSubscriptionWebhook(id)`. Authorising a
subscription in the mock also records a `card_validation` payment (find it in
`gateway.payments()`), so a test can deliver its webhook and assert the app did
not grant anything.

## Payment kinds

Every `Payment` has a `kind`:

| `kind` | What it is | `onPaid` runs? |
| --- | --- | --- |
| `'payment'` | A regular payment, e.g. through a payment link | yes, when paid |
| `'subscription_charge'` | A charge of a subscription; `subscriptionId` says which | yes, when paid |
| `'card_validation'` | The card check made when a subscription is authorised. Not a payment for anything | never |

## What was charged and what was credited

A paid `Payment` carries both sides:

```ts
payment.amount;   // { value: 100, currency: 'UYU' }    what the payer was charged
payment.credited; // { value: 93.91, currency: 'UYU' }  what the gateway credited to the account
payment.fee;      // { value: 6.09, currency: 'UYU' }   the gateway's fee
```

- `credited` and `fee` exist only while `status === 'paid'`. A pending, rejected
  or refunded payment has neither; always handle them as optional.
- **`credited.currency` can differ from `amount.currency`.** `dlocal-go` settles
  in the account's currency (e.g. UYU 100 charged, USD 2.42 credited). Never add
  up `credited` across payments without grouping by currency, and store the
  currency next to the value.
- For income reports, save both in `onPaid`:
  `saveIncome(payment.externalReference, payment.amount, payment.credited)`.
- On `mercado-pago`, payments returned by `listSubscriptionPayments` /
  `checkSubscription` lack `credited`; call `getPayment(payment.id)` for it.

## Payment statuses

`'pending' | 'paid' | 'rejected' | 'expired' | 'cancelled' | 'refunded' | 'disputed'`

Only `'paid'` means the money was collected. `'refunded'` and `'disputed'` can
arrive later for a payment that was `'paid'`; use `onPayment` (called for every
status) if the app needs to react to them.

## Errors

Every operation rejects with a subclass of `PaymentsError`, which has `code` and
`gateway`. Messages are in Spanish.

| Class | `code` | Meaning | What to do |
| --- | --- | --- | --- |
| `InvalidCredentialsError` | `invalid_credentials` | Credentials rejected or missing | Fix the config; do not retry. |
| `InvalidRequestError` | `invalid_request` | Bad input; `field` names it | Fix the input; do not retry. |
| `PaymentNotFoundError` | `payment_not_found` | No such payment | Check the id. |
| `SubscriptionNotFoundError` | `subscription_not_found` | No such subscription | Check the id. |
| `InvalidWebhookError` | `invalid_webhook` | Webhook is not authentic | Answer 400 (the handler does). |
| `UnsupportedOperationError` | `unsupported_operation` | Gateway lacks the operation | Use the alternative. |
| `GatewayError` | `gateway_error` | Gateway failure | Retry later if `retryable`. |

## What each gateway supports

| | `mercado-pago` | `dlocal-go` | `mock` |
| --- | --- | --- | --- |
| `createPaymentLink` | yes | yes | yes |
| `getPayment` | yes | yes | yes |
| `findPaymentByReference` | yes | no | yes |
| `verifyWebhook` / `createWebhookHandler` | yes | yes | yes |
| `getExchangeRate` | no | yes | yes |
| Subscriptions | yes | yes, no pause/resume | yes |
| `link.paymentId` at creation | no | yes | yes |

## Setting up the Mercado Pago account

The code above is not enough on its own: the Mercado Pago account must be
configured too (production credentials, the Webhooks URL and which events to
enable). The step-by-step guide, in Spanish, is `MERCADO-PAGO.md` in this
package. Point the person who owns the Mercado Pago account to it. In short:

- Use the **production** Access Token of the application.
- In the application's Webhooks screen, **"Modo productivo"** tab, set the app's
  public `https` webhook URL and enable the events **"Pagos"** (shown as "Pagos
  (legacy)") and, for subscriptions, **"Planes y suscripciones"**.
- Copy the webhook secret from that screen into `webhookSecret`.
- If no webhook arrives, the URL or events are almost always set in the wrong
  application or in the wrong tab.

## Testing the app without a real gateway

```ts
import { createMockGateway, createWebhookHandler } from 'latam-payments';

const gateway = createMockGateway();
const webhooks = createWebhookHandler({ gateway, onPaid });

const link = await gateway.createPaymentLink({
  amount: { value: 1500, currency: 'UYU' },
  externalReference: 'order-1',
});
gateway.setPaymentStatus(link.paymentId, 'paid');                   // the payer paid
const result = await webhooks.handle(gateway.buildWebhook(link.paymentId)); // deliver the webhook
// result.status === 200 and onPaid ran
```

Write the app against the `Gateway` type and inject `createMockGateway()` in
tests. Other controls: `setExchangeRate`, `failNextCall(error)`, `payments()`.

## Checklist

- [ ] Credentials come from the app's secret store, not from code.
- [ ] `externalReference` is the app's own unique id for the charge.
- [ ] Webhook route mounted with `webhooks.node` or `webhooks.fetch`, before any JSON body parser.
- [ ] `onPaid` is idempotent and lets its errors propagate.
- [ ] Nothing is marked as paid from the success URL.
- [ ] The Mercado Pago account is set up following `MERCADO-PAGO.md` (production token, Webhooks URL and events in the "Modo productivo" tab, webhook secret).
- [ ] App tests use `createMockGateway()`.
