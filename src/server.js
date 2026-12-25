import { adminOrders } from './admin-orders.js';
import crypto from 'node:crypto';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { z } from 'zod';
import { config } from './config.js';
import { createAirtableOrder, updateAirtableOrder, createReliableAdminSync } from './airtable.js';
import { db } from './db/client.js';
import { providerFor } from './providers/index.js';
import { createShopifyOrder, resolveCart } from './shopify.js';
import { createTbcAdminSync, initializeTbcSchema, startTbcWorker } from './tbc-integration.js';
import { createCredoAdminSync, initializeCredoSchema, startCredoWorker } from './credo-integration.js';
import { initializeReliability, idempotencyMiddleware, startAdminRetryWorker, RELIABILITY_REVISION } from './reliability.js';

const syncTbcAdmin = createTbcAdminSync();
const syncCredoAdmin = createCredoAdminSync();

function normalizeGeorgianPhone(value) {
  const digits = value.replace(/\D/g, '');

  if (/^9955\d{8}$/.test(digits)) return `+${digits}`;
  if (/^05\d{8}$/.test(digits)) return `+995${digits.slice(1)}`;
  if (/^5\d{8}$/.test(digits)) return `+995${digits}`;

  return value;
}

const georgianPhoneSchema = z.string()
  .trim()
  .min(6)
  .max(30)
  .transform(normalizeGeorgianPhone)
  .refine((value) => /^\+9955\d{8}$/.test(value), {
    message: 'Enter a valid Georgian mobile number'
  });


const startSchema = z.object({
  bank: z.enum(['tbc', 'bog', 'credo', 'keepz']),
  items: z.array(z.object({ variantId: z.string().min(1), quantity: z.number().int().min(1).max(20) })).min(1).max(20),
  loan: z.object({
    type: z.string().trim().min(1).max(100),
    month: z.number().int().min(1).max(120)
  }).optional(),
  // Customer details are optional at initiation. TBC collects the applicant's details on its own protected page.
  customer: z.object({
    name: z.string().trim().min(2).max(120).optional(),
    phone: georgianPhoneSchema.optional(),
    address: z.string().trim().min(4).max(300).optional()
  }).optional().default({})
});


const codSchema = z.object({
  items: z.array(z.object({ variantId: z.string().min(1), quantity: z.number().int().min(1).max(20) })).min(1).max(20),
  customer: z.object({
    name: z.string().trim().min(2).max(120),
    phone: georgianPhoneSchema,
    city: z.string().trim().min(2).max(100),
    address: z.string().trim().min(4).max(300)
  })
});


const transferSchema = codSchema;


const app = express();
app.use(helmet());
app.use(cors({ origin(origin, callback) { if (!origin || config.allowedOrigins.includes(origin)) return callback(null, true); callback(new Error('Origin not allowed')); } }));
app.use(express.json({
  limit: '100kb',
  verify(req, _res, buffer) { req.rawBody = buffer; }
}));
app.use(idempotencyMiddleware(db));


app.get('/', (_, res) => res.json({ ok: true, service: 'Aeris payments backend' }));
app.get('/health', (_, res) => res.json({ ok: true }));
app.get('/internal/admin/orders', adminOrders(db));
app.get('/health/orders', (_, res) => res.json({ revision: RELIABILITY_REVISION }));
app.get('/health/commerce-events', (_, res) => res.json({ revision: 'cod-events-v1' }));
app.get('/health/tbc', (_, res) => res.json({ revision: 'tbc-2026-09-09', configured: providerFor('tbc').isConfigured() }));
app.get('/health/credo', (_, res) => res.json({ revision: 'credo-2026-09-09', configured: providerFor('credo').isConfigured() }));

