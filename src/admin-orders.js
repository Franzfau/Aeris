import { createHash, timingSafeEqual } from 'node:crypto';
import { tbcStatusFields } from './tbc-status.js';

// Random 256-bit service credential, stored only as a secret on the admin
// Worker. This verifier grants access only to the read-only dashboard view.
const verifier = Buffer.from('acc40f1daae82fede3e1c84726dc7a8a940817a56ec9b3fb3b49d842cf59daa7', 'hex');
const providers = { tbc: 'თიბისი', bog: 'საქართველოს ბანკი', credo: 'კრედო', keepz: 'ნაწილ-ნაწილ' };
function installmentStatus(row) {
  if (!providers[row.bank]) return;
  if (row.bank === 'tbc') return tbcStatusFields(row.status)['განვადების სტატუსი'];
  if (['declined','cancelled','failed'].includes(row.status)) return 'უარყოფილია';
  if (row.bank === 'credo') {
    if ([5,12].includes(row.credo_bank_status)) return 'დამტკიცებულია';
    return row.credo_bank_status == null || [10,11].includes(row.credo_bank_status) ? 'მომხმარებელი ავსებს' : 'განხილვაშია';
  }
  return row.status === 'approved' ? 'დამტკიცებულია' : 'განხილვაშია';
}

function displayLink(value) {
  try {
    const u = new URL(value);
    if (u.protocol === 'https:' && !u.username && !u.password) return u.href;
  } catch { /* older products without URLs */ }
}

export function dashboardOrder(row) {
  const customer = row.customer || {};
  const products = (Array.isArray(row.items) ? row.items : []).map(item => {
    const name = String(item?.title || 'პროდუქტი');
    const quantity = Number(item?.quantity) || 1;
    const price = (Number(item?.lineMinor) || 0) / 100;
    return { name, quantity, price, color: 'ink', detail: name + ' × ' + quantity + ' — ' + price.toFixed(2) + ' GEL',
      link: displayLink(item?.productUrl || item?.onlineStoreUrl || item?.url) };
  });
  return {
    id: 'db-' + row.id, recordId: row.airtable_record_id || undefined,
    orderNumber: row.shopify_order_name || (row.bank.toUpperCase() + '-' + row.id),
    createdAt: row.created_at, customer: String(customer.name || 'მომხმარებელი'),
    phone: String(customer.phone || ''), city: String(customer.city || 'საქართველო'),
    address: String(customer.address || ''), total: row.total_minor / 100,
    products, items: products.reduce((sum, item) => sum + item.quantity, 0),
    paymentMethod: row.bank === 'cod' ? 'კურიერთან' : row.bank === 'transfer' ? 'საბანკო გადარიცხვა' : 'განვადება',
    installmentProvider: providers[row.bank], installmentStatus: installmentStatus(row)
  };
}

export function adminOrders(db, digest = verifier) {
  return async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const token = /^Bearer ([0-9a-f]{64})$/.exec(req.get('authorization') || '')?.[1];
    if (!token || !timingSafeEqual(createHash('sha256').update(token).digest(), digest)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    try {
      // Exclude abandoned/failed checkout attempts without an attached order.
      // Applications are displayed separately, regardless of bank outcome.
      const { rows } = await db.query(`
        SELECT id, bank, status, total_minor, items, customer, created_at,
               airtable_record_id, shopify_order_name, credo_bank_status
        FROM orders
        WHERE (bank IN ('cod','transfer') AND shopify_order_name IS NOT NULL)
           OR (bank IN ('tbc','bog','credo','keepz') AND
                (provider_order_id IS NOT NULL OR airtable_record_id IS NOT NULL
                 OR status IN ('redirected','verification_required','approved','declined','cancelled')))
        ORDER BY created_at DESC, id DESC`);
      return res.json({ orders: rows.map(dashboardOrder) });
    } catch {
      return res.status(503).json({ error: 'orders_unavailable' });
    }
  };
}
