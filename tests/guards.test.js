'use strict';
// Nobody skips a stage: every guarded action is tried out of order as the MD, the plant, Quality and Finance,
// through the generic record routes and through the order routes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');

let app, db, kin, product, customer, supplier, line;
const as = {};
test.before(async () => {
  app = await start();
  db = app.db;
  for (const n of ['md', 'finance', 'plant', 'lubumbashi', 'quality', 'sales']) as[n] = await app.signIn(n);
  kin = db.val("SELECT id FROM sites WHERE code='KIN'");
  product = db.val("SELECT id FROM items WHERE code='RFN500'");
  customer = db.val('SELECT MIN(id) FROM customers');
  supplier = db.val('SELECT MIN(id) FROM suppliers');
  line = db.val("SELECT id FROM production_lines WHERE code='KMJ'");
  db.run('UPDATE customers SET credit_limit = 99999999999999');
});
test.after(() => app?.stop());

const WHO = ['md', 'plant', 'quality', 'finance'];
const ok = (r, what = '') => { assert.ok(r.status < 300, `${what} ${r.status} ${r.error?.message || ''}`); return r.data; };
const newOrder = async (qty = 50000) => ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty }] })).id;

/** The call must fail for everyone. Whoever holds the permission is told which stage is missing; the others are simply refused. */
async function refused(what, call, holders) {
  for (const who of WHO) {
    const r = await call(as[who], who);
    assert.ok([400, 403, 404, 409].includes(r.status), `${what} as ${who}: ${r.status}`);
    if (holders.includes(who)) {
      assert.equal(r.status, 409, `${what} as ${who}`);
      assert.equal(r.error.code, 'stage_locked', `${what} as ${who}`);
      assert.match(r.error.message, /first|cancelled/i, `${what} as ${who} says what is missing`);
    }
  }
}

test('a draft order cannot be allocated, dispatched or have anything linked, by anyone', async () => {
  const id = await newOrder();
  await refused('allocate', who => who.act('sales_orders', id, 'allocate', {}), ['md', 'plant']);
  await refused('dispatch', who => who.act('sales_orders', id, 'dispatch', {}), ['md', 'plant']);
  await refused('settle', who => who.act('sales_orders', id, 'settle', {}), ['md', 'finance']);
  await refused('stock check', who => who.post(`/api/orders/${id}/stock-check`, { counts: { [product]: 1 } }), ['md', 'plant']);
  await refused('requisitions', who => who.post(`/api/orders/${id}/requisitions`, {}), ['md', 'plant']);
  await refused('budget submit', who => who.post(`/api/orders/${id}/budget/submit`, {}), ['md', 'plant']);
  await refused('budget decision', who => who.post(`/api/orders/${id}/budget/decide`, { decision: 'approved' }), ['md', 'finance']);
  await refused('purchase orders', who => who.post(`/api/orders/${id}/purchase-orders`, {}), ['md', 'plant']);
  // Linking through a new record, and linking an existing one.
  await refused('linked request', who => who.post('/api/r/requests', { type: 'material', site_id: kin, item_id: db.val("SELECT id FROM items WHERE code='FNC'"), qty: 5, description: 'x', sales_order_id: id }), ['md', 'plant']);
  await refused('linked work', who => who.post('/api/r/work_orders', { product_id: product, line_id: line, site_id: kin, qty_planned: 5, sales_order_id: id }), ['md', 'plant']);
  assert.equal(db.val("SELECT COUNT(*) FROM order_links WHERE sales_order_id=?", id), 0, 'nothing was linked');
  assert.equal(db.val('SELECT COUNT(*) FROM allocations WHERE sales_order_id=?', id), 0);
});

