# Cambios

Este proyecto sigue [versionado semántico](https://semver.org/lang/es/).

## 0.1.7 - 2026-12-24

- **Cada pago cobrado informa cuánto te acreditó la pasarela y su comisión**: `credited` y
  `fee`, además de `amount` (lo que pagó el cliente). En dLocal Go, `credited` viene en la
  moneda del saldo de la cuenta, que puede no ser la del cobro.

## 0.1.6 - 2026-12-24

Correcciones tras probar rechazos y prueba gratis en dLocal Go.

- **dLocal Go ya no acepta `trial`.** Su API recibe el período de prueba pero no lo aplica:
  cobra el monto completo al suscribirse. Ofrecerlo habría cobrado a quien se le prometieron
  días gratis.
- **Corregido: fallaba al leer el cobro de una suscripción cuya tarjeta fue rechazada.** Ese
  intento llega sin monto ni referencia; ahora se completan desde el plan.

## 0.1.5 - 2026-12-24

- **Suscripciones en dLocal Go**, con el mismo código que en Mercado Pago:
  `createSubscription`, `getSubscription`, `listSubscriptionPayments`, `cancelSubscription`
  y `checkSubscription`. dLocal Go no permite pausar ni reanudar.
- `createSubscription` acepta `country` y `webhookUrl`, que dLocal Go necesita.
- Los avisos de cobros de suscripciones de dLocal Go ejecutan `onPaid`.

## 0.1.4 - 2026-12-24

dLocal Go verificado contra su ambiente de pruebas.

- **Corregido: las fechas de dLocal Go salían corridas.** dLocal Go las manda sin zona
  horaria, en UTC, y se leían como hora local de la máquina. Afectaba `createdAt`,
  `paidAt` y `expiresAt`.
- Los rechazos conocidos de dLocal Go se explican en español e indican el campo.
- El script de prueba de avisos atiende Mercado Pago y dLocal Go a la vez.

## 0.1.3 - 2026-12-23

Correcciones a partir del primer uso en un proyecto real.

- **Corregido: `onPaid` se ejecutaba con la validación de tarjeta de una suscripción.** Al
  autorizar, Mercado Pago cobra un monto chico y lo devuelve enseguida; ese pago llegaba
  como aprobado, con la referencia de la suscripción, y se informaba como un cobro. Ahora
  se reconoce y no ejecuta `onPaid` ni `onPayment`, ni aparece en `findPaymentByReference`.
- Cada pago trae `kind` (`'payment'`, `'subscription_charge'` o `'card_validation'`) y, si
  es el cobro de una suscripción, `subscriptionId`.
- La pasarela simulada registra una validación de tarjeta cuando una suscripción pasa a
  `active`, para poder testear que la app no la toma por un cobro.
- Los rechazos conocidos de Mercado Pago se explican en español e indican el campo
  (`field`), por ejemplo `payerEmail`.
- Documentada la validación de tarjeta en todas las guías.

Si usás TypeScript y construís objetos `Payment` a mano, ahora tienen que incluir `kind`.

## 0.1.2 - 2026-12-23

- Publicada en npm con el nombre `latam-payments`: se instala con `npm install latam-payments`. El nombre anterior, `cobros`, no pudo usarse en npm por parecerse a otros paquetes.

## 0.1.1 - 2026-12-22

- Se instala desde el repositorio: `npm install github:leandro3742/latam-payments#v0.1.1`. Todavía no está en npm.
- El paquete ya no incluye mapas de depuración, y pesa menos de la mitad.
- Licencia MIT y `SECURITY.md`.

## 0.1.0 - 2026-12-22

Primera versión. Se instalaba desde el repositorio.

- Interfaz común `Gateway`: `createPaymentLink`, `getPayment`, `findPaymentByReference`, `verifyWebhook` y `getExchangeRate`.
- Tipos propios de monto, moneda, estado del pago, referencia externa y pagador.
- Errores tipados, independientes del proveedor.
- Pasarelas de Mercado Pago (Checkout Pro) y dLocal Go.
- Pasarela simulada para tests (`createMockGateway`).
- `createGateway` para elegir la pasarela con un objeto de configuración.
- `createWebhookHandler`: endpoint de avisos listo para Express, `node:http` y frameworks sobre la Fetch API.
- Suscripciones en Mercado Pago y en la pasarela simulada: `createSubscription`, `getSubscription`, `listSubscriptionPayments`, `pauseSubscription`, `resumeSubscription` y `cancelSubscription`.
- `checkSubscription`: responde en una llamada si una suscripción está al día.
- `MERCADO-PAGO.md`: paso a paso para conectar Mercado Pago en producción.
- `VERIFICATION.md`: qué se comprobó contra las pasarelas reales y qué no.
- `INTEGRATION.md`: guía de integración para desarrolladores y asistentes de IA.
