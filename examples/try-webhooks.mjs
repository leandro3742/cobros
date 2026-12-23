// Manual check of Mercado Pago webhooks: runs a local server that receives them,
// verifies the signature and shows what happened with each one.
//
// Usage (credentials come from .env, never from code):
//
//   npm run build
//   node --env-file=.env examples/try-webhooks.mjs https://your-tunnel.example
//
// The argument is the public URL of a tunnel pointing at this server (port 3000,
// or PORT). With it, the script also creates a payment link whose webhooks are
// sent to that URL, so you only have to pay it.
import { createServer } from 'node:http';
import { createGateway, createWebhookHandler } from '../dist/index.js';

const accessToken = process.env.MP_ACCESS_TOKEN;
const webhookSecret = process.env.MP_WEBHOOK_SECRET;
if (!accessToken || !webhookSecret) {
  console.error('Faltan MP_ACCESS_TOKEN o MP_WEBHOOK_SECRET en .env.');
  process.exit(1);
}

const port = Number(process.env.PORT ?? 3000);
const path = '/webhooks/payments';
const publicUrl = process.argv[2]?.replace(/\/+$/, '');

const gateway = createGateway({ gateway: 'mercado-pago', accessToken, webhookSecret });

let lastError;
let reported = false;
const webhooks = createWebhookHandler({
  gateway,
  onPayment: (payment) => {
    reported = true;
    console.log(`   pago ${payment.id}: ${payment.status} (referencia ${payment.externalReference})`);
  },
  onPaid: (payment) => {
    console.log(`   onPaid ejecutado: acá tu app marcaría como pagada la orden ${payment.externalReference}`);
  },
  onError: (error) => {
    lastError = error;
  },
});

let count = 0;
// Webhooks arrive several at a time; they are handled one by one so that the
// lines printed for each one stay together.
let queue = Promise.resolve();
const server = createServer((req, res) => {
  queue = queue.then(() => receive(req, res)).catch((error) => console.error(error));
});

async function receive(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (req.method !== 'POST' || url.pathname !== path) {
    res.statusCode = 404;
    res.end();
    return;
  }
  count += 1;
  // Only non-sensitive facts about the request are printed: no secrets, no body.
  console.log(`\n#${count} ${new Date().toLocaleTimeString()} aviso recibido`);
  console.log(
    `   parámetros: ${[...url.searchParams.keys()].join(', ') || '(ninguno)'} | ` +
      `x-signature: ${req.headers['x-signature'] ? 'sí' : 'NO'} | ` +
      `x-request-id: ${req.headers['x-request-id'] ? 'sí' : 'NO'} | ` +
      `tipo: ${url.searchParams.get('type') ?? url.searchParams.get('topic') ?? '(sin tipo en la URL)'}`,
  );

  lastError = undefined;
  reported = false;
  await webhooks.node(req, res);

  if (res.statusCode === 200) {
    console.log(
      reported
        ? '   firma válida -> respondido 200'
        : '   respondido 200 sin hacer nada (formato viejo, o aviso que no es de un pago)',
    );
  } else if (res.statusCode === 400) {
    console.log(`   AVISO RECHAZADO -> respondido 400: ${lastError?.message ?? 'firma no válida'}`);
  } else {
    console.log(
      `   FALLA -> respondido ${res.statusCode}: ${lastError?.name ?? 'Error'}: ${lastError?.message ?? ''}`,
    );
  }
}

server.listen(port, async () => {
  console.log(`Escuchando avisos en http://localhost:${port}${path}`);
  if (!publicUrl) {
    console.log('Sin URL pública: solo se reciben avisos de lo que esté configurado en el panel.');
    return;
  }
  const webhookUrl = `${publicUrl}${path}`;
  console.log(`URL para configurar en el panel de Mercado Pago: ${webhookUrl}`);
  try {
    const externalReference = `aviso-${Date.now()}`;
    const link = await gateway.createPaymentLink({
      amount: { value: 100, currency: 'UYU' },
      externalReference,
      description: 'Prueba de avisos de la librería de cobros',
      webhookUrl,
    });
    console.log(`\nLink creado (referencia ${externalReference}). Pagalo con la cuenta compradora de prueba:`);
    console.log(`\n  ${link.url}\n`);
    console.log('Esperando avisos (Ctrl+C para cortar)...');
  } catch (error) {
    console.error(`No se pudo crear el link: ${error.name} (${error.code ?? 'sin código'}): ${error.message}`);
  }
});
