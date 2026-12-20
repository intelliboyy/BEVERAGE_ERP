'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { PASSWORD, clearOrder } = require('./helpers');

const dir = fs.mkdtempSync(path.resolve('.scratch-3105-'));
process.env.ERP_DATA_DIR = dir;
const db = require('../server/db');
const lifecycle = require('../server/lifecycle');
const rbac = require('../server/rbac');
const { today, addDays, nowIso } = require('../server/core');
let md, plant, other, quality, finance, sales, site, customer, product, material, recipe, line, supplier;
const date = today();
const due = addDays(date, 5);

before(() => {
  require('../server/seed').seed({ password: PASSWORD });
  const ctx = key => ({ user: rbac.load(db.get('SELECT * FROM users WHERE email=?', key + '@visio.internal')) });
  [md, plant, other, quality, finance, sales] = ['md', 'plant', 'lubumbashi', 'quality', 'finance', 'sales'].map(ctx);
  site = plant.user.site_id;
  customer = db.insert('customers', { name: 'River Market', city: 'Matadi' });
  supplier = db.insert('suppliers', { name: 'River Supply' });
  product = db.insert('items', { code: 'RV-F', name: 'River Soda', kind: 'finished', uom: 'case' });
  material = db.insert('items', { code: 'RV-M', name: 'River Sugar', kind: 'raw', uom: 'kg' });
  recipe = db.insert('recipe_versions', { product_id: product, version_no: 1, kind: 'standard', status: 'approved', created_at: date });
  db.insert('recipe_version_lines', { recipe_version_id: recipe, component_id: material, qty_per_unit: 1 });
  line = db.insert('production_lines', { code: 'RV-L', name: 'River Line', site_id: site });
});
after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function sale(number, status = 'draft', due_date = due, site_id = site) {
  const id = db.insert('sales_orders', { number, external_ref: number + '-ref', site_id, customer_id: customer, date, due_date, status, total: 10000, created_by: sales.user.id });
  const soLine = db.insert('so_lines', { parent_id: id, item_id: product, qty: 10, unit_price: 1000, gst_rate: 0, amount: 10000, tax: 0 });
  return { id, soLine };
}
const orderLink = (id, entity, entity_id) => db.insert('order_links', { sales_order_id: id, entity, entity_id, created_at: date });
const lot = (code, item_id, qty, status) => db.insert('lots', { code, item_id, qty, status, site_id: site, made_on: date });
const view = (id, ctx = md) => lifecycle.order(ctx, id);
const position = (id, ctx = md, query = {}) => lifecycle.network(ctx, { customer, ...query }).orders.find(row => row.id === id);
const station = (data, key) => data.stations.find(s => s.key === key);

