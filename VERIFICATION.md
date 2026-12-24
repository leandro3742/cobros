# Qué está verificado contra las pasarelas reales

Los tests automáticos (`npm test`) no llaman a ninguna API: usan respuestas armadas a
partir de la documentación de cada proveedor. Este archivo registra qué se comprobó
además contra la API real, y qué no. **Lo que figura como "sin verificar" puede fallar
en producción aunque los tests pasen.**

Última actualización: 2026-12-24.

## Mercado Pago, variante Preferences (Checkout Pro)

Verificado con una cuenta de prueba de Uruguay, en UYU.

| Qué | Estado |
| --- | --- |
| Crear link de pago | Verificado |
| Vencimiento del link y `expiresAt` | Verificado |
| Pago aprobado (`paid`), con saldo en cuenta y con tarjeta | Verificado |
| Pago rechazado (`rejected`) | Verificado |
| Pago pendiente en efectivo (`pending`), leído con `getPayment` y `findPaymentByReference` | Verificado |
| Reembolso total hecho desde la web (`refunded`) | Verificado |
| `getPayment` y `findPaymentByReference` | Verificado |
| Aviso firmado: se acepta, y se rechaza si se altera el id | Verificado |
| Avisos en formato viejo (IPN): se aceptan y se ignoran | Verificado |
| Aviso de un pago por la configuración del panel (evento "Pagos"), para un link sin URL de aviso propia | Verificado |
| Errores: token inválido, pago inexistente | Verificado |
| Monto acreditado y comisión (`credited`, `fee`) en un pago cobrado, y ausentes en uno devuelto, pendiente o rechazado | Verificado |

### Sin verificar

| Qué | Por qué no se probó | Riesgo si falla |
| --- | --- | --- |
| **Aviso de un pago pendiente** | El pago pendiente de prueba se creó sin URL de aviso | La app podría no enterarse por aviso de que hay un pago en curso |
| **Pago pendiente que vence (`expired`)** | Hay que esperar a que caduque el cupón. Hay un cupón de Abitab de prueba que vence el 2026-12-24: consultar ese pago después de esa fecha lo verifica | Un pago vencido podría informarse como `cancelled` en vez de `expired` |
| **Pago que queda en revisión** (`in_process`) | No se reprodujo | Se informa como `pending`; no se comprobó |
| **Pago cancelado (`cancelled`)** | No se reprodujo | Bajo: es un estado final sin cobro |
| **Disputa (`disputed`) y contracargo** | No se pueden provocar a voluntad en pruebas | Un contracargo se informa como `refunded`; no se comprobó |
| **Reembolso parcial** | No se probó | Mercado Pago lo informa con otro detalle; hoy podría leerse como `paid` |
| **Otras monedas y países** | Solo se probó Uruguay en UYU | Formatos de monto o documento distintos |
| **Credenciales de producción y dinero real** | Solo se usaron credenciales de prueba | Diferencias de comportamiento entre ambientes |

El mapeo de estos estados sale de la documentación de Mercado Pago y está cubierto por
tests con respuestas armadas, no por pagos reales.

### Notas

- Mercado Pago sigue informando el monto neto recibido en un pago ya devuelto. Por eso
  la librería solo informa `credited` y `fee` mientras el pago está cobrado.
- Un link que vence sin que nadie intente pagar no genera aviso ni pago. Se detecta con
  `expiresAt`.
- Cuando el link lleva su propia URL de aviso (`webhookUrl`), cada evento llega por dos
  vías: un aviso firmado y una copia en formato viejo que no se puede verificar. Solo
  el firmado se usa. Cuando el aviso sale de la configuración del panel, llega solo el
  firmado.
- Para recibir avisos de pagos por el panel hay que activar el evento "Pagos" (figura
  como "Pagos (legacy)"). Al probar, se configura en la aplicación de la cuenta Vendedor
  de prueba, pestaña "Modo productivo" (ver la sección de suscripciones).
