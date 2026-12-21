'use strict';
// The whole nectar story in the order the business runs it, one actor at a time, with the books checked after every step.
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, approveFreight } = require('./helpers');

let app, db;
const as = {};
test.before(async () => {
  app = await start();
  db = app.db;
  for (const n of ['md', 'finance', 'plant', 'lubumbashi', 'quality', 'sales', 'buyer']) as[n] = await app.signIn(n);
});
test.after(() => app?.stop());

const val = (sql, ...p) => db.val(sql, ...p);
const ok = (r, what = '') => { assert.ok(r.status < 300, `${what} ${r.status} ${r.error?.message || ''}`); return r.data; };
const code = item => val('SELECT id FROM items WHERE code=?', item);
const balanced = what => {
  assert.equal(val('SELECT COALESCE(SUM(debit)-SUM(credit),0) FROM journal_lines'), 0, `ledger balances ${what}`);
  assert.equal(val('SELECT COUNT(*) FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING SUM(debit)<>SUM(credit))'), 0, `every journal balances ${what}`);
  assert.equal(val('SELECT COUNT(*) FROM lots l WHERE ABS(l.qty-(SELECT COALESCE(SUM(qty),0) FROM stock_moves m WHERE m.lot_id=l.id))>0.01'), 0, `stock follows movements ${what}`);
};
const lifecycle = async (who, id) => ok(await who.get(`/api/orders/${id}/lifecycle`), 'lifecycle');
// The order page, the list and the guard must always agree on where the order is.
const at = async (who, id) => {
  const key = (await lifecycle(who, id)).stations.find(s => s.look !== 'done' && s.look !== 'not_needed')?.key || null;
  const row = ok(await who.get('/api/orders/network?closed=1')).orders.find(o => o.id === id);
  assert.equal(row.at, key ?? 'review', 'the list agrees with the page');
  assert.equal(require('../server/stages').stageOf(id), key, 'the guard agrees with the page');
  return key;
};

