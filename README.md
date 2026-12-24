# latam-payments

Librería de cobros para Node: le pasás las credenciales de la pasarela y cobrás con el
mismo código, sea cual sea el proveedor.

- **Mercado Pago** (Checkout Pro y suscripciones) y **dLocal Go**.
- **Endpoint de avisos listo**: valida la firma, consulta el pago y responde a la pasarela.
- **Pasarela simulada** en memoria, para testear tu app sin pasarela real.
- Tipos y errores propios: tu app no depende del formato de ningún proveedor.
- No lee variables de entorno: las credenciales se pasan al crear cada pasarela, así
  podés tener credenciales distintas por cliente.

Requiere Node 18 o superior. Funciona con `import` y con `require`, y trae sus tipos de TypeScript.

> **¿Integrás con un asistente de IA?** Pedile que siga `node_modules/latam-payments/INTEGRATION.md`.
> Es la receta completa, con las reglas que evitan los errores típicos.

> **Antes de usarla en producción** mirá [VERIFICATION.md](./VERIFICATION.md), qué se
> comprobó contra las pasarelas reales y qué no, y [SECURITY.md](./SECURITY.md).

## Instalación

```bash
npm install latam-payments
```

## Uso completo

```ts
import { createGateway, createWebhookHandler } from 'latam-payments';

// 1. La pasarela, con las credenciales de tu gestor de secretos o tu base
const gateway = createGateway({
  gateway: 'mercado-pago',
  accessToken: credentials.accessToken,
  webhookSecret: credentials.webhookSecret,
});

// 2. Crear el link y mandar al pagador a link.url
const link = await gateway.createPaymentLink({
  amount: { value: 1500, currency: 'UYU' },
  externalReference: 'orden-1042',
  webhookUrl: 'https://miapp.com/webhooks/payments',
});

// 3. El endpoint de avisos: lo único propio de tu app es qué hacer cuando se paga
const webhooks = createWebhookHandler({
  gateway,
  onPaid: async (payment) => markOrderAsPaid(payment.externalReference),
});

app.post('/webhooks/payments', webhooks.node); // Express, antes de express.json()
// export const POST = webhooks.fetch;         // Next.js
```

Cambiar de pasarela es cambiar el objeto de configuración; los pasos 2 y 3 quedan igual.

## Configuración por pasarela

```ts
createGateway({ gateway: 'mercado-pago', accessToken, webhookSecret });
createGateway({ gateway: 'dlocal-go', apiKey, secretKey, environment: 'sandbox' }); // o 'production'
createGateway({ gateway: 'mock' });
```

Como la configuración es un objeto plano (`GatewayConfig`), se puede guardar por cliente y
pasarla tal cual.

| | Mercado Pago | dLocal Go |
| --- | --- | --- |
| Credenciales | `accessToken` y, para avisos, `webhookSecret` | `apiKey` y `secretKey` |
| Pruebas | Mismo servidor: se usa el Access Token de una cuenta de prueba | `environment: 'sandbox'`, con claves propias de ese ambiente |
| `createPaymentLink` | Sí. El pago nace cuando el pagador paga | Sí. Devuelve también `paymentId` |
| `getPayment` | Sí | Sí |
| `findPaymentByReference` | Sí | No |
| Avisos | Sí | Sí |
| `getExchangeRate` | No | Sí |
| Suscripciones | Sí | Sí, sin pausa |

Las operaciones que una pasarela no ofrece rechazan con `UnsupportedOperationError`.

## La interfaz

Todas las pasarelas cumplen `Gateway`:

| Operación | Qué hace |
| --- | --- |
| `createPaymentLink(request)` | Crea el cobro y devuelve la URL a la que hay que mandar al pagador. |
| `getPayment(paymentId)` | Devuelve el estado actual de un pago. |
| `findPaymentByReference(reference)` | Busca el pago por tu referencia. `null` si todavía nadie pagó. |
| `verifyWebhook({ body, headers, url })` | Valida la firma del aviso y devuelve a qué pago se refiere. |
| `getExchangeRate({ from, to })` | Tipo de cambio: una unidad de `from` equivale a `rate` unidades de `to`. |

### Tipos principales