async function createAndAttachShopifyOrder({ orderId, paymentMethod, items, customer }) {
  try {
    const shopifyOrder = await createShopifyOrder({ orderId, paymentMethod, items, customer });
    await db.query(
      'UPDATE orders SET shopify_order_id = $1, shopify_order_name = $2, updated_at = NOW() WHERE id = $3',
      [shopifyOrder.id, shopifyOrder.name, orderId]
    );
    return shopifyOrder;
  } catch (error) {
    await db.query("UPDATE orders SET status = 'failed', updated_at = NOW() WHERE id = $1", [orderId]).catch(() => {});
    throw error;
  }
}


app.post('/api/orders/cod', async (req, res, next) => {
  try {
    const request = codSchema.parse(req.body);
    // The browser sends only a Shopify variant ID and quantity. Product prices are re-read from Shopify.
    const items = await resolveCart(request.items);
    const totalMinor = items.reduce((sum, item) => sum + item.lineMinor, 0);
    const orderId = crypto.randomUUID();
    await db.query('INSERT INTO orders (id, bank, status, total_minor, items, customer) VALUES ($1, $2, $3, $4, $5, $6)', [orderId, 'cod', 'pending', totalMinor, JSON.stringify(items), JSON.stringify(request.customer)]);
    const shopifyOrder = await createAndAttachShopifyOrder({ orderId, paymentMethod: 'cod', items, customer: request.customer });
    // The database trigger has durably queued dashboard delivery.
    sendMetaEvent(req, { orderId, items, totalMinor, customer: request.customer }).catch(() => {
      console.error('Meta CAPI Purchase delivery failed');
    });
    res.status(201).json({ orderId, status: 'pending', shopifyOrderId: shopifyOrder.id, shopifyOrderName: shopifyOrder.name });
  } catch (error) { next(error); }
});


app.post('/api/orders/transfer', async (req, res, next) => {
  try {
    const request = transferSchema.parse(req.body);
    const items = await resolveCart(request.items);
    const totalMinor = items.reduce((sum, item) => sum + item.lineMinor, 0);
    const orderId = crypto.randomUUID();
    await db.query('INSERT INTO orders (id, bank, status, total_minor, items, customer) VALUES ($1, $2, $3, $4, $5, $6)', [orderId, 'transfer', 'pending', totalMinor, JSON.stringify(items), JSON.stringify(request.customer)]);
    const shopifyOrder = await createAndAttachShopifyOrder({ orderId, paymentMethod: 'transfer', items, customer: request.customer });
    // Retain legacy transfer records; new storefront transfer buttons are removed.
    res.status(201).json({ orderId, status: 'pending', shopifyOrderId: shopifyOrder.id, shopifyOrderName: shopifyOrder.name });
  } catch (error) { next(error); }
});


