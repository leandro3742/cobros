# Conectar Mercado Pago en producción

Paso a paso para dejar una app cobrando de verdad con Mercado Pago: qué crear, qué
activar y dónde. Sirve para pagos únicos (links de pago) y para suscripciones.

> **Alcance de esta guía.** La librería se verificó contra Mercado Pago con cuentas de
> prueba (ver [VERIFICATION.md](./VERIFICATION.md)). Los pasos de producción salen de esa
> experiencia y de la documentación de Mercado Pago; no se hizo un cobro con dinero real.
> El paso 7 es para confirmarlo en tu cuenta antes de abrirlo a clientes.

## Qué vas a necesitar

- Una cuenta de Mercado Pago del negocio que cobra, con sus datos completos.
- Una URL pública `https` en tu app para recibir avisos, por ejemplo
  `https://miapp.com/webhooks/payments`.
- Dónde guardar dos secretos (gestor de secretos o variables de entorno de tu app): el
  **Access Token** y la **clave secreta de webhooks**.

## 1. Crear la aplicación

1. Entrá a [mercadopago.com.uy/developers](https://www.mercadopago.com.uy/developers) con
   la cuenta del negocio.
2. **Tus integraciones** → **Crear aplicación**.
3. Poné un nombre y elegí el producto que más se parezca a lo que vas a cobrar
   (Checkout Pro para pagos únicos, Suscripciones para cobros recurrentes). Una misma
   aplicación sirve para las dos cosas.

## 2. Activar las credenciales de producción

1. Dentro de la aplicación: **Credenciales de producción**.
2. **Activar ambiente de producción**. Mercado Pago pide datos del negocio (rubro, sitio
   web). Hasta completarlos no entrega credenciales productivas.
3. Copiá el **Access Token** de producción y guardalo como secreto.

No uses acá las "Credenciales de prueba": pertenecen a otra aplicación, de una cuenta de
prueba, y no cobran dinero real.

## 3. Configurar los avisos (webhooks)

1. Dentro de la aplicación: **Webhooks** → **Configurar notificaciones**.
2. Elegí la pestaña **Modo productivo**.
3. **URL de producción**: la URL pública de tu app, por ejemplo
   `https://miapp.com/webhooks/payments`.
4. **Eventos**: activá los que correspondan.

   | Evento en el panel | Para qué | Activarlo si… |
   | --- | --- | --- |
   | **Pagos** (figura como "Pagos (legacy)") | Avisa cada pago: aprobado, rechazado, devuelto. También el pago de cada cobro de una suscripción | Siempre |
   | **Planes y suscripciones** | Avisa cuando una suscripción se autoriza, se pausa o se cancela | Usás suscripciones |

   El resto de los eventos no hace falta. "Order (Mercado Pago)" es de otra API que la
   librería no usa.
5. **Guardar.**
6. Copiá la **clave secreta** que muestra esa pantalla y guardala como secreto. Con ella
   la librería comprueba que cada aviso viene de Mercado Pago.

Los avisos se configuran por aplicación y por pestaña. Si quedan cargados en "Modo de
prueba", o en otra aplicación, en producción no llega ninguno.

## 4. Conectar la librería

```ts
import { createGateway, createWebhookHandler, checkSubscription } from 'latam-payments';

const gateway = createGateway({
  gateway: 'mercado-pago',
  accessToken: secrets.mercadoPagoAccessToken,     // paso 2
  webhookSecret: secrets.mercadoPagoWebhookSecret, // paso 3
});
```

## 5. Recibir los avisos

```ts
const webhooks = createWebhookHandler({
  gateway,
  // Un pago se cobró: un link de pago, o el cobro de una suscripción.
  onPaid: async (payment) => markAsPaid(payment.externalReference, payment.id),
  // Una suscripción cambió: se autorizó, se pausó o se canceló.
  onSubscription: async (subscription) => saveStatus(subscription.externalReference, subscription.status),
  onError: (error) => console.error(error),
});

app.post('/webhooks/payments', webhooks.node); // Express, antes de express.json()
// export const POST = webhooks.fetch;         // Next.js
```

La ruta tiene que ser la misma que cargaste en el paso 3. `onPaid` puede ejecutarse más
de una vez por el mismo pago: tiene que tolerarlo.

**Sobre la validación de tarjeta.** Cuando alguien autoriza una suscripción, Mercado Pago
le cobra un monto chico para validar la tarjeta y se lo devuelve a los segundos. Ese
movimiento llega como un pago aprobado con la referencia de la suscripción, pero no es
el cobro de la suscripción. La librería lo reconoce y **no llama a `onPaid`** por él. Si
la suscripción tiene días gratis, no se cobra nada más hasta que termine la prueba.

## 6. Cobrar

**Pago único:**

```ts
const link = await gateway.createPaymentLink({
  amount: { value: 1500, currency: 'UYU' },
  externalReference: order.id,
  description: `Orden ${order.id}`,
  successUrl: `https://miapp.com/ordenes/${order.id}/gracias`,
});
// mandar al pagador a link.url
```

No hace falta pasar `webhookUrl`: los avisos llegan por la configuración del paso 3.
Pasalo solo si necesitás que ese link avise a otra URL (por ejemplo, una por cliente).

**Suscripción:**

```ts
const subscription = await gateway.createSubscription({
  amount: { value: 990, currency: 'UYU' },
  interval: { value: 1, unit: 'months' },
  externalReference: `sub-${customer.id}`,
  description: 'Plan mensual',
  payerEmail: customer.email, // el email de su cuenta de Mercado Pago
  backUrl: 'https://miapp.com/cuenta',
});
// guardar subscription.id y mandar al pagador a subscription.url

