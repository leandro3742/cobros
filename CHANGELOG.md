# Cambios

Este proyecto sigue [versionado semántico](https://semver.org/lang/es/).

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