app.post('/api/orders/transfer/confirm', async (req, res, next) => {
  try {
    const orderId = z.string().uuid().parse(req.body?.orderId);
    const result = await db.query(
      "UPDATE orders SET status = 'verification_required', updated_at = NOW() WHERE id = $1 AND bank = 'transfer' AND status IN ('pending', 'verification_required') RETURNING airtable_record_id",
      [orderId]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Transfer order not found' });
    // Status changes are queued atomically by the database trigger.
    res.json({ orderId, status: 'verification_required' });
  } catch (error) { next(error); }
});


app.post('/api/installments/start', async (req, res, next) => {
  try {
    const request = startSchema.parse(req.body);
    const items = await resolveCart(request.items); // prices come from Shopify, never the browser
    const totalMinor = items.reduce((sum, item) => sum + item.lineMinor, 0);
    const orderId = crypto.randomUUID();
    await db.query('INSERT INTO orders (id, bank, status, total_minor, items, customer) VALUES ($1, $2, $3, $4, $5, $6)', [orderId, request.bank, 'pending', totalMinor, JSON.stringify(items), JSON.stringify(request.customer)]);

    if (request.bank === 'tbc') {
      const provider = providerFor('tbc');
      const staged = await db.query(`UPDATE orders SET tbc_environment = $1, tbc_sync_pending = TRUE,
        tbc_next_poll_at = NOW() + INTERVAL '2 minutes' WHERE id = $2 RETURNING *`, [provider.environment(), orderId]);
      try {
        const recordId = await syncTbcAdmin(staged.rows[0]);
        await db.query('UPDATE orders SET airtable_record_id = $1, tbc_sync_pending = FALSE WHERE id = $2', [recordId, orderId]);
      } catch (error) { console.error('TBC initial dashboard sync queued for retry:', error.message); }
    }

    if (request.bank === 'credo') {
      await db.query(`UPDATE orders SET credo_merchant_id = $1,
        credo_next_poll_at = NOW() + INTERVAL '30 minutes' WHERE id = $2`, [providerFor('credo').merchantId(), orderId]);
    }

    let application;
    try {
      const provider = providerFor(request.bank);
      application = await provider.initiate({ orderId, items, totalMinor, loan: request.loan });
      await db.query(
        "UPDATE orders SET provider_order_id = $1, status = 'redirected', updated_at = NOW() WHERE id = $2",
        [application.providerOrderId, orderId]
      );
      if (request.bank === 'tbc') await db.query(`UPDATE orders SET tbc_sync_pending = TRUE,
        tbc_next_poll_at = NOW() + INTERVAL '30 seconds' WHERE id = $1`, [orderId]);
      if (request.bank === 'credo') await db.query('UPDATE orders SET credo_sync_pending = TRUE WHERE id = $1', [orderId]);
    } catch (providerError) {
      await db.query("UPDATE orders SET status = 'failed', updated_at = NOW() WHERE id = $1", [orderId]).catch(() => {});
      if (request.bank === 'tbc') await db.query(`UPDATE orders SET tbc_terminal = TRUE,
        tbc_sync_pending = TRUE, tbc_next_poll_at = NOW() WHERE id = $1`, [orderId]).catch(() => {});
      if (request.bank === 'credo') await db.query(`UPDATE orders SET credo_terminal = TRUE,
        credo_sync_pending = TRUE, credo_next_poll_at = NOW() WHERE id = $1`, [orderId]).catch(() => {});
      throw providerError;
    }

    if (request.bank === 'credo') {
      try {
        const result = await db.query("SELECT * FROM orders WHERE id = $1 AND bank = 'credo'", [orderId]);
        const recordId = await syncCredoAdmin(result.rows[0]);
        await db.query('UPDATE orders SET airtable_record_id = $1, credo_sync_pending = FALSE WHERE id = $2', [recordId, orderId]);
      } catch (error) {
        await db.query("UPDATE orders SET credo_sync_pending = TRUE, credo_next_poll_at = NOW() + INTERVAL '1 minute' WHERE id = $1", [orderId]);
        console.error('Credo initial dashboard sync queued for retry:', error.message);
      }
    }

    if (request.bank !== 'tbc' && request.bank !== 'credo' && request.bank !== 'bog') try {
      const airtableRecordId = await createAirtableOrder({ ...request, orderId, items, totalMinor, status: 'redirected' });
      if (airtableRecordId) await db.query('UPDATE orders SET airtable_record_id = $1 WHERE id = $2', [airtableRecordId, orderId]);
    } catch (syncError) {
      console.error('Airtable installment sync failed:', syncError.message);
    }
    res.status(201).json({ orderId, providerOrderId: application.providerOrderId, status: 'redirected', redirectUrl: application.redirectUrl });
  } catch (error) { next(error); }
});


app.post('/api/webhooks/:bank', async (req, res, next) => {
  try {
    const provider = providerFor(req.params.bank);
    if (!provider.verifyWebhook(req)) return res.sendStatus(401);
    const event = provider.parseWebhook(req.body);
    const result = await db.query('UPDATE orders SET status = $1, updated_at = NOW() WHERE provider_order_id = $2 AND status IN (\'pending\', \'redirected\') RETURNING id, airtable_record_id', [event.status, event.providerOrderId]);
    if (result.rowCount) {
      await db.query('INSERT INTO order_events (order_id, source, event_type, payload) VALUES ($1, $2, $3, $4)', [result.rows[0].id, req.params.bank, event.status, JSON.stringify(req.body)]);
      // BOG status and its durable dashboard revision change in the same UPDATE.
      if (req.params.bank === 'keepz') await updateAirtableOrder(result.rows[0].airtable_record_id, event.status);
    }
    res.sendStatus(200); // idempotent: duplicate callbacks do not create a second order
  } catch (error) { next(error); }
});


function sha256(value) {
  return crypto.createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex');
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length) return forwarded.split(',')[0].trim();
  if (Array.isArray(forwarded) && forwarded[0]) return forwarded[0].split(',')[0].trim();
  return req.headers['x-real-ip'] || req.socket?.remoteAddress || undefined;
}