// cuando vuelve a backUrl, y además una vez por día:
const check = await checkSubscription(gateway, subscription.id);
if (check.paid) await grantAccess(customer.id);
```

## 7. Verificar antes de abrirlo a clientes

Con las credenciales de producción ya conectadas:

1. Creá un link por un monto chico y pagalo vos con un medio de pago real, desde otra
   cuenta de Mercado Pago (no se puede pagar a uno mismo).
2. Comprobá que tu app recibió el aviso y marcó el pago.
3. Devolvé el pago desde la actividad de tu cuenta de Mercado Pago, y comprobá que tu
   app lo ve como `refunded`.
4. Si usás suscripciones: creá una, autorizala, comprobá que `checkSubscription`
   responde `paid`, y cancelala.

Si el paso 2 falla, mirá "Si algo no funciona", más abajo.

## Lista de control

- [ ] Aplicación creada en la cuenta del negocio.
- [ ] Ambiente de producción activado.
- [ ] Access Token de **producción** guardado como secreto.
- [ ] Webhooks, pestaña **Modo productivo**: URL `https` de tu app.
- [ ] Evento **Pagos** activado.
- [ ] Evento **Planes y suscripciones** activado, si usás suscripciones.
- [ ] Clave secreta de webhooks guardada como secreto.
- [ ] Ruta de avisos montada con `createWebhookHandler`, antes de cualquier parser de JSON.
- [ ] `onPaid` tolera ejecutarse dos veces.
- [ ] Tarea diaria con `checkSubscription`, si usás suscripciones.
- [ ] Pago real de prueba hecho y devuelto.

## Si algo no funciona

| Síntoma | Qué revisar |
| --- | --- |
| **No llega ningún aviso** | Que la URL y los eventos estén en la pestaña **Modo productivo** de **la misma aplicación** cuyo Access Token usás. Que la URL sea pública y `https`. Es la causa más común |
| **Llegan avisos de cambios de suscripción pero no de los cobros** | Falta activar el evento **Pagos** |
| **Los avisos llegan y tu app responde 400** | La clave secreta no es la de esa aplicación, o un parser de JSON modificó el cuerpo antes de llegar al manejador |
| **`InvalidCredentialsError`** | El Access Token está mal copiado, es de prueba, o es de otra cuenta |
| **Al crear una suscripción, el error dice que el email no corresponde a una cuenta del mismo país** | `payerEmail` no es el email de una cuenta de Mercado Pago del país del vendedor. El error trae `field: 'payerEmail'` |
| **La suscripción quedó `cancelled` apenas se creó** | El primer cobro fue rechazado. Mercado Pago la cancela; hay que crear otra |
| **Al autorizar una suscripción aparece un pago chico que después se devuelve** | Es la validación de tarjeta de Mercado Pago. No es un cobro; la librería lo marca como `card_validation` y no llama a `onPaid` |
| **El error dice que el pagador y el vendedor deben ser los dos reales o los dos de prueba** | Estás mezclando una cuenta de prueba con una real. Usá las dos del mismo tipo |
| **Cada pago llega varias veces** | Normal. Además, si el link lleva `webhookUrl`, Mercado Pago manda copias en un formato viejo que la librería ignora |

El panel de la aplicación tiene un **Panel de monitoreo** con los avisos que Mercado Pago
intentó enviar. Si ahí no figura ninguno, el problema es de configuración y no de tu app.

## Varios clientes, cada uno con su cuenta

Si tu app cobra para varios negocios, cada uno con su propia cuenta de Mercado Pago, cada
negocio repite los pasos 1 a 3 en su cuenta y te entrega su Access Token y su clave
secreta. Guardás una configuración por cliente y elegís la pasarela en cada aviso:

```ts
createWebhookHandler({
  gateway: async (webhook) => createGateway(await loadConfigFor(customerIdFrom(webhook.url))),
  onPaid,
});
```

Para distinguir al cliente, que cada uno configure su propia URL en el paso 3, por
ejemplo `https://miapp.com/webhooks/payments/cliente-42`.

## Para probar sin dinero real

Se puede hacer todo el recorrido con cuentas de prueba, pero la configuración de avisos
cambia de lugar: va en la aplicación de la cuenta Vendedor de prueba. Está explicado en
[VERIFICATION.md](./VERIFICATION.md), sección "Dónde se configuran los avisos al probar".