test('follows the order through procurement, production, inspection, shipments, billing, and payment', () => {
  const { id, soLine } = sale('RV-1');
  const at = (key, state) => {
    assert.equal(position(id).at, key, `at ${key}, found ${position(id).at}: ${position(id).headline.sentence}`);
    assert.equal(station(view(id), key).state, state, `${key} is ${state}`);
  };
  assert.equal(view(id).order.reference, 'RV-1-ref');
  assert.equal(view(id).stations.length, 12);
  at('assignment', 'in_progress');
  db.update('sales_orders', id, { status: 'confirmed' });
  at('materials', 'not_started');
  assert.ok(station(view(id), 'materials').next.some(a => a.entity === 'orders' && a.action === 'stock-check'));
  db.insert('stock_checks', { sales_order_id: id, item_id: material, system_qty: 0, counted_qty: 0, by: plant.user.id, at: date });
  at('budget', 'not_started');
  assert.ok(station(view(id), 'budget').next.some(a => a.entity === 'orders' && a.action === 'requisitions'));
  const request = db.insert('requests', { number: 'RV-R', sales_order_id: id, site_id: site, type: 'material', item_id: material, qty: 10, description: 'Sugar', status: 'pending_approval', created_by: plant.user.id, amount: 1000 });
  orderLink(id, 'requests', request);
  const approval = db.insert('approvals', { entity: 'requests', entity_id: request, sales_order_id: id, title: 'Sugar', permission: 'operations.requests.approve',
    requested_by: plant.user.id, role: 'finance_head', kind: 'material_plant', at: date });
  at('budget', 'awaiting_approval');
  assert.equal(position(id, finance).needs_me, true);
  assert.equal(position(id, plant).needs_me, false);
  assert.ok(station(view(id), 'budget').records[0].actions.some(a => a.kind === 'approval' && a.approval_id === approval));
  assert.ok(station(view(id, finance), 'budget').next.some(a => a.entity === 'orders' && a.action === 'budget/decide' && a.prefill.decision === 'approved'));
  db.update('approvals', approval, { status: 'approved', decided_by: finance.user.id, decided_at: date });
  db.update('requests', request, { status: 'approved' });
  at('purchasing', 'in_progress');
  assert.ok(station(view(id), 'purchasing').next.some(a => a.entity === 'orders' && a.action === 'purchase-orders'));
  const po = db.insert('purchase_orders', { number: 'RV-P', site_id: site, supplier_id: supplier, date, expected_date: due, status: 'approved', created_by: md.user.id });
  orderLink(id, 'purchase_orders', po);
  db.update('requests', request, { po_id: po, status: 'ordered' });
  const poLine = db.insert('po_lines', { parent_id: po, item_id: material, qty: 10, unit_price: 100, amount: 1000, tax: 0 });
  at('purchasing', 'in_progress');
  db.update('purchase_orders', po, { status: 'received', received_value: 1000 });
  db.update('po_lines', poLine, { received_qty: 10 });
  const delivered = lot('RV-RAW', material, 10, 'quarantine');
  db.insert('stock_moves', { at: nowIso(), lot_id: delivered, item_id: material, site_id: site, qty: 10, reason: 'receipt', ref_type: 'purchase_orders', ref_id: po });
  at('incoming', 'in_progress');
  assert.ok(station(view(id), 'incoming').next.some(a => a.prefill?.lot_id === delivered));
  db.insert('inspections', { lot_id: delivered, site_id: site, date, result: 'pass', kind: 'incoming', inspector_id: quality.user.id });
  db.update('lots', delivered, { status: 'available' });
  at('production', 'not_started');
  assert.ok(station(view(id), 'production').next.some(a => a.prefill?.qty_planned === 10));
  assert.ok(station(view(id, finance), 'billing').next.some(a => a.prefill?.purchase_order_id === po));
  const wo = db.insert('work_orders', { number: 'RV-W', site_id: site, line_id: line, product_id: product, qty_planned: 10, planned_date: date, planned_end: due });
  orderLink(id, 'work_orders', wo);
  at('production', 'in_progress');
  const stop = db.insert('line_stops', { line_id: line, reason: 'Maintenance', stopped_at: date });
  db.update('work_orders', wo, { status: 'in_progress', recipe_version_id: recipe });
  at('production', 'on_hold');
  db.update('line_stops', stop, { resumed_at: date });
  const batch = lot('RV-B', product, 10, 'quarantine');
  db.update('work_orders', wo, { status: 'completed', lot_id: batch, qty_good: 10, completed_on: date });
  at('laboratory', 'in_progress');
  assert.ok(station(view(id), 'laboratory').next.some(a => a.prefill?.lot_id === batch));
  const inspect = result => db.insert('inspections', { lot_id: batch, site_id: site, date, result, inspector_id: quality.user.id });
  const failed = inspect('fail');
  at('laboratory', 'failed');
  const passed = inspect('pass');
  db.update('lots', batch, { status: 'blocked' });
  at('laboratory', 'blocked');
  db.update('lots', batch, { status: 'available' });
  db.update('inspections', passed, { released_by: quality.user.id });
  at('dispatch', 'not_started');
  const reservation = db.insert('allocations', { sales_order_id: id, lot_id: batch, qty: 10 });
  db.update('sales_orders', id, { status: 'allocated' });
  at('dispatch', 'not_started');
  const ship = (number, qty, status) => {
    const dispatch = db.insert('dispatches', { number, sales_order_id: id, site_id: site, date, status, expected_on: due,
      delivered_on: status === 'delivered' ? date : null });
    db.insert('dispatch_lines', { dispatch_id: dispatch, so_line_id: soLine, lot_id: batch, qty, unit_cost: 100, cost: qty * 100 });
    return dispatch;
  };
  const first = ship('RV-D1', 4, 'delivered');
  db.update('so_lines', soLine, { shipped_qty: 4 });
  db.update('allocations', reservation, { qty: 6 });
  db.update('sales_orders', id, { status: 'part_dispatched' });
  at('dispatch', 'in_progress');
  const partial = view(id);
  assert.deepEqual(partial.order.lines[0], { item_id: product, item: 'River Soda', uom: 'case', qty: 10, reserved: 6, shipped: 4, delivered: 4 });
  assert.match(station(partial, 'dispatch').sentence, /4 of 10.*not yet invoiced/i);
  db.run("DELETE FROM order_links WHERE entity='work_orders' AND entity_id=?", wo);
  assert.ok(view(id).branches.some(b => b.kind === 'production'));
  // Unlinked, the work no longer counts, so the owners sign those two steps instead.
  for (const [stage, who] of [['production', plant], ['laboratory', quality]]) db.insert('order_signoffs', { sales_order_id: id, stage, user_id: who.user.id, result: 'pass', at: date });
  const last = ship('RV-D2', 6, 'delivered');
  db.update('so_lines', soLine, { shipped_qty: 10 });
  db.update('lots', batch, { qty: 0 });
  db.run('DELETE FROM allocations WHERE id=?', reservation);
  db.update('sales_orders', id, { status: 'dispatched' });
  at('billing', 'not_started');
  const invoice = db.insert('invoices', { number: 'RV-I', sales_order_id: id, site_id: site, customer_id: customer, date, due_date: due,
    subtotal: 10000, cgst: 0, sgst: 0, igst: 0, total: 10000 });
  db.run('UPDATE dispatches SET invoice_id=? WHERE id IN (?,?)', invoice, first, last);
  at('billing', 'in_progress');
  assert.equal(position(id, finance).needs_me, true);
  db.update('invoices', invoice, { paid: 5000, status: 'partial', due_date: addDays(date, -1) });
  at('billing', 'delayed');
  db.insert('payments', { number: 'RV-C', direction: 'in', invoice_id: invoice, site_id: site, date, amount: 10000 });
  db.update('invoices', invoice, { paid: 10000, status: 'paid' });
  db.update('purchase_orders', po, { paid: 1000 });
  // Paid in full is not the end: Finance still settles, and until then the order stays open at the final review.
  at('review', 'in_progress');
  assert.equal(position(id).state, 'in_progress');
  db.update('sales_orders', id, { settled_at: nowIso() });
  assert.equal(position(id), undefined);
  assert.equal(position(id, md, { closed: '1' }).at, 'review');
  assert.equal(station(view(id), 'review').state, 'done');
  db.insert('documents', { entity: 'inspections', entity_id: failed, name: 'Readings.pdf', mime: 'application/pdf', size: 10, sha256: 'recorded', revision: 1, at: date, uploaded_by: quality.user.id });
  const complete = view(id);
  assert.equal(complete.branches.filter(b => b.kind === 'shipment').length, 2);
  assert.equal(complete.branches.find(b => b.kind === 'purchase').stops.length, 4);
  assert.equal(complete.branches.find(b => b.kind === 'production').stops.length, 5);
  assert.equal(complete.history.some(h => h.user === finance.user.name && /approved/i.test(h.text)), true);
  assert.equal(complete.documents[0].name, 'Readings.pdf');
});

