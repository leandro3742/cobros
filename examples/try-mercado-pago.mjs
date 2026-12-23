// Manual check against Mercado Pago: creates a link and waits until you pay it.
//
// Usage (the token goes in your terminal, never in code or in a file):
//
//   npm run build
//   MP_ACCESS_TOKEN=... node examples/try-mercado-pago.mjs [amount] [currency]
//
// Use the Access Token of a seller test account and pay with a buyer test
// account (Tus integraciones > Cuentas de prueba).
import { createGateway } from '../dist/index.js';

const accessToken = process.env.MP_ACCESS_TOKEN;
if (!accessToken) {
  console.error('Falta la variable MP_ACCESS_TOKEN.');
  process.exit(1);
}

const value = Number(process.argv[2] ?? 100);
const currency = process.argv[3] ?? 'UYU';
const externalReference = `prueba-${Date.now()}`;

const gateway = createGateway({ gateway: 'mercado-pago', accessToken });

try {
  const link = await gateway.createPaymentLink({
    amount: { value, currency },
    externalReference,
    description: 'Prueba de la librería de cobros',
  });
  console.log(`Link creado (referencia ${externalReference}).`);
  console.log(`Abrí esta URL y pagá con la cuenta de prueba compradora:\n\n  ${link.url}\n`);
  console.log('Esperando el pago (Ctrl+C para cortar)...');

  const deadline = Date.now() + 15 * 60 * 1000;
  let lastStatus;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const payment = await gateway.findPaymentByReference(externalReference);
    const status = payment?.status ?? 'sin pago todavía';
    if (status !== lastStatus) {
      console.log(`  estado: ${status}${payment ? ` (pago ${payment.id})` : ''}`);
      lastStatus = status;
    }
    if (payment && payment.status !== 'pending') {
      // The payer's personal data is left out of the output on purpose.
      const { payer: _payer, ...summary } = payment;
      console.log('\nResultado:', summary);
      process.exit(payment.status === 'paid' ? 0 : 2);
    }
  }
  console.log('Se cumplió el tiempo de espera sin un resultado final.');
  process.exit(3);
} catch (error) {
  console.error(`Falló: ${error.name} (${error.code ?? 'sin código'}): ${error.message}`);
  process.exit(1);
}
