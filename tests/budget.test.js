'use strict';
// The money steps of an order: the plant prepares, Finance decides, and purchase orders follow the approved budget.
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');

let app, db, kin, product, customer, suppliers;
const as = {};
test.before(async () => {
  app = await start();
  db = app.db;
  for (const n of ['md', 'finance', 'plant', 'lubumbashi', 'quality', 'sales', 'buyer']) as[n] = await app.signIn(n);
  kin = db.val("SELECT id FROM sites WHERE code='KIN'");
  product = db.val("SELECT id FROM items WHERE code='RFN500'");
  customer = db.val('SELECT MIN(id) FROM customers');
  suppliers = db.all('SELECT id FROM suppliers ORDER BY id LIMIT 2').map(s => s.id);
  db.run('UPDATE customers SET credit_limit = 99999999999999');
});
test.after(() => app?.stop());

const val = (sql, ...p) => db.val(sql, ...p);
const ok = (r, what = '') => { assert.ok(r.status < 300, `${what} ${r.status} ${r.error?.message || ''}`); return r.data; };
const stage = async (who, id, key) => ok(await as[who].get(`/api/orders/${id}/lifecycle`)).stations.find(s => s.key === key);

/** An assigned order whose stock has been counted, with draft requests for what is short. */
async function prepared(qty = 50000) {
  const id = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty }] })).id;
  ok(await as.md.act('sales_orders', id, 'assign', { site_id: kin }));
  const counts = {};
  for (const item of ['RFN500', 'FNC', 'FNS', 'FNB', 'FNK', 'FNL']) {
    const item_id = val('SELECT id FROM items WHERE code=?', item);
    counts[item_id] = val("SELECT COALESCE(SUM(qty),0) FROM lots WHERE item_id=? AND site_id=? AND status='available'", item_id, kin);
  }
  ok(await as.plant.post(`/api/orders/${id}/stock-check`, { counts }));
  const requests = ok(await as.plant.post(`/api/orders/${id}/requisitions`)).created;
  for (const r of requests) {
    const item = val('SELECT item_id FROM requests WHERE id=?', r);
    ok(await as.plant.act('requests', r, 'quote', { supplier_id: suppliers[0], unit_price: val('SELECT std_cost FROM items WHERE id=?', item) / 100 }));
  }
  return { id, requests };
}

test('Finance can reject the budget with a reason, and the plant prepares a new one', async () => {
  const { id, requests } = await prepared();
  ok(await as.plant.post(`/api/orders/${id}/budget/submit`, {}));
  assert.equal((await stage('md', id, 'budget')).state, 'awaiting_approval');
  assert.equal((await as.finance.post(`/api/orders/${id}/budget/decide`, { decision: 'rejected' })).status, 400, 'a rejection needs a note');
  assert.equal((await as.finance.post(`/api/orders/${id}/budget/decide`, { decision: 'maybe' })).status, 400);
  assert.equal((await as.quality.post(`/api/orders/${id}/budget/decide`, { decision: 'approved' })).status, 403);
  ok(await as.finance.post(`/api/orders/${id}/budget/decide`, { decision: 'rejected', note: 'Bottles are too dear this month' }));
  assert.deepEqual(requests.map(r => val('SELECT status FROM requests WHERE id=?', r)), ['rejected', 'rejected', 'rejected']);
  const budget = await stage('md', id, 'budget');
  assert.equal(budget.state, 'on_hold');
  assert.equal(budget.look, 'problem');
  assert.match(budget.sentence, /Finance said no.*Bottles are too dear this month/);
  assert.equal((await as.finance.post(`/api/orders/${id}/budget/decide`, { decision: 'approved' })).status, 409, 'nothing is waiting any more');
  // The plant starts again from the same shortage.
  const again = ok(await as.plant.post(`/api/orders/${id}/requisitions`)).created;
  assert.equal(again.length, 3);
  for (const r of again) ok(await as.plant.act('requests', r, 'quote', { supplier_id: suppliers[0], unit_price: 1 }));
  ok(await as.plant.post(`/api/orders/${id}/budget/submit`, {}));
  ok(await as.finance.post(`/api/orders/${id}/budget/decide`, { decision: 'approved' }));
  assert.equal((await stage('md', id, 'budget')).state, 'done');
  assert.equal(val("SELECT COUNT(*) FROM approvals WHERE entity='requests' AND status='approved' AND decided_by=(SELECT id FROM users WHERE email='finance@brimworks.internal')"), 3);
});

test('a request cannot be sent without a chosen quote, and the plant cannot decide its own money', async () => {
  const id = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 50000 }] })).id;
  ok(await as.md.act('sales_orders', id, 'assign', { site_id: kin }));
  const counts = {};
  for (const item of ['RFN500', 'FNC', 'FNS', 'FNB', 'FNK', 'FNL']) {
    const item_id = val('SELECT id FROM items WHERE code=?', item);
    counts[item_id] = val("SELECT COALESCE(SUM(qty),0) FROM lots WHERE item_id=? AND site_id=? AND status='available'", item_id, kin);
  }
  ok(await as.plant.post(`/api/orders/${id}/stock-check`, { counts }));
  ok(await as.plant.post(`/api/orders/${id}/requisitions`));
  const sent = await as.plant.post(`/api/orders/${id}/budget/submit`, {});
  assert.equal(sent.status, 409);
  assert.match(sent.error.message, /quote/i);
  assert.equal(val("SELECT COUNT(*) FROM approvals WHERE sales_order_id=?", id), 0, 'nothing was half-sent');
});