- Reembolsar por API con el token de prueba devolvió 401 ("Unauthorized use of live
  credentials"). La librería no ofrece reembolsos todavía; si se agregan, hay que
  resolver qué credencial exigen.

## Mercado Pago, suscripciones

Verificado con una cuenta de prueba de Uruguay, en UYU, con frecuencia diaria y mensual.

| Qué | Estado |
| --- | --- |
| Crear una suscripción, con y sin período de prueba gratis | Verificado |
| Autorización del pagador: pasa a `active` | Verificado |
| Primer cobro aprobado al autorizar | Verificado |
| Segundo cobro, hecho por Mercado Pago al día siguiente, leído con `checkSubscription` | Verificado |
| `getSubscription` | Verificado |
| `listSubscriptionPayments`, con cobro aprobado y con cobro rechazado | Verificado |
| Validación de tarjeta al autorizar: se reconoce como `card_validation` y no cuenta como cobro | Verificado |
| Cada pago real clasificado bien: link, primer cobro, cobro recurrente, cobro rechazado | Verificado |
| `checkSubscription` sobre una suscripción activa y pagada, una con el primer cobro rechazado y una cancelada | Verificado |
| El pago de cada cobro lleva la referencia de la suscripción | Verificado |
| Pausar y reanudar una suscripción activa | Verificado |
| Cancelar, y que cancelar es definitivo | Verificado |
| Aviso firmado de un cambio en la suscripción (`onSubscription`), y su rechazo si se altera el id | Verificado |
| Aviso del pago de un cobro recurrente (`onPaid`), con el evento "Pagos" activado | Verificado |
| Aviso del cobro programado (`subscription_authorized_payment`): llega, y la librería lo acepta e ignora | Verificado |
| Errores: suscripción inexistente, email inválido, transición no permitida | Verificado |

Comportamientos reales que no figuran en la documentación de Mercado Pago:

- **Al autorizar, Mercado Pago valida la tarjeta con un cobro chico que devuelve a los
  segundos** (UYU 15 en una suscripción de UYU 1.490 con días gratis; devuelto a los 43
  segundos). Llega por aviso como un pago aprobado con la referencia de la suscripción.
  En el pago no hay ningún dato que lo distinga del primer cobro real: la librería le
  pregunta a Mercado Pago si ese pago es un cobro registrado de una suscripción, y si no
  lo es y tiene la marca de pago "todo o nada" (`binary_mode`), lo trata como validación.
  Esa regla sale de comparar un pago de validación real contra cobros reales; es una
  deducción, no algo documentado por Mercado Pago.
- **Si el primer cobro es rechazado, la suscripción queda `cancelled`** de inmediato.
- El contador de cobros que informa Mercado Pago (`charged_quantity`) cuenta intentos,
  también los rechazados. Por eso la librería no lo expone; los cobros se leen con
  `listSubscriptionPayments`.
- Buscar suscripciones por referencia externa no filtra bien. Hay que guardar el id.
- El aviso de un cambio en la suscripción tardó cerca de 2 minutos en llegar.

### Dónde se configuran los avisos al probar

Los avisos de suscripciones no se pueden indicar por suscripción: salen de la
configuración de Webhooks de **la aplicación cuyas credenciales la crearon**. Al probar,
esa no es la aplicación de la cuenta real:

- Las "credenciales de prueba" de una aplicación pertenecen a otra aplicación, creada
  por Mercado Pago dentro de la cuenta **Vendedor de prueba** (con un nombre del estilo
  `TestApp-xxxxxxxx`). Su número es el segundo tramo del Access Token.
- Mercado Pago trata lo que opera esa cuenta como productivo (`live_mode: true`).
- Por eso hay que iniciar sesión **como la cuenta Vendedor de prueba**, abrir esa
  aplicación y configurar la URL y los eventos en la pestaña **"Modo productivo"**.

Con la URL cargada en la aplicación de la cuenta real, o en "Modo de prueba", no llegó
ningún aviso. Eventos necesarios: "Planes y suscripciones" para los cambios de la
suscripción, y "Pagos" para el pago de cada cobro.

### Sin verificar

| Qué | Por qué no se probó | Riesgo si falla |
| --- | --- | --- |
| **Validación de tarjeta en otros países o medios de pago** | Solo se vio una, en Uruguay, con tarjeta de crédito | Si en otro caso no trajera la marca `binary_mode`, se informaría como un pago común y `onPaid` se ejecutaría |
| **Primer cobro real consultado en el mismo instante de crearse** | No se midió si Mercado Pago ya lo lista como cobro registrado en ese instante | Si no lo listara todavía, se tomaría por validación y `onPaid` no correría en ese aviso. `checkSubscription` lo detecta igual |
| **Cobro recurrente rechazado y sus reintentos** | No se reprodujo. Mercado Pago no documenta cuántos reintentos hace | No se sabe en qué estado queda la suscripción |
| **Vencimiento por `endAt`, y fecha de inicio `startAt`** | No se probó | Fechas mal interpretadas |
| **Cambio de monto y de tarjeta** | La librería no lo ofrece todavía | — |

## Mercado Pago, variante Orders

**No implementada. Descartada con evidencia.** Prueba exploratoria contra la API real,
con credenciales de prueba de Uruguay:

| Qué | Resultado |
| --- | --- |
| Crear una orden (`POST /v1/orders`) | Funciona. Exige la cabecera `X-Idempotency-Key` |
| Consultar y buscar órdenes | Funciona. La búsqueda exige rango de fechas y tarda cerca de un minuto en ver una orden nueva |
| Pagar desde la URL de la orden | El pago se registra en la API de pagos, no en la orden |
| Estado de la orden después de pagar | **Nunca reflejó el pago.** Las cuatro órdenes pagadas siguieron en `created` y a las 24 horas Mercado Pago las pasó a `canceled` / `expired`, sin pagos |
| Aviso de la orden | Con los avisos bien configurados llegó `order.canceled` de una de las cuatro órdenes, con firma válida. De las otras tres no llegó |

Las cuatro órdenes, todas con el Access Token de prueba de la aplicación:

| Orden | Comprador | Medio | Pago | Orden |
| --- | --- | --- | --- | --- |
| 1 | Cuenta de prueba | Saldo en cuenta | Aprobado | Vencida sin pago |
| 2 | Invitado | Cupón de Abitab | Pendiente | Vencida sin pago |
| 3 | Cuenta de prueba | Visa | Aprobado | Vencida sin pago |
| 4 | Invitado | Visa | Aprobado | Vencida sin pago |

La última sigue exactamente el procedimiento de prueba de la guía de Orders (credenciales
de prueba, invitado, tarjeta de prueba, titular `APRO`). La guía no documenta ningún paso
adicional: ni otra llamada, ni un script en el navegador, ni otra configuración.

Una pasarela hecha sobre Orders informaría como impago un cobro aprobado. No se sabe si
es una limitación del modo prueba, de la cuenta o del país. Los caminos que quedan son
consultar a soporte de Mercado Pago, o probar con credenciales de
producción.

### Para probar con tarjeta en modo prueba

El resultado no depende de la tarjeta ni del documento: lo define el **nombre del
titular**. `APRO` aprueba; cualquier otro nombre rechaza con "error general"
(`cc_rejected_other_reason`). Usar las tarjetas de prueba del panel de la aplicación.

## dLocal Go

Verificado contra el ambiente de pruebas (sandbox), en Uruguay y en UYU.

| Qué | Estado |
| --- | --- |
| Credenciales y crear link de pago | Verificado |
| El monto va en unidades mayores (pesos, no centavos) | Verificado |
| Vencimiento del link y `expiresAt` | Verificado |
| Pago aprobado con tarjeta de prueba (`paid`) | Verificado |
| `getPayment`, con datos del pagador | Verificado |
| Aviso firmado: se acepta, y se rechaza si se altera o se reformatea el cuerpo | Verificado |
| `getExchangeRate` en sandbox | Verificado |
| Errores: credenciales inválidas, pago inexistente, referencia repetida, monto mínimo | Verificado |
| Monto acreditado (`credited`) en la moneda del saldo, en pagos únicos y en cobros de suscripciones | Verificado |
| Suscripción: crearla, que el pagador se suscriba y pase a `active` | Verificado |
| Suscripción: primer cobro, leído con `listSubscriptionPayments`, `getPayment` y `checkSubscription` | Verificado |
| Suscripción: aviso firmado de un cobro, que ejecuta `onPaid` con la referencia | Verificado |
| Suscripción: cancelarla | Verificado |
| Suscripción con tarjeta rechazada: queda `pending`, su aviso no ejecuta `onPaid` | Verificado |
| Pago único con tarjeta rechazada: queda `pending`, no ejecuta `onPaid` | Verificado |

Cómo encajan las suscripciones de dLocal Go, que funcionan distinto a las de Mercado Pago:

- En dLocal Go una suscripción nace cuando alguien paga el link de un **plan**; no se
  puede crear por API para un pagador. La librería crea un plan por suscripción, y el
  `id` de la suscripción es el del plan.
- El plan no tiene un campo para la referencia de la app. La librería la guarda al final
  de la descripción del plan y la manda en el link, así cada cobro la trae de vuelta.
- Cada cobro ("ejecución") no es un pago común: no se puede consultar como pago. Su id
  en la librería une el id del cobro y el de la suscripción de dLocal Go.
- El aviso de una suscripción trae `invoiceId`, `subscriptionId` y `externalId`, y usa la
  misma firma que los pagos. Nada de esto está en su documentación.
- **El período de prueba gratis no funciona.** dLocal Go acepta `free_trial_days` al
  crear el plan y lo guarda, pero al suscribirse cobró el monto completo (UYU 1.490 en un
  plan con 7 días gratis) y agendó el siguiente cobro a un mes. Por eso la librería
  rechaza `trial` en dLocal Go.
- **Una tarjeta rechazada no deja nada en estado rechazado.** Un pago único sigue
  `PENDING` con el detalle `PAYMENT_FAILED`, y el pagador puede reintentar. En una
  suscripción, el intento queda `PENDING`, sin monto ni referencia, y la suscripción sin
  confirmar; la librería completa esos datos desde el plan.
- No existe pausar ni reanudar.

Comportamientos reales que no figuran con claridad en su documentación:

- **Las fechas llegan sin zona horaria y son UTC** (`2026-12-24T15:49:24`). La librería
  las lee como UTC. Se comprobó comparando la fecha de creación de un link con el reloj.
- La firma de los avisos funciona con la fórmula documentada, aunque el ejemplo de su
  documentación no coincida con ella.
- El aviso trae solo el id del pago; el estado se consulta aparte.
- **dLocal Go acredita en la moneda del saldo de la cuenta, que puede no ser la del
  cobro.** La cuenta de prueba tiene el saldo en USD: un cobro de UYU 100 se acreditó como
  USD 2,42. Si eso es configurable o depende de la cuenta, no se comprobó.

### Sin verificar

| Qué | Por qué no se probó | Riesgo si falla |
| --- | --- | --- |
| **Comisión real de dLocal Go, y si lo acreditado ya la descuenta** | En el sandbox la comisión figura en cero, así que no se pudo ver | `credited` podría ser el monto antes de la comisión; hay que mirarlo con un cobro de producción |
| **Pago cancelado, vencido, o rechazado en forma definitiva** | Con tarjeta rechazada el pago siguió pendiente; no se vio ninguno pasar a `REJECTED`, `CANCELLED` o `EXPIRED` | Un estado final podría informarse mal |
| **Reembolso** | No se probó. Su aviso tiene la misma forma que el de un pago | Un pago devuelto podría seguir figurando `paid`: dLocal Go no tiene un estado "devuelto" en el pago |
| **Medios en efectivo o transferencia** (`pending`) | Solo se pagó con tarjeta | Estado pendiente sin comprobar |
| **Otros países y monedas** | Solo Uruguay en UYU | Documentos y montos distintos |
| **Producción** | Solo sandbox | Diferencias entre ambientes |
| **Segundo cobro de una suscripción y su aviso** | Hay que esperar al período siguiente | Los cobros recurrentes podrían informarse distinto que el primero |
| **Cobro recurrente rechazado** (el segundo o posterior) | Solo se probó el rechazo al suscribirse. dLocal Go no documenta reintentos | No se sabe en qué estado queda una suscripción ya activa |
| **Aviso al cancelar una suscripción** | No se observó ninguno | La librería acepta e ignora los avisos de suscripción que no son de un cobro |