test('scopes stations, actions and attachments to the viewer and plant', () => {
  const id = db.val("SELECT id FROM sales_orders WHERE number='RV-1'");
  assert.throws(() => view(id, other), { status: 404 });
  assert.throws(() => lifecycle.network(other, { site }), { status: 404 });
  // Quality reads the orders it must sign (steps, product, quantity, batches) but never the prices or costs.
  const readByQuality = view(id, quality);
  assert.equal(readByQuality.order.total, null);
  assert.equal(readByQuality.order.value ?? null, null);
  assert.equal(readByQuality.costs, null);
  assert.equal(station(readByQuality, 'laboratory').visible, true);
  assert.throws(() => view(id, { user: rbac.load(db.get("SELECT * FROM users WHERE email='worker@visio.internal'")) }), { status: 403 });
  const qualityWithOrderView = { user: { ...quality.user, overrides: [...quality.user.overrides, { effect: 'allow', permission: 'sales.sales_orders.view', scope: 'site' }] } };
  assert.equal(station(view(id, qualityWithOrderView), 'laboratory').visible, true);
  assert.equal(view(id, qualityWithOrderView).documents.length, 1);
  // A section the caller may not see keeps its place on the line but shows no words, people or figures.
  assert.deepEqual(station(view(id, sales), 'laboratory'), { key: 'laboratory', label: 'Lab test', state: 'done', visible: false, look: 'done', locked_by: null, sentence: null, holder: null, since: null, signoff: null });
  assert.equal(view(id, sales).documents.length, 0);
  assert.equal(view(id, sales).costs, null);
  assert.equal(station(view(id, plant), 'production').visible, true);
  assert.equal(station(view(id, plant), 'billing').visible, false);
  assert.equal(station(view(id, finance), 'billing').visible, true);
  assert.equal(station(view(id, finance), 'production').visible, false);
});

