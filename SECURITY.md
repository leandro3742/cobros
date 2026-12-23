# Seguridad

## Estado

Esta librería maneja cobros. Antes de usarla con dinero real tené en cuenta:

- **No fue auditada por terceros.**
- Se verificó contra Mercado Pago con cuentas de prueba, no con dinero real. El detalle
  está en [VERIFICATION.md](./VERIFICATION.md).
- Se ofrece sin garantía, como indica la [licencia](./LICENSE).

## Cómo trata las credenciales

- No contiene credenciales. Cada app pasa las suyas al crear la pasarela.
- No las lee de variables de entorno, no las guarda en disco y no las imprime.
- No las incluye en los errores que lanza.
- Solo las usa para autenticarse ante la pasarela, por HTTPS, y para comprobar la firma
  de los avisos.
- No tiene dependencias: al instalarla no entra código de terceros.

## Lo que depende de tu app

1. **Guardá las credenciales como secretos.** No en el código ni en el repositorio.
2. **`baseUrl` y `fetch` nunca deben venir de datos no confiables.** Esas opciones
   cambian a dónde se mandan los pedidos, credenciales incluidas. Si tu app guarda una
   configuración por cliente, no permitas que el cliente cargue esos dos campos.
3. **`onPaid` y `onSubscription` tienen que tolerar repeticiones.** Las pasarelas reenvían
   avisos, y un aviso auténtico capturado por un tercero puede volver a enviarse. La
   librería no puede fabricar un pago a partir de eso: siempre consulta el estado real en
   la pasarela. Pero tu función puede ejecutarse más de una vez por el mismo pago.
4. **No des un pago por cobrado por la URL de retorno.** Solo por lo que responde la
   pasarela: `onPaid`, `getPayment`, `findPaymentByReference` o `checkSubscription`.
5. **El cuerpo del aviso tiene que llegar sin modificar** al manejador. Un parser que lo
   transforme antes impide comprobar la firma.

## Comportamientos a conocer

- Mercado Pago envía, junto a cada aviso firmado, una copia en un formato viejo que no se
  puede verificar con la clave de webhooks. La librería responde 200 a esa copia y **no
  hace nada con ella**: nunca identifica un pago ni llama a tus funciones.
- Mercado Pago no firma el cuerpo del aviso, sino el identificador que viaja en la URL.
  La librería toma el identificador de ese valor firmado y descarta el del cuerpo.
- La firma de los avisos de dLocal Go se implementó según su documentación y no se probó
  contra avisos reales. Si no coincidiera, la librería rechazaría los avisos.

## Reportar un problema de seguridad

No abras un issue público. Usá el reporte privado de GitHub: pestaña **Security** del
repositorio → **Report a vulnerability**.