test('a purchase order inside the approved budget is approved at once; a dearer price or another supplier goes back to Finance', async () => {
  const { id, requests } = await prepared();
  // A second quote from another supplier for the bottles, and a dearer one for the labels, are chosen after the money was approved.
  ok(await as.plant.post(`/api/orders/${id}/budget/submit`, {}));
  ok(await as.finance.post(`/api/orders/${id}/budget/decide`, { decision: 'approved' }));
  const byItem = code => requests.find(r => val('SELECT i.code FROM requests r JOIN items i ON i.id=r.item_id WHERE r.id=?', r) === code);
  const bottles = byItem('FNB'), labels = byItem('FNL'), concentrate = byItem('FNC');
  const quote = async (request, supplier, price) => {
    ok(await as.plant.act('requests', request, 'quote', { supplier_id: supplier, unit_price: price }));
    return val('SELECT id FROM request_quotes WHERE request_id=? AND supplier_id=? AND unit_price=?', request, supplier, Math.round(price * 100));
  };
  const cheaperElsewhere = await quote(bottles, suppliers[1], val("SELECT std_cost FROM items WHERE code='FNB'") / 100 / 2);
  const dearer = await quote(labels, suppliers[0], val("SELECT std_cost FROM items WHERE code='FNL'") / 100 * 2);
  ok(await as.plant.act('requests', bottles, 'choose_quote', { quote_id: cheaperElsewhere }), 'choose after approval');
  ok(await as.plant.act('requests', labels, 'choose_quote', { quote_id: dearer }), 'choose after approval');
  assert.equal(val('SELECT status FROM requests WHERE id=?', bottles), 'approved', 'choosing another quote does not undo the approval');
  assert.equal(val("SELECT status FROM approvals WHERE entity='requests' AND entity_id=? ORDER BY id DESC", bottles), 'approved');

  assert.equal((await as.quality.post(`/api/orders/${id}/purchase-orders`, {})).status, 403);
  const made = ok(await as.plant.post(`/api/orders/${id}/purchase-orders`, {})).created;
  const state = request => made.find(m => m.request_id === request).status;
  assert.equal(state(concentrate), 'approved', 'same supplier, same price: covered by the budget');
  assert.equal(state(labels), 'pending_approval', 'dearer than approved');
  assert.equal(state(bottles), 'pending_approval', 'another supplier');
  assert.deepEqual(ok(await as.plant.post(`/api/orders/${id}/purchase-orders`, {})).created, [], 'double submit');
  assert.equal(val("SELECT COUNT(*) FROM audit_log WHERE action='covered_by_budget' AND entity_id=?", made.find(m => m.request_id === concentrate).purchase_order_id), 1);
  assert.equal((await stage('md', id, 'purchasing')).state, 'awaiting_approval');
  assert.match((await stage('md', id, 'purchasing')).sentence, /Finance Head.*must approve a purchase/);

  // The plant cannot approve its own purchase; Finance can.
  const approval = val("SELECT id FROM approvals WHERE entity='purchase_orders' AND entity_id=? AND status='pending'", made.find(m => m.request_id === labels).purchase_order_id);
  assert.equal((await as.plant.post('/api/approvals/' + approval, { decision: 'approved' })).status, 403);
  ok(await as.finance.post('/api/approvals/' + approval, { decision: 'approved' }));
  assert.equal(val('SELECT status FROM purchase_orders WHERE id=?', made.find(m => m.request_id === labels).purchase_order_id), 'approved');
  // A purchase that is not approved cannot be received.
  assert.equal((await as.plant.act('purchase_orders', made.find(m => m.request_id === bottles).purchase_order_id, 'receive', {})).status, 409);
});

test('the plant works its own orders but cannot reprice, confirm or cancel them, or touch the other plant\'s order', async () => {
  const id = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 100 }] })).id;
  ok(await as.md.act('sales_orders', id, 'assign', { site_id: kin }));
  const order = ok(await as.plant.get(`/api/r/sales_orders/${id}`));
  assert.equal((await as.plant.patch(`/api/r/sales_orders/${id}`, { version: order.record.version, lines: [{ item_id: product, qty: 100, unit_price: 1 }] })).status, 403, 'no price change');
  assert.equal((await as.plant.act('sales_orders', id, 'cancel', {})).status, 403);
  const draft = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 100 }] })).id;
  assert.equal((await as.plant.act('sales_orders', draft, 'confirm', {})).status, 403);
  assert.equal((await as.plant.act('sales_orders', draft, 'assign', { site_id: kin })).status, 403);
  // The other plant sees nothing of this order.
  for (const path of ['lifecycle', 'costs', 'requirements', 'plant-options']) assert.equal((await as.lubumbashi.get(`/api/orders/${id}/${path}`)).status, 404, path);
  for (const path of ['stock-check', 'requisitions', 'budget/submit', 'purchase-orders']) assert.equal((await as.lubumbashi.post(`/api/orders/${id}/${path}`, { counts: {} })).status, 404, path);
  assert.equal((await as.lubumbashi.act('sales_orders', id, 'allocate', {})).status, 404);
});