function getCustomerNameParts(customer = {}) {
  const fullName = customer.name || customer.fullName || '';
  const parts = String(fullName).trim().split(/\s+/).filter(Boolean);
  return {
    firstName: customer.firstName || parts[0],
    lastName: customer.lastName || parts.slice(1).join(' ') || undefined
  };
}

// Metadata travels outside the order body so retry keys never depend on cookies.
function metaAllowed(req) {
  return req.headers['x-aeris-marketing'] === 'yes' &&
    config.allowedOrigins.includes(req.headers.origin) &&
    ['https://aeris.ge', 'https://www.aeris.ge'].includes(req.headers.origin);
}

// This endpoint cannot accept an order, customer details or a client-supplied event name.
const checkoutSchema = z.object({
  id: z.string().uuid(),
  items: z.array(z.object({
    variantId: z.string().regex(/^\d{1,20}$/),
    quantity: z.number().int().min(1).max(20),
    lineMinor: z.number().int().min(0).max(10000000)
  }).strict()).min(1).max(20)
}).strict();
const checkoutRequests = new Map();
let windowStart = Date.now();
app.post('/api/events/cod-start', (req, res) => {
  if (!metaAllowed(req)) return res.sendStatus(403);
  if (Date.now() - windowStart >= 60000) {
    checkoutRequests.clear();
    windowStart = Date.now();
  }
  const ip = getClientIp(req);
  const count = checkoutRequests.get(ip) || 0;
  if (count >= 12 || checkoutRequests.size >= 2000) return res.sendStatus(429);
  checkoutRequests.set(ip, count + 1);
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) return res.sendStatus(400);
  const { id, items } = parsed.data;
  const totalMinor = items.reduce((sum, item) => sum + item.lineMinor, 0);
  sendMetaEvent(req, { checkoutId: id, items, totalMinor }).catch(() => {
    console.error('Meta CAPI InitiateCheckout delivery failed');
  });
  return res.sendStatus(202);
});