- **`Money`**: `{ value, currency }`. `value` va en unidades mayores (pesos, no centavos) y
  `currency` es el código ISO 4217 en mayúsculas.
- **`PaymentStatus`**: `'pending' | 'paid' | 'rejected' | 'expired' | 'cancelled' | 'refunded' | 'disputed'`.
  Solo `'paid'` significa que el dinero se cobró.
- **`credited`** y **`fee`**, en cada pago cobrado: lo que te acreditó la pasarela y su
  comisión. Ver [Cuánto cobraste y cuánto te quedó](#cuánto-cobraste-y-cuánto-te-quedó).
- **`kind`**, en cada pago: `'payment'` (un pago común, como el de un link),
  `'subscription_charge'` (el cobro de una suscripción; `subscriptionId` dice cuál) o
  `'card_validation'` (la validación de tarjeta de una suscripción: no es un cobro).
- **`externalReference`**: el identificador del cobro en tu app (número de orden, id de
  factura). Es la forma de relacionar un pago con tu registro, igual en todas las
  pasarelas. Usá solo letras, números, guiones y guiones bajos, hasta 64 caracteres.
- **`expiresAt`**: si pediste `expiration`, `createPaymentLink` devuelve la fecha en que el
  link deja de aceptar pagos. Guardala: un link que vence sin que nadie pague no genera aviso.
- **`Payer`**: `{ name?, email?, phone?, document?: { type, number }, reference? }`.

## Cuánto cobraste y cuánto te quedó

Cada pago cobrado dice las dos cosas:

```ts
const payment = await gateway.getPayment(paymentId);

payment.amount;   // { value: 100, currency: 'UYU' }    lo que pagó el cliente
payment.credited; // { value: 93.91, currency: 'UYU' }  lo que te acreditó la pasarela
payment.fee;      // { value: 6.09, currency: 'UYU' }   la comisión de la pasarela
```

| | `amount` | `credited` | `fee` |
| --- | --- | --- | --- |
| Mercado Pago | Lo que pagó el cliente | Lo que recibís, descontada la comisión, en la misma moneda | La comisión de Mercado Pago |
| dLocal Go | Lo que pagó el cliente | Lo acreditado en tu saldo, **en la moneda de tu cuenta** | La comisión, en la moneda de tu cuenta |

A tener en cuenta:

- **`credited` puede venir en otra moneda que `amount`.** dLocal Go convierte: un cobro de
  UYU 100 puede acreditarse como USD 2,42 si tu cuenta está en dólares. No sumes
  `credited` de pagos distintos sin mirar la moneda.
- **Solo está mientras el pago está `paid`.** En un pago pendiente, rechazado o devuelto,
  `credited` y `fee` no vienen: no hay plata tuya ahí.
- Llega igual en `onPaid`, así que podés guardarlo al confirmar el pago:

  ```ts
  onPaid: async (payment) => saveIncome(payment.externalReference, payment.amount, payment.credited),
  ```
- En Mercado Pago, `listSubscriptionPayments` y `checkSubscription` no traen `credited`:
  Mercado Pago no lo informa en ese listado. Para tenerlo, consultá el pago con
  `getPayment(payment.id)`, o tomalo de `onPaid`.
- La pasarela simulada acredita el monto completo, sin comisión.

## Avisos (webhooks)

`createWebhookHandler` arma el endpoint completo: valida la firma, consulta el pago en la
pasarela, llama a tu función y responde 200, 400 (aviso no auténtico) o 500 (para que la
pasarela reintente).

```ts
const webhooks = createWebhookHandler({
  gateway,
  onPaid: async (payment) => markOrderAsPaid(payment.externalReference),
  onPayment: async (payment) => saveStatus(payment.externalReference, payment.status), // opcional: todos los estados
  onError: (error) => console.error(error), // opcional
});
```

| Framework | Cómo se monta |
| --- | --- |
| Express, `node:http` | `app.post('/webhooks/payments', webhooks.node)` |
| Next.js, Bun, Deno, Workers | `export const POST = webhooks.fetch` |
| Hono | `app.post('/webhooks/payments', (c) => webhooks.fetch(c.req.raw))` |
| Otro | `const { status } = await webhooks.handle({ body, headers, url })` |

Con una pasarela por cliente, `gateway` puede ser una función que la elige según el pedido:

```ts
createWebhookHandler({
  gateway: async (webhook) => createGateway(await loadConfigFor(customerIdFrom(webhook.url))),
  onPaid,
});
```

A tener en cuenta:

- **El mismo aviso puede llegar más de una vez.** `onPaid` tiene que poder ejecutarse dos
  veces sin cobrar ni entregar dos veces.
- **El cuerpo tiene que llegar sin parsear.** En Express, registrá la ruta de avisos antes
  de `express.json()`.
- **No confíes en la URL de éxito para dar un pago por cobrado.** El pagador puede llegar
  ahí antes de que el pago esté confirmado.
- **Si `onPaid` falla, dejá que falle.** El manejador responde 500 y la pasarela reintenta.

### Sin endpoint de avisos

Para pruebas locales, o como respaldo, con Mercado Pago se puede preguntar por la referencia:

```ts
const payment = await gateway.findPaymentByReference('orden-1042');
if (payment?.status === 'paid') {
  // ...
}
```

## Suscripciones

Cobro recurrente de un monto fijo. Disponible en Mercado Pago, en dLocal Go y en la
pasarela simulada, con el mismo código.

```ts
const subscription = await gateway.createSubscription({
  amount: { value: 990, currency: 'UYU' },
  interval: { value: 1, unit: 'months' },
  externalReference: 'sub-1042',
  description: 'Plan mensual',
  payerEmail: customer.email,
  backUrl: 'https://miapp.com/cuenta',
  country: 'UY',                                    // lo necesita dLocal Go
  webhookUrl: 'https://miapp.com/webhooks/payments', // lo necesita dLocal Go para avisar
  trial: { value: 7, unit: 'days' }, // opcional: período gratis antes del primer cobro
});
// guardá subscription.id y mandá al pagador a subscription.url para que la autorice
```

| Operación | Qué hace |
| --- | --- |
| `createSubscription(request)` | La crea en estado `pending` y devuelve la `url` donde el pagador la autoriza. |
| `getSubscription(id)` | Estado actual: `pending`, `active`, `paused` o `cancelled`. |
| `listSubscriptionPayments(id)` | Los cobros que tuvo, como pagos (`paid`, `rejected`...). |
| `pauseSubscription(id)` / `resumeSubscription(id)` | Suspende y retoma los cobros. |
| `cancelSubscription(id)` | La termina. Es definitivo. |

Cada cobro de una suscripción es un pago común que lleva la **misma `externalReference`
que la suscripción**. Con eso sabés a qué cliente corresponde.

### ¿Está al día este cliente?

`checkSubscription` lo responde en una llamada, consultando a la pasarela:

```ts
import { checkSubscription } from 'latam-payments';

const check = await checkSubscription(gateway, subscriptionId);
if (check.paid) await grantAccess(customer.id);
```

| Campo | Qué dice |
| --- | --- |
| `active` | El pagador autorizó la suscripción y está en curso. |
| `paid` | Está activa y su último cobro se cobró. Durante un período de prueba gratis es `false`. |
| `lastPaid` | El último cobro realizado. |
| `lastPayment` | El último intento de cobro, haya salido bien o no. |
| `payments` | Todos los cobros, del más viejo al más nuevo. |
| `subscription` | La suscripción con su estado. |

Usala en tres momentos:

- **Alta**: cuando el pagador vuelve a tu `backUrl` después de autorizar. La respuesta es
  inmediata, no hay que esperar ningún aviso. No des de alta solo porque volvió: cualquiera
  puede escribir esa URL.
- **Tarea diaria**: para detectar renovaciones, cobros fallidos y cancelaciones.
- **Dentro de un aviso**: para decidir con el estado completo.

### Avisos

Con `createWebhookHandler`:

```ts
createWebhookHandler({
  gateway,
  onPaid: async (payment) => extendAccess(payment.externalReference),       // cada cobro
  onSubscription: async (subscription) => saveStatus(subscription.externalReference, subscription.status),
});
```

`onPaid` recibe tanto pagos de links como cobros de suscripciones; `payment.kind` y
`payment.subscriptionId` dicen cuál es. La validación de tarjeta nunca llega a `onPaid`.

Conviene usar las dos cosas: los avisos para enterarte enseguida y la consulta diaria
como respaldo, porque un aviso puede demorar o perderse.

A tener en cuenta con dLocal Go:

- **No se puede pausar ni reanudar**, solo cancelar. `pauseSubscription` y
  `resumeSubscription` rechazan con `UnsupportedOperationError`.
- **Hay que pasar `country`** (salvo que cobres en USD) **y `webhookUrl`**: dLocal Go solo
  avisa si la suscripción lleva su URL.
- **No admite período de prueba gratis.** dLocal Go acepta el dato pero cobra el monto
  completo al suscribirse, así que la librería rechaza `trial`. Tampoco admite `startAt`
  ni `endAt`.
- Si la tarjeta es rechazada al suscribirse, la suscripción queda `pending` y el pagador
  puede reintentar en el mismo link.
- Los avisos llegan por cada cobro, a `onPaid`. No hay aviso de cambios de estado, así
  que `onSubscription` no se ejecuta: usá `checkSubscription`.
- Por dentro, dLocal Go trabaja con planes: la librería crea un plan por suscripción, y
  el `id` de la suscripción es el de ese plan.

A tener en cuenta con Mercado Pago:

- **Al autorizar, Mercado Pago valida la tarjeta con un cobro chico que devuelve
  enseguida** (por ejemplo UYU 15). Llega como un pago aprobado, con la referencia de la
  suscripción, y a los segundos pasa a devuelto. **No es el cobro de la suscripción.** La
  librería lo reconoce (`payment.kind === 'card_validation'`) y no llama a `onPaid` ni a
  `onPayment` por él; tampoco aparece en `listSubscriptionPayments`, `checkSubscription`
  ni `findPaymentByReference`. Si consultás un pago con `getPayment`, mirá `kind` antes
  de darlo por cobrado.
- **`payerEmail` tiene que ser el email de la cuenta de Mercado Pago del pagador.** Si
  no coincide, rechaza la creación.
- **Si el primer cobro es rechazado, la suscripción queda `cancelled`.** Hay que crear otra.
- **Los avisos van solo a la URL configurada en el panel** (evento "Planes y
  suscripciones", y "Pagos" para los cobros). No hay URL de aviso por suscripción.
- **Al probar, esa URL se configura en otra aplicación.** Las credenciales de prueba
  pertenecen a una aplicación de la cuenta Vendedor de prueba: hay que iniciar sesión
  con esa cuenta y cargar la URL en la pestaña "Modo productivo" de su aplicación. Está
  explicado en [VERIFICATION.md](./VERIFICATION.md).
- Una suscripción `pending` no se puede pausar; solo cancelar.

## Errores

Todas las operaciones rechazan con una subclase de `PaymentsError`. Cada error trae `code`
y `gateway`, su mensaje está en español y nunca incluye las credenciales.

| Clase | `code` | Cuándo |
| --- | --- | --- |
| `InvalidCredentialsError` | `invalid_credentials` | La pasarela rechazó las credenciales, o falta alguna. |
| `PaymentNotFoundError` | `payment_not_found` | No existe un pago con ese id. Trae `paymentId`. |
| `SubscriptionNotFoundError` | `subscription_not_found` | No existe una suscripción con ese id. Trae `subscriptionId`. |
| `InvalidWebhookError` | `invalid_webhook` | El aviso no tiene firma válida o no se puede leer. |
| `InvalidRequestError` | `invalid_request` | Datos no aceptables: monto, moneda, referencia. Trae `field` si se conoce. |
| `UnsupportedOperationError` | `unsupported_operation` | La pasarela no ofrece esa operación. |
| `GatewayError` | `gateway_error` | Falla de la pasarela: caída, timeout, límite de pedidos. Trae `retryable` y `httpStatus`. |

La librería no reintenta sola.

## Mercado Pago

**Paso a paso para conectarlo en producción: [MERCADO-PAGO.md](./MERCADO-PAGO.md).** Qué
crear, qué eventos activar y dónde, y qué revisar si no llegan los avisos.

- **Credenciales**: el Access Token de la aplicación (Tus integraciones > Credenciales) y
  la clave secreta de webhooks (Tus integraciones > Webhooks > Configurar notificaciones).
- **Pruebas**: no hay servidor de pruebas aparte. Se crea el link con el Access Token de
  una cuenta de prueba vendedora y se paga con una cuenta de prueba compradora.
- **El pago nace cuando el pagador paga.** `createPaymentLink` devuelve `linkId` pero no
  `paymentId`; el id del pago llega en el aviso, o se busca con `findPaymentByReference`.
- **Avisos**: de los que manda Mercado Pago, solo los de pagos llaman a tus funciones; el
  resto (órdenes, reclamos) se aceptan y se ignoran.
- **URLs**: `successUrl`, `backUrl` y `webhookUrl` tienen que ser `https`.

Para probar contra una cuenta de prueba sin escribir código:

```bash
npm run build
MP_ACCESS_TOKEN=... node examples/try-mercado-pago.mjs 100 UYU
```

## dLocal Go

- Verificada contra su ambiente de pruebas: links, consulta, avisos firmados y cotizaciones.
- Las cuentas de pruebas y de producción son independientes y tienen claves distintas.
- **Un pago con tarjeta rechazada no queda `rejected`: sigue `pending`**, porque el
  pagador puede reintentar con otra tarjeta hasta que venza el link.
- Los avisos solo llegan si pasaste `webhookUrl` al crear el link. dLocal Go reintenta cada
  10 minutos, hasta 30 días, los avisos que no reciben un 200.
- `getExchangeRate` usa las cotizaciones contra el dólar que publica dLocal Go; entre dos
  monedas que no son dólar, la tasa se calcula pasando por el dólar.

## Testear tu app sin pasarela real

`createMockGateway` cumple la misma interfaz, guarda todo en memoria y agrega controles
para simular lo que haría el pagador:

```ts
import { createMockGateway, createWebhookHandler } from 'latam-payments';

const gateway = createMockGateway({ exchangeRates: { UYU: 40 } });
const webhooks = createWebhookHandler({ gateway, onPaid });

const link = await gateway.createPaymentLink({
  amount: { value: 1500, currency: 'UYU' },
  externalReference: 'orden-1',
});

gateway.setPaymentStatus(link.paymentId, 'paid'); // el pagador pagó
await webhooks.handle(gateway.buildWebhook(link.paymentId)); // llega el aviso: corre onPaid
```

| Control | Para qué |
| --- | --- |
| `setPaymentStatus(paymentId, status)` | Pasar un pago a cualquier estado. |
| `buildWebhook(paymentId)` | Obtener un aviso con firma válida para esa instancia. |
| `setExchangeRate(currency, unitsPerDollar)` | Cargar o cambiar una cotización. |
| `setSubscriptionStatus(id, status)` | Pasar una suscripción a cualquier estado (por ejemplo `active`: el pagador autorizó). |
| `chargeSubscription(id, status?)` | Registrar un cobro de la suscripción, como hace la pasarela cada período. |
| `buildSubscriptionWebhook(id)` | Obtener el aviso firmado de un cambio en la suscripción. |
| `failNextCall(error)` | Hacer que la próxima operación falle, para probar tu manejo de errores. |
| `payments()` | Ver todos los pagos creados. |

## Agregar otra pasarela

Una pasarela es una función que recibe sus credenciales y devuelve un objeto que cumple
`Gateway`. Tiene que traducir los estados del proveedor a `PaymentStatus` y sus errores a
las clases de `PaymentsError`, y sumarse a `createGateway` en `src/helpers.ts`.
`src/mercado-pago.ts` sirve de referencia.

## Desarrollo

```bash
npm install
npm test          # tests, sin llamadas a ninguna API real
npm run typecheck
npm run build     # genera dist/ (ESM, CommonJS y tipos)
```

## Seguridad y licencia

La librería no contiene credenciales ni dependencias, y no fue auditada por terceros.
Qué hace con las credenciales y qué tiene que cuidar tu app está en
[SECURITY.md](./SECURITY.md).

Licencia [MIT](./LICENSE).

## Versionado

Sigue [versionado semántico](https://semver.org/lang/es/). Mientras esté en `0.x`, un
cambio de versión menor puede romper compatibilidad. Los cambios se anotan en
[CHANGELOG.md](./CHANGELOG.md).