test('uses a fixed read budget for 200 orders and never writes lifecycle data', t => {
  db.tx(() => {
    for (let i = 0; i < 200; i++) sale('RV-BULK-' + i, 'confirmed');
  });
  const tables = db.all("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'");
  const counts = () => tables.map(({ name }) => db.val('SELECT COUNT(*) FROM "' + name + '"'));
  const beforeRows = counts();
  const beforeChanges = db.val('SELECT total_changes()');
  const original = { all: db.all, get: db.get, val: db.val };
  let reads = 0;
  for (const key of Object.keys(original)) db[key] = (...args) => { reads++; return original[key](...args); };
  try {
    lifecycle.network(plant, { customer: -1 });
    const baseline = reads;
    reads = 0;
    const start = performance.now();
    const result = lifecycle.network(plant, { customer });
    const elapsed = performance.now() - start;
    assert.equal(result.orders.length, 200);
    assert.equal(reads, baseline);
    assert.ok(elapsed < 300);
    t.diagnostic(`200 orders in ${elapsed.toFixed(1)} ms with ${reads} prepared reads`);
    assert.ok(result.orders.every(o => o.stations.length === 12 && o.headline.sentence && o.route.to.name === 'River Market'));
    view(result.orders[0].id);
  } finally {
    Object.assign(db, original);
  }
  assert.deepEqual(counts(), beforeRows);
  assert.equal(db.val('SELECT total_changes()'), beforeChanges);
});

test('follows CRUD allocation, partial dispatch, close short and receipt for a batch without a work order', () => {
  const crud = require('../server/crud');
  const act = (ctx, type, id, action, input = {}) => db.tx(() => {
    const { record } = crud.detail(ctx, type, id);
    return crud.act(ctx, type, id, action, { version: record.version, input });
  });
  const { id } = db.tx(() => crud.create(sales, 'sales_orders', {
    customer_id: customer, site_id: site, date, due_date: due,
    lines: [{ item_id: product, qty: 10, unit_price: 10, gst_rate: 0 }]
  }));
  assert.equal(position(id, sales, { needs_me: '1' }).at, 'assignment');
  assert.ok(station(view(id, sales), 'assignment').next.some(a => a.action === 'assign'));
  act(sales, 'sales_orders', id, 'confirm');
  lot('RV-READY', product, 10, 'available');
  clearOrder(id);
  act(sales, 'sales_orders', id, 'allocate');
  const allocation = db.get('SELECT * FROM allocations WHERE sales_order_id=?', id);
  const freight = require('../server/freight');
  const estimate = freight.quote(plant, db.get('SELECT * FROM sales_orders WHERE id=?', id), { qty: 4 });
  freight.review(plant, estimate.id, {}, true);
  assert.ok(view(id, finance).stations.find(s => s.key === 'dispatch').next.some(a => a.label === 'Decide the freight'), 'Finance is shown the freight to decide');
  freight.review(finance, estimate.id, { decision: 'approved', note: 'Agreed' }, false);
  const shipped = act(md, 'sales_orders', id, 'dispatch', { quantities: { [allocation.id]: 4 }, client_key: 'rv-close-short' });
  assert.equal(shipped.invoice_id, undefined);
  assert.equal(position(id).at, 'dispatch');
  const partial = view(id);
  assert.equal(partial.branches.find(b => b.kind === 'production').label, 'RV-READY');
  assert.equal(partial.branches.find(b => b.kind === 'shipment').stops.at(-1).state, 'not_started');
  const { invoice_id } = act(md, 'sales_orders', id, 'close_short', { reason: 'Buyer accepted a short shipment' });
  assert.equal(db.val('SELECT qty FROM invoice_lines WHERE invoice_id=?', invoice_id), 4);
  assert.equal(view(id).order.lines[0].reserved, 0);
  // The shipment has to be confirmed as received before billing and payment are the next step.
  assert.equal(position(id).at, 'dispatch');
  for (const { id: dispatch } of db.all('SELECT id FROM dispatches WHERE sales_order_id=?', id)) act(md, 'dispatches', dispatch, 'deliver', { delivered_on: date, received_by: 'Receiving desk' });
  const payment = position(id, finance, { needs_me: '1' });
  assert.equal(payment.at, 'billing');
  assert.equal(position(id, sales, { needs_me: '1' }), undefined);
  act(finance, 'invoices', invoice_id, 'receipt', { amount: db.val('SELECT total FROM invoices WHERE id=?', invoice_id) / 100 });
  assert.equal(position(id, finance, { needs_me: '1' }).at, 'review');
  act(finance, 'sales_orders', id, 'settle', { note: 'Checked against the ledger' });
  assert.equal(position(id, finance, { closed: '1' }).at, 'review');
  assert.equal(position(id, finance), undefined, 'a settled order leaves the open list');
  assert.ok(view(id).history.some(h => h.user === md.user.name && /closed short/i.test(h.text)));
});