async function sendMetaEvent(req, { orderId, checkoutId, items, totalMinor, customer }) {
  if (!metaAllowed(req)) return;
  const accessToken = process.env.META_CAPI_ACCESS_TOKEN;
  const pixelId = process.env.META_PIXEL_ID || '921615717643409';
  if (!accessToken || !pixelId) {
    console.warn('Meta CAPI unavailable: configuration missing');
    return;
  }

  const { firstName, lastName } = getCustomerNameParts(customer);
  const phone = customer?.phone ? String(customer.phone).replace(/\D/g, '') : '';
  const userData = {
    client_ip_address: getClientIp(req),
    client_user_agent: req.headers['user-agent']
  };
  const fbp = req.headers['x-aeris-fbp'];
  const fbc = req.headers['x-aeris-fbc'];
  if (/^fb\.\d{1,3}\.\d{13}\.\d{1,24}$/.test(fbp)) userData.fbp = fbp;
  if (/^fb\.\d{1,3}\.\d{13}\.[A-Za-z0-9_.-]{1,500}$/.test(fbc)) userData.fbc = fbc;
  const path = req.headers['x-aeris-page'] || '';
  const page = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:products\/[a-z0-9_-]+|cart)\/?$/i.test(path)
    ? path : '/';
  if (phone) userData.ph = [sha256(phone)];
  if (firstName) userData.fn = [sha256(firstName)];
  if (lastName) userData.ln = [sha256(lastName)];

  const event = {
    event_name: orderId ? 'Purchase' : 'InitiateCheckout',
    event_time: Math.floor(Date.now() / 1000),
    event_id: orderId || 'cod-start-' + checkoutId,
    action_source: 'website',
    event_source_url: req.headers.origin + page,
    user_data: userData,
    custom_data: {
      currency: 'GEL',
      value: Number((totalMinor / 100).toFixed(2)),
      content_type: 'product',
      content_ids: items.map(item => String(item.variantId).split('/').pop()),
      contents: items.map((item) => ({
        id: String(item.variantId).split('/').pop(),
        quantity: item.quantity,
        item_price: Number(((item.unitMinor ?? item.lineMinor / item.quantity) / 100).toFixed(2))
      }))
    }
  };

  const body = { data: [event] };
  if (process.env.META_CAPI_TEST_EVENT_CODE) body.test_event_code = process.env.META_CAPI_TEST_EVENT_CODE;

  const response = await fetch('https://graph.facebook.com/v23.0/' + pixelId + '/events?access_token=' + encodeURIComponent(accessToken), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000)
  });

  if (!response.ok || (await response.json()).events_received !== 1)
    throw new Error('Unconfirmed Meta event');
  // Keep the receipt observable without logging the payload, order ID or identifiers.
  console.info('Meta CAPI accepted', event.event_name, page.includes('/products/') ? 'product' : page.endsWith('/cart') ? 'cart' : 'website');
}

app.use((error, _req, res, _next) => {
  const status = error instanceof z.ZodError ? 400 : error.statusCode || 500;
  if (status >= 500) console.error(error.message);
  res.status(status).json({ error: status === 500 ? 'Internal server error' : error.message });
});


async function start() {
  // Safe to run on every deploy: every statement is idempotent.
  await db.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id UUID PRIMARY KEY,
      bank TEXT NOT NULL CHECK (bank IN ('tbc', 'bog', 'credo', 'keepz', 'transfer', 'cod')),
      status TEXT NOT NULL CHECK (status IN ('pending', 'verification_required', 'redirected', 'approved', 'declined', 'failed', 'cancelled')),
      currency CHAR(3) NOT NULL DEFAULT 'GEL',
      total_minor INTEGER NOT NULL CHECK (total_minor > 0),
      items JSONB NOT NULL,
      customer JSONB NOT NULL,
      provider_order_id TEXT UNIQUE,
      airtable_record_id TEXT,
      shopify_order_id TEXT UNIQUE,
      shopify_order_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS order_events (
      id BIGSERIAL PRIMARY KEY,
      order_id UUID NOT NULL REFERENCES orders(id),
      source TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS orders_provider_order_id_idx ON orders(provider_order_id);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS airtable_record_id TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS shopify_order_id TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS shopify_order_name TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS orders_shopify_order_id_idx ON orders(shopify_order_id) WHERE shopify_order_id IS NOT NULL;
    ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_bank_check;
    ALTER TABLE orders ADD CONSTRAINT orders_bank_check CHECK (bank IN ('tbc', 'bog', 'credo', 'keepz', 'transfer', 'cod'));
    ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
    ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('pending', 'verification_required', 'redirected', 'approved', 'declined', 'failed', 'cancelled'));
  `);
  await initializeTbcSchema(db);
  await initializeCredoSchema(db);
  await initializeReliability(db);
  startTbcWorker({ db });
  startCredoWorker({ db });
  startAdminRetryWorker(db, createReliableAdminSync());
  app.listen(config.port, () => console.log(`Listening on ${config.port}`));
}


start().catch((error) => {
  console.error('Database initialization failed:', error.message);
  process.exit(1);
});
