// Manual check of webhooks: runs a local server that receives them, verifies the
// signature and shows what happened with each one. It serves every gateway that
// has credentials in .env, each on its own path.
//
// Usage (credentials come from .env, never from code):
//
//   npm run build
//   node --env-file=.env examples/try-webhooks.mjs [public-url] [gateway]
//
// - public-url: the public URL of a tunnel pointing at this server (port 3000,
//   or PORT). With it, the script also creates a payment link whose webhooks go
//   to that URL, so you only have to pay it.
// - gateway: `mercado-pago` (default) or `dlocal-go`: where to create that link.
import { createServer } from 'node:http';
import { createGateway, createWebhookHandler } from '../dist/index.js';

const port = Number(process.env.PORT ?? 3000);
const publicUrl = process.argv[2]?.replace(/\/+$/, '');
const linkGateway = process.argv[3] ?? 'mercado-pago';

// One entry per gateway with credentials: its path and its gateway instance.
const routes = new Map();
if (process.env.MP_ACCESS_TOKEN && process.env.MP_WEBHOOK_SECRET) {
  routes.set('/webhooks/payments', {
    name: 'mercado-pago',
    gateway: createGateway({
      gateway: 'mercado-pago',
      accessToken: process.env.MP_ACCESS_TOKEN,
      webhookSecret: process.env.MP_WEBHOOK_SECRET,
    }),
  });
}
if (process.env.DLOCAL_API_KEY && process.env.DLOCAL_SECRET_KEY) {
  routes.set('/webhooks/dlocal-go', {
    name: 'dlocal-go',
    gateway: createGateway({
      gateway: 'dlocal-go',
      apiKey: process.env.DLOCAL_API_KEY,
      secretKey: process.env.DLOCAL_SECRET_KEY,
      environment: 'sandbox',
    }),
  });
}
if (routes.size === 0) {
  console.error(
    'No hay credenciales en .env (MP_ACCESS_TOKEN y MP_WEBHOOK_SECRET, o DLOCAL_API_KEY y DLOCAL_SECRET_KEY).',
  );
  process.exit(1);
}

let lastError;
let reported = false;
for (const route of routes.values()) {
  route.handler = createWebhookHandler({
    gateway: route.gateway,
    onPayment: (payment) => {
      reported = true;
      console.log(
        `   pago ${payment.id}: ${payment.status}, ${payment.kind} (referencia ${payment.externalReference})`,
      );
    },
    onPaid: (payment) => {
      console.log(`   onPaid ejecutado: acá tu app marcaría como pagada la orden ${payment.externalReference}`);
    },
    onSubscription: (subscription) => {
      reported = true;
      console.log(
        `   suscripción ${subscription.id}: ${subscription.status} (referencia ${subscription.externalReference})`,
      );
    },
    onError: (error) => {
      lastError = error;
    },
  });
}

let count = 0;
// Webhooks arrive several at a time; they are handled one by one so that the
// lines printed for each one stay together.
let queue = Promise.resolve();
const server = createServer((req, res) => {
  queue = queue.then(() => receive(req, res)).catch((error) => console.error(error));
});

async function receive(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const route = routes.get(url.pathname);
  if (req.method !== 'POST' || !route) {
    res.statusCode = 404;
    res.end();
    return;
  }
  count += 1;
  // Only non-sensitive facts about the request are printed: no secrets, no body.
  const signed = req.headers['x-signature'] ?? req.headers['authorization'];
  console.log(`\n#${count} ${new Date().toLocaleTimeString()} aviso recibido para ${route.name}`);
  console.log(
    `   parámetros: ${[...url.searchParams.keys()].join(', ') || '(ninguno)'} | ` +
      `firma: ${signed ? 'sí' : 'NO'} | ` +
      `tipo: ${url.searchParams.get('type') ?? url.searchParams.get('topic') ?? '(sin tipo en la URL)'}`,
  );

  lastError = undefined;
  reported = false;
  await route.handler.node(req, res);

  if (res.statusCode === 200) {
    console.log(
      reported
        ? '   firma válida -> respondido 200'
        : '   respondido 200 sin hacer nada (formato viejo, validación de tarjeta, o aviso que no es de un pago)',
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
  for (const [path, route] of routes) {
    console.log(`Escuchando avisos de ${route.name} en http://localhost:${port}${path}`);
  }
  if (!publicUrl) {
    console.log('Sin URL pública: solo se reciben avisos de lo que esté configurado en el panel de la pasarela.');
    return;
  }
  const entry = [...routes].find(([, route]) => route.name === linkGateway);
  if (!entry) {
    console.error(`No hay credenciales en .env para la pasarela ${linkGateway}.`);
    return;
  }
  const [path, route] = entry;
  const webhookUrl = `${publicUrl}${path}`;
  console.log(`URL de avisos de ${route.name}: ${webhookUrl}`);
  try {
    const externalReference = `aviso-${Date.now()}`;
    const link = await route.gateway.createPaymentLink({
      amount: { value: 100, currency: 'UYU' },
      externalReference,
      description: 'Prueba de avisos de latam-payments',
      country: 'UY',
      webhookUrl,
    });
    console.log(`\nLink de ${route.name} creado (referencia ${externalReference}). Pagalo:`);
    console.log(`\n  ${link.url}\n`);
    console.log('Esperando avisos (Ctrl+C para cortar)...');
  } catch (error) {
    console.error(`No se pudo crear el link: ${error.name} (${error.code ?? 'sin código'}): ${error.message}`);
  }
});