function madeBatch(code, qty, status = 'available', recipe_version_id = recipe) {
  const batch = lot(code, product, qty, status);
  const wo = db.insert('work_orders', { number: code + '-W', site_id: site, line_id: line, product_id: product, qty_planned: qty, qty_good: qty,
    planned_date: date, planned_end: due, status: 'completed', recipe_version_id, lot_id: batch, completed_on: date });
  return { batch, wo };
}

test('shows only the share of a shared batch that belongs to each order', () => {
  const first = sale('RV-SH1', 'allocated');
  const second = sale('RV-SH2', 'allocated');
  const third = sale('RV-SH3', 'confirmed');
  const { batch, wo } = madeBatch('RV-SH', 2419);
  db.insert('allocations', { sales_order_id: first.id, lot_id: batch, qty: 6 });
  db.insert('allocations', { sales_order_id: second.id, lot_id: batch, qty: 4 });
  orderLink(third.id, 'work_orders', wo);
  const one = view(first.id).supply;
  const two = view(second.id).supply;
  assert.deepEqual([one[0].batch_qty, one[0].qty, one[0].status], [2419, 6, 'available']);
  assert.equal(two[0].qty, 4);
  assert.equal(view(third.id).supply[0].qty, null);
  db.run('UPDATE order_links SET qty=? WHERE sales_order_id=?', 3, third.id);
  assert.equal(view(third.id).supply[0].qty, 3);
  const dispatch = db.insert('dispatches', { number: 'RV-SHD', sales_order_id: second.id, site_id: site, date, status: 'dispatched', expected_on: due });
  db.insert('dispatch_lines', { dispatch_id: dispatch, so_line_id: second.soLine, lot_id: batch, qty: 2, unit_cost: 100, cost: 200 });
  assert.equal(view(second.id).supply[0].qty, 6);
  assert.equal(view(first.id, finance).supply, null);
});

test('released stock covering the order does not skip any step: a person signs each one', () => {
  // The recipe is no longer a step of the order; stock decides what must be made, and the owners still confirm it.
  const { id } = sale('RV-PR1', 'allocated');
  const { batch } = madeBatch('RV-PR', 10);
  db.insert('allocations', { sales_order_id: id, lot_id: batch, qty: 10 });
  const covered = view(id);
  for (const key of ['materials', 'budget', 'purchasing', 'incoming', 'production', 'laboratory']) assert.notEqual(station(covered, key).state, 'not_required', key);
  assert.equal(station(covered, 'materials').state, 'not_started');
  assert.equal(station(covered, 'order').state, 'done');
  clearOrder(id);
  const signed = view(id);
  for (const key of ['materials', 'budget', 'purchasing', 'incoming', 'production', 'laboratory']) assert.equal(station(signed, key).state, 'done', key);
  assert.match(station(signed, 'production').sentence, /finished stock/i);
  const bare = sale('RV-PR2', 'confirmed');
  db.update('so_lines', bare.soLine, { qty: 100000 });
  assert.equal(station(view(bare.id), 'production').state, 'not_started');
  assert.equal(station(view(bare.id), 'production').look, 'locked');
  assert.deepEqual(station(view(bare.id), 'production').locked_by, { key: 'materials', label: 'Materials checked', reason: 'The Plant Manager must check the stock first' });
});