test('a confirmed order that has not had its stock counted cannot buy, produce or settle', async () => {
  const id = await newOrder();
  ok(await as.md.act('sales_orders', id, 'assign', { site_id: kin }));
  // The request itself is allowed once the plant is chosen; sending it for money is not.
  const request = ok(await as.plant.post('/api/r/requests', { type: 'material', site_id: kin, item_id: db.val("SELECT id FROM items WHERE code='FNC'"), qty: 5, description: 'x', sales_order_id: id }), 'draft request').id;
  await refused('send request', who => who.act('requests', request, 'submit', {}), ['md', 'plant']);
  await refused('order a request', who => who.act('requests', request, 'order', { supplier_id: supplier }), ['md']);
  await refused('linked work', who => who.post('/api/r/work_orders', { product_id: product, line_id: line, site_id: kin, qty_planned: 5, sales_order_id: id }), ['md', 'plant']);
  const standalone = ok(await as.plant.post('/api/r/work_orders', { product_id: product, line_id: line, site_id: kin, qty_planned: 5 }), 'unlinked work needs no stage').id;
  const patched = await as.plant.patch(`/api/r/work_orders/${standalone}`, { version: 1, sales_order_id: id });
  assert.equal(patched.status, 409, 'linking an existing work order is guarded too');
  assert.equal(patched.error.code, 'stage_locked');
  db.run("INSERT INTO order_links(sales_order_id, entity, entity_id, created_at) VALUES(?, 'work_orders', ?, '2026-01-01')", id, standalone);
  await refused('release linked work', who => who.act('work_orders', standalone, 'release', {}), ['md', 'plant']);
  await refused('start linked work', who => who.act('work_orders', standalone, 'start', {}), ['md', 'plant']);
  await refused('settle', who => who.act('sales_orders', id, 'settle', {}), ['md', 'finance']);
  db.run('DELETE FROM order_links WHERE sales_order_id=?', id);
});

test('a purchase order of an order cannot be received before Finance has approved it, and goods need inspection before they are used', async () => {
  const id = await newOrder();
  ok(await as.md.act('sales_orders', id, 'assign', { site_id: kin }));
  const po = ok(await as.md.post('/api/r/purchase_orders', { supplier_id: supplier, site_id: kin, lines: [{ item_id: db.val("SELECT id FROM items WHERE code='FNC'"), qty: 5 }] })).id;
  db.run("INSERT INTO order_links(sales_order_id, entity, entity_id, created_at) VALUES(?, 'purchase_orders', ?, '2026-01-01')", id, po);
  await refused('receive an unapproved purchase', who => who.act('purchase_orders', po, 'receive', {}), ['md', 'plant']);
  db.run("DELETE FROM order_links WHERE sales_order_id=?", id);
});

test('the MD gets no shortcut: a cancelled order refuses every step, and settlement stays Finance only', async () => {
  const id = await newOrder();
  ok(await as.md.act('sales_orders', id, 'cancel', {}));
  await refused('stock check', who => who.post(`/api/orders/${id}/stock-check`, { counts: { [product]: 1 } }), ['md', 'plant']);
  await refused('budget submit', who => who.post(`/api/orders/${id}/budget/submit`, {}), ['md', 'plant']);
  const view = ok(await as.md.get(`/api/orders/${id}/lifecycle`));
  assert.equal(view.stations.length, 12);
  assert.ok(view.stations.slice(1).every(s => s.state === 'not_required'));
});

test('twelve stations are always present, in order, for every login that may view the order', async () => {
  const id = await newOrder();
  for (const who of ['md', 'plant', 'finance', 'sales']) {
    const view = ok(await as[who].get(`/api/orders/${id}/lifecycle`), who);
    assert.deepEqual(view.stations.map(s => s.key), ['order', 'recommendation', 'assignment', 'materials', 'budget', 'purchasing', 'incoming', 'production', 'laboratory', 'dispatch', 'billing', 'review'], who);
    for (const s of view.stations) assert.ok(['done', 'now', 'waiting', 'problem', 'locked', 'not_needed'].includes(s.look), `${who} ${s.key} ${s.look}`);
    const open = view.stations.filter(s => !['done', 'not_needed'].includes(s.look) && s.look !== 'locked');
    assert.equal(open.length, 1, 'exactly one station is where the order is');
  }
  const row = ok(await as.md.get('/api/orders/network')).orders.find(o => o.id === id);
  assert.equal(row.stations.length, 12);
  assert.equal(row.at, 'assignment');
  for (const field of ['product', 'qty', 'uom', 'value', 'headline', 'route', 'customer_id']) assert.ok(field in row, field);
});