test('Nectar: 50,000 ordered, 10,000 in stock, 40,000 made, one invoice, settled', async () => {
  const kin = val("SELECT id FROM sites WHERE code='KIN'");
  const product = code('RFN500');
  const customer = val('SELECT MIN(id) FROM customers');
  db.run('UPDATE customers SET credit_limit = 99999999999999 WHERE id = ?', customer);
  const supplier = val('SELECT MIN(id) FROM suppliers');
  assert.equal(val("SELECT SUM(qty) FROM lots WHERE item_id=? AND site_id=? AND status='available'", product, kin), 10000);

  // Sales: the order is placed and waits for a plant.
  const order = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 50000 }] })).id;
  assert.equal(await at(as.md, order), 'assignment');
  assert.equal((await lifecycle(as.md, order)).stations.length, 12);
  balanced('after the order');

  // Out of order: nothing after the plant choice works yet.
  for (const [who, path] of [['plant', 'stock-check'], ['md', 'stock-check'], ['plant', 'requisitions'], ['plant', 'budget/submit'], ['md', 'budget/submit'],
    ['finance', 'budget/decide'], ['md', 'budget/decide'], ['plant', 'purchase-orders'], ['md', 'purchase-orders']]) {
    const r = await as[who].post(`/api/orders/${order}/${path}`, path === 'budget/decide' ? { decision: 'approved' } : path === 'stock-check' ? { counts: { [product]: 10000 } } : {});
    assert.equal(r.status, 409, `${who} ${path}`);
    assert.equal(r.error.code, 'stage_locked', `${who} ${path}`);
  }

  // The Managing Director assigns Kinshasa; the plant manager is told.
  ok(await as.md.act('sales_orders', order, 'assign', { site_id: kin }), 'assign');
  assert.ok(val("SELECT COUNT(*) FROM notifications WHERE link=?", '#/order/' + order) > 0, 'the plant manager is notified');
  assert.equal(await at(as.md, order), 'materials');
  assert.equal(val('SELECT status FROM sales_orders WHERE id=?', order), 'confirmed');

  // The plant manager counts the stock.
  const plan = ok(await as.plant.get(`/api/orders/${order}/requirements`));
  assert.equal(plan.products[0].to_produce, 40000);
  const counts = {};
  for (const item of ['RFN500', 'FNC', 'FNS', 'FNB', 'FNK', 'FNL']) counts[code(item)] = val("SELECT COALESCE(SUM(qty),0) FROM lots WHERE item_id=? AND site_id=? AND status='available'", code(item), kin);
  ok(await as.plant.post(`/api/orders/${order}/stock-check`, { counts, note: 'Counted on the shelf' }), 'stock check');
  assert.equal(await at(as.md, order), 'budget');
  balanced('after the stock check');
  assert.deepEqual(ok(await as.plant.get(`/api/orders/${order}/requirements`)).materials.filter(m => m.short > 0).map(m => [m.name, m.short]).sort(),
    [['Mangifera indica concentrate, 65 °Brix', 200], ['PET bottle, 500 ml (Mangifera indica)', 8000], ['BOPP label, 500 ml (Mangifera indica)', 2000]].sort());

  // The plant manager prepares the money, quotes it and sends it to Finance.
  const requests = ok(await as.plant.post(`/api/orders/${order}/requisitions`), 'requisitions').created;
  assert.equal(requests.length, 3);
  assert.deepEqual(ok(await as.plant.post(`/api/orders/${order}/requisitions`)).created, [], 'sending twice creates nothing new');
  for (const id of requests) {
    assert.equal(val('SELECT status FROM requests WHERE id=?', id), 'draft');
    const item = val('SELECT item_id FROM requests WHERE id=?', id);
    ok(await as.plant.act('requests', id, 'quote', { supplier_id: supplier, unit_price: val('SELECT std_cost FROM items WHERE id=?', item) / 100 }), 'quote');
    assert.ok(val('SELECT quote_id FROM requests WHERE id=?', id), 'the first quote is chosen');
  }
  assert.equal((await as.finance.act('requests', requests[0], 'submit')).status, 403, 'only the plant sends it');
  const budget = ok(await as.plant.post(`/api/orders/${order}/budget/submit`, {}), 'submit');
  assert.equal(budget.submitted.length, 3);
  assert.deepEqual(ok(await as.plant.post(`/api/orders/${order}/budget/submit`, {})).submitted, [], 'double submit is harmless');
  assert.equal(await at(as.md, order), 'budget');
  assert.equal((await as.plant.post(`/api/orders/${order}/budget/decide`, { decision: 'approved' })).status, 403, 'the plant cannot approve its own request');
  balanced('after the budget was sent');
  ok(await as.finance.post(`/api/orders/${order}/budget/decide`, { decision: 'approved' }), 'approve budget');
  assert.equal(await at(as.md, order), 'purchasing');
  assert.equal((await as.finance.post(`/api/orders/${order}/budget/decide`, { decision: 'approved' })).status, 409, 'already decided');

  // Purchase orders come out of the approved requests, inside the budget they are approved at once.
  const pos = ok(await as.plant.post(`/api/orders/${order}/purchase-orders`, {}), 'purchase orders').created;
  assert.equal(pos.length, 3);
  assert.ok(pos.every(p => p.status === 'approved'));
  assert.deepEqual(ok(await as.plant.post(`/api/orders/${order}/purchase-orders`, {})).created, [], 'double submit is harmless');
  balanced('after the purchase orders');

  // Out of order: production cannot start while the delivery is uninspected.
  const poIds = pos.map(p => p.purchase_order_id);
  for (const id of poIds) ok(await as.plant.act('purchase_orders', id, 'receive', {}), 'receive');
  assert.equal(await at(as.md, order), 'incoming');
  const lineId = val("SELECT id FROM production_lines WHERE code='KMJ'");
  for (const who of ['plant', 'md']) {
    const early = await as[who].post('/api/r/work_orders', { product_id: product, line_id: lineId, qty_planned: 40000, site_id: kin, sales_order_id: order });
    assert.equal(early.status, 409, who);
    assert.equal(early.error.code, 'stage_locked');
  }
  balanced('after receipt');
  const received = db.all("SELECT DISTINCT lot_id FROM stock_moves WHERE ref_type='purchase_orders' AND reason='receipt' AND ref_id IN (" + poIds.join(',') + ')').map(r => r.lot_id);
  for (const lot of received) {
    assert.equal(val('SELECT status FROM lots WHERE id=?', lot), 'quarantine');
    const inspection = ok(await as.quality.post('/api/r/inspections', { lot_id: lot, site_id: kin, appearance: 'pass', quantity_ok: 'pass', certificate_ok: 'pass' }), 'inspect');
    ok(await as.quality.act('inspections', inspection.id, 'release'), 'release');
  }
  assert.equal(await at(as.md, order), 'production');
  balanced('after inspection');

  // Production of the 40,000 that stock does not cover.
  const work = ok(await as.plant.post('/api/r/work_orders', { product_id: product, line_id: lineId, qty_planned: 40000, site_id: kin, sales_order_id: order }), 'work order').id;
  for (const step of ['release', 'start']) ok(await as.plant.act('work_orders', work, step, {}), step);
  ok(await as.plant.act('work_orders', work, 'complete', { qty_good: 40000 }), 'complete');
  assert.equal(await at(as.md, order), 'laboratory');
  const batch = val('SELECT lot_id FROM work_orders WHERE id=?', work);
  assert.equal(val('SELECT status FROM lots WHERE id=?', batch), 'quarantine');
  balanced('after production');
  const spec = db.get('SELECT * FROM specs WHERE product_id=?', product);
  const mid = (a, b) => (a == null ? undefined : Math.round(((a + b) / 2) * 100) / 100);
  const test1 = ok(await as.quality.post('/api/r/inspections', { lot_id: batch, site_id: kin, micro: 'pass', brix: mid(spec.brix_min, spec.brix_max), co2: mid(spec.co2_min, spec.co2_max), ph: mid(spec.ph_min, spec.ph_max), fill_ml: mid(spec.fill_min, spec.fill_max) }), 'batch test');
  ok(await as.quality.act('inspections', test1.id, 'release'), 'release batch');
  assert.equal(await at(as.md, order), 'dispatch');

  // Dispatch: the full 50,000 leaves, one invoice follows.
  ok(await as.plant.act('sales_orders', order, 'allocate', {}), 'allocate');
  assert.equal(val('SELECT SUM(qty) FROM allocations WHERE sales_order_id=?', order), 50000);
  assert.equal((await as.plant.act('sales_orders', order, 'dispatch', {})).status, 409, 'no freight approval yet');
  await approveFreight(as.plant, as.finance, order);
  ok(await as.plant.act('sales_orders', order, 'dispatch', { client_key: 'nectar-1' }), 'dispatch');
  assert.equal(val('SELECT COUNT(*) FROM invoices WHERE sales_order_id=?', order), 1);
  assert.equal(val('SELECT status FROM sales_orders WHERE id=?', order), 'dispatched');
  assert.equal(val('SELECT shipped_qty FROM so_lines WHERE parent_id=?', order), 50000);
  balanced('after dispatch');
  assert.equal((await as.finance.act('sales_orders', order, 'settle', {})).status, 409, 'not settled while the shipment is unconfirmed');
  for (const { id } of db.all('SELECT id FROM dispatches WHERE sales_order_id=?', order)) ok(await as.plant.act('dispatches', id, 'deliver', { delivered_on: new Date().toISOString().slice(0, 10), received_by: 'Receiving desk' }), 'deliver');
  assert.equal(await at(as.md, order), 'billing');
  const invoice = db.get('SELECT * FROM invoices WHERE sales_order_id=?', order);

  // Settlement is refused while money is owed either way.
  assert.equal((await as.finance.act('sales_orders', order, 'settle', {})).status, 409, 'the customer still owes');
  ok(await as.finance.act('invoices', invoice.id, 'receipt', { amount: invoice.total / 100 }), 'customer pays');
  assert.equal(val('SELECT status FROM invoices WHERE id=?', invoice.id), 'paid');
  assert.equal((await as.finance.act('sales_orders', order, 'settle', {})).status, 409, 'the suppliers are still owed');
  balanced('after the customer paid');
  for (const id of poIds) ok(await as.finance.act('purchase_orders', id, 'pay', { amount: val('SELECT received_value FROM purchase_orders WHERE id=?', id) / 100 }), 'pay supplier');
  balanced('after the suppliers were paid');
  assert.equal(await at(as.md, order), 'review');
  assert.equal((await as.plant.act('sales_orders', order, 'settle', {})).status, 403, 'only Finance settles');
  ok(await as.finance.act('sales_orders', order, 'settle', { note: 'Matches the ledger' }), 'settle');
  assert.equal((await as.finance.act('sales_orders', order, 'settle', {})).status, 409, 'settling twice is refused, not repeated');
  assert.equal(await at(as.md, order), null);
  assert.ok(val('SELECT settled_at FROM sales_orders WHERE id=?', order));
  assert.equal(val('SELECT COUNT(*) FROM invoices WHERE sales_order_id=?', order), 1);
  balanced('at the end');
  const costs = ok(await as.md.get(`/api/orders/${order}/costs`));
  assert.equal(costs.reconciliation.difference, 0);
});
