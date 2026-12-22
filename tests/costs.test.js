'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db');
const domain = require('../server/domain');
const costs = require('../server/costs');
const reports = require('../server/reports');
const { today } = require('../server/core');

const date = today();
// These cover the cost of recorded history. Freight approval for new orders is in freight.test.js.
const ctx = { historyImport: true, user: { id: 1, site_id: 1, grants: [{ permission: '*.*.*', scope: 'org' },
  { permission: 'inventory.cost.view', scope: 'org' }], overrides: [] } };
const add = db.insert;
let site, product, customer, lot, supplier;

beforeEach(() => {
  db.open(':memory:');
  db.run("INSERT OR REPLACE INTO settings VALUES ('base_currency','CDF')");
  site = add('sites', { name: 'Plant A', code: 'A', country: 'CD', currency: 'CDF' });
  add('users', { name: 'Manager', email: 'finance@internal', password_hash: '-', site_id: site });
  customer = add('customers', { name: 'Buyer', country: 'CD' });
  supplier = add('suppliers', { name: 'Vendor', country: 'CD' });
  for (const code of ['1210','1200','1220','4100','5000','4000','1100','2120','2130','5600','2300']) {
    add('accounts', { code, name: code, type: 'asset' });
  }
  product = add('items', { code: 'FG', name: 'Juice', kind: 'finished', uom: 'case' });
  lot = add('lots', { code: 'B1', item_id: product, site_id: site, unit_cost: 101, qty: 20, made_on: date });
});
afterEach(() => db.close());

function sale(number, qty) {
  const id = add('sales_orders', { number, date, customer_id: customer, site_id: site, status: 'allocated',
    subtotal: qty * 1000, tax: qty * 176, total: qty * 1276 });
  add('so_lines', { parent_id: id, item_id: product, qty, unit_price: 1000, gst_rate: 16, amount: qty * 1000,
    excise_rate: 10, excise: qty * 100, tax: qty * 176 });
  const allocation = add('allocations', { sales_order_id: id, lot_id: lot, qty });
  return { id, allocation, row: () => db.get('SELECT * FROM sales_orders WHERE id=?', id) };
}

function check(order, total) {
  const out = costs.order(ctx, order.id);
  assert.deepEqual(out.reconciliation, { ledger: total, rollup: total, difference: 0 });
  assert.equal(out.incurred.total, total);
  assert.equal(new Set(out.entries.map(e => [e.source_type, e.source_id, e.component].join('/'))).size, out.entries.length);
  return out;
}

test('shared production batch, estimates, partial and final dispatch and replay', () => {
  const a = sale('A', 5), b = sale('B', 2);
  const line = add('production_lines', { code: 'L', name: 'Line', site_id: site, conversion_cost: 30 });
  const raw = add('items', { code: 'R', name: 'Concentrate', kind: 'raw', uom: 'kg', std_cost: 20 });
  const recipe = add('recipe_versions', { product_id: product, status: 'approved', version_no: 1, yield_pct: 80, created_at: date });
  add('recipe_version_lines', { recipe_version_id: recipe, component_id: raw, qty_per_unit: 2 });
  const wo = add('work_orders', { number: 'WO', site_id: site, product_id: product, line_id: line, lot_id: lot, qty_good: 20,
    qty_planned: 20, planned_date: date });
  domain.post(ctx, { memo: 'Production', refType: 'work_orders', refId: wo, siteId: site,
    lines: [['1210',2019,0],['1200',0,1400],['4100',0,619]] });
  const pre = check(a, 0);
  assert.deepEqual(pre.estimated, { material: 2.5, conversion: 1.5, freight: null, total: 4 });
  const input = { quantities: { [a.allocation]: 2 }, client_key: 'first' };
  domain.dispatchOrder(ctx, a.row(), input);
  domain.dispatchOrder(ctx, a.row(), input);
  const partial = check(a, 2.02);
  assert.equal(partial.incurred.material, 1.4);
  assert.equal(partial.provisional, true);
  assert.equal(Math.round(partial.entries.filter(e => e.state === 'reserved').reduce((s,e) => s + e.amount, 0) * 100), 303);
  domain.dispatchOrder(ctx, b.row());
  check(b, 2.02);
  domain.dispatchOrder(ctx, a.row());
  const final = check(a, 5.05);
  assert.equal(final.provisional, false);
  assert.equal(final.revenue.net, 50);
  assert.equal(final.revenue.excise, 5);
  assert.equal(final.revenue.vat, 8.8);
  assert.equal(final.contribution, 44.95);
});

test('stock value, close short, and freight decisions reconcile to independent postings', () => {
  const a = sale('SHORT', 5);
  const ship = domain.dispatchOrder(ctx, a.row(), { quantities: { [a.allocation]: 3 } });
  domain.closeShort(ctx, a.row(), { reason: 'Customer accepted three' });
  const closed = check(a, 3.03);
  assert.match(closed.entries[0].label, /stock value/i);
  assert.equal(closed.revenue.net, 30);
  assert.equal(closed.entries.filter(e => e.state === 'reserved').length, 0);
  const expense = add('expenses', { number: 'FR', date, site_id: site, description: 'Delivery',
    account_id: db.val("SELECT id FROM accounts WHERE code='5600'"), amount: 155, status: 'submitted' });
  db.update('dispatches', ship.dispatch_id, { freight_expense_id: expense });
  assert.ok(check(a, 3.03).entries.some(e => e.component === 'freight' && e.state === 'reserved'));
  db.update('expenses', expense, { status: 'rejected' });
  assert.ok(!check(a, 3.03).entries.some(e => e.component === 'freight'));
  db.update('expenses', expense, { status: 'approved' });
  domain.post(ctx, { memo: 'Freight', refType: 'expenses', refId: expense, siteId: site, lines: [['5600',155,0],['2300',0,155]] });
  assert.equal(check(a, 4.58).incurred.freight, 1.55);
  db.update('expenses', expense, { status: 'paid' });
  check(a, 4.58);
  db.run("UPDATE journal_lines SET debit=156 WHERE account_id=(SELECT id FROM accounts WHERE code='5600')");
  assert.equal(Math.abs(costs.order(ctx, a.id).reconciliation.difference), 0.01);
});

test('costs require order and cost access within site', () => {
  const a = sale('A', 1);
  const user = { ...ctx.user, grants: [{ permission: 'sales.sales_orders.view', scope: 'site' }] };
  assert.throws(() => costs.order({ user }, a.id), { status: 403 });
  user.grants.push({ permission: 'inventory.cost.view', scope: 'site' });
  assert.equal(costs.order({ user }, a.id).currency, 'CDF');
  user.site_id = 99;
  assert.throws(() => costs.order({ user }, a.id), { status: 404 });
});

test('one freight expense referenced twice is counted once, and its decision finalises margin', () => {
  const a = sale('FREIGHT', 2);
  domain.dispatchOrder(ctx, a.row(), { quantities: { [a.allocation]: 1 } });
  domain.dispatchOrder(ctx, a.row());
  const expense = add('expenses', { number: 'F', date, site_id: site, description: 'Shared transport',
    account_id: db.val("SELECT id FROM accounts WHERE code='5600'"), amount: 49, status: 'pending_approval' });
  db.run('UPDATE dispatches SET freight_expense_id=? WHERE sales_order_id=?', expense, a.id);
  const pending = check(a, 2.02);
  assert.equal(pending.provisional, true);
  assert.equal(pending.entries.filter(e => e.component === 'freight').length, 1);
  db.update('expenses', expense, { status: 'approved' });
  domain.post(ctx, { memo: 'Freight', refType: 'expenses', refId: expense, siteId: site, lines: [['5600',49,0],['2300',0,49]] });
  assert.equal(check(a, 2.51).provisional, false);
});

test('an invoice migrated without dispatch detail keeps its cost provisional', () => {
  const a = sale('HISTORY', 2);
  domain.dispatchOrder(ctx, a.row());
  db.run('DELETE FROM dispatch_lines');
  const historical = costs.order(ctx, a.id);
  assert.equal(historical.provisional, true);
  assert.match(historical.allocation_note, /missing dispatch/i);
});

function purchase(received = 2320) {
  const id = add('purchase_orders', { number: 'PO1', date, site_id: site, supplier_id: supplier, status: 'part_received',
    subtotal: 3000, tax: 480, total: 3480, received_value: received, paid: 500 });
  add('po_lines', { parent_id: id, item_id: product, qty: 3, unit_price: 1000, gst_rate: 16, amount: 3000, tax: 480, received_qty: 2 });
  return id;
}

test('bill matches tax-inclusive receipts and PO lines within one minor unit, with no journal', () => {
  const bills = require('../server/bills');
  const po = purchase();
  const assess = amount => {
    const data = { purchase_order_id: po, amount };
    bills.compute(data);
    return data;
  };
  assert.equal(assess(2321).status, 'matched');
  assert.equal(assess(2322).status, 'mismatch');
  assert.match(assess(2322).note, /received/i);
  assert.ok(bills.paymentWarning(po));
  const bill = add('supplier_bills', { ...assess(2320), bill_no: 'V1', number: 'SB1', date });
  assert.equal(bills.paymentWarning(po), null);
  assert.equal(assess(1).status, 'mismatch');
  const edit = {};
  bills.compute(edit, null, db.get('SELECT * FROM supplier_bills WHERE id=?', bill));
  assert.equal(edit.status, 'matched');
  db.run('UPDATE po_lines SET unit_price=1500 WHERE parent_id=?', po);
  bills.compute(edit, null, db.get('SELECT * FROM supplier_bills WHERE id=?', bill));
  assert.equal(edit.status, 'mismatch');
  assert.match(edit.note, /purchase order/i);
  assert.equal(db.val('SELECT COUNT(*) FROM journals'), 0);
});

test('supplier payment succeeds with a warning until a matched bill exists', () => {
  const bills = require('../server/bills');
  const po = purchase();
  for (const code of ['2000','1000']) add('accounts', { code, name: code, type: 'asset' });
  const pay = () => db.tx(() => bills.paySupplier(ctx, db.get('SELECT * FROM purchase_orders WHERE id=?', po), { amount: 1 }));
  assert.match(pay().warning, /no matched supplier bill/i);
  add('supplier_bills', { number: 'SB1', bill_no: 'V1', date, site_id: site, supplier_id: supplier, purchase_order_id: po,
    amount: 2320, status: 'matched' });
  const second = pay();
  assert.deepEqual([second.id, second.warning], [po, undefined]);
  assert.equal(db.val('SELECT purchase_order_id FROM payments WHERE id = ?', second.payment_id), po);
  assert.equal(db.val("SELECT COUNT(*) FROM payments p JOIN journals j ON j.ref_type='payments' AND j.ref_id=p.id"), 2);
});

test('reports scope dispatch value and age, margin and bill status; commitments stay outside margin', () => {
  const a = sale('REPORT', 4), po = purchase();
  domain.dispatchOrder(ctx, a.row(), { quantities: { [a.allocation]: 1 } });
  add('supplier_bills', { number: 'SB1', bill_no: 'V1', date, site_id: site, supplier_id: supplier, purchase_order_id: po,
    amount: 2320, status: 'matched' });
  add('order_links', { sales_order_id: a.id, entity: 'purchase_orders', entity_id: po, created_at: date });
  const c = check(a, 1.01);
  assert.deepEqual(c.memo, { po_committed: 34.8, received: 23.2, billed: 23.2, paid_suppliers: 5 });
  const rows = key => reports.runReport(ctx.user, key, { from: date, to: date }).rows;
  assert.equal(rows('order_profitability')[0].contribution, c.contribution);
  assert.equal(rows('order_profitability')[0].href, '#/r/sales_orders/' + a.id);
  assert.equal(rows('unbilled_dispatches')[0].age, 0);
  assert.equal(rows('unbilled_dispatches')[0].value, 10);
  assert.equal(rows('supplier_bills')[0].status, 'matched');
  const other = { ...ctx.user, site_id: 99, grants: ctx.user.grants.map(g => ({ ...g, scope: 'site' })) };
  for (const key of ['order_profitability','unbilled_dispatches','supplier_bills']) {
    assert.deepEqual(reports.runReport(other, key, { from: date, to: date }).rows, []);
  }
  db.update('purchase_orders', po, { status: 'pending_approval' });
  assert.equal(reports.plant(ctx.user).incoming[0].canAllocate, true);
  const restricted = { ...ctx.user, overrides: [{ permission: 'inventory.cost.view', effect: 'deny' }] };
  assert.throws(() => reports.runReport(restricted, 'order_profitability', {}), { status: 403 });
  domain.dispatchOrder(ctx, a.row());
  assert.deepEqual(rows('unbilled_dispatches'), []);
});

test('the latest approved or pending freight estimate is shown beside the costs and never added to a total', () => {
  const o = sale('F', 5);
  const base = costs.order(ctx, o.id);
  assert.equal(base.freight_estimate, null);
  const loc = add('locations', { name: 'Depot', customer_id: customer });
  const e = n => add('freight_estimates', { number: n, sales_order_id: o.id, site_id: site, location_id: loc, qty: 5, distance_km: 10, amount: 123450, breakdown: '[]', route: '[]', status: 'pending_approval' });
  e('FE-1');
  const out = costs.order(ctx, o.id);
  assert.deepEqual(out.freight_estimate, { number: 'FE-1', amount: 1234.5, status: 'pending_approval' });
  assert.equal(out.estimated.total, base.estimated.total, 'estimate is not in the estimated total');
  assert.equal(out.incurred.total, base.incurred.total, 'nor in the incurred total');
  db.run("UPDATE freight_estimates SET status='rejected'");
  assert.equal(costs.order(ctx, o.id).freight_estimate, null);
});
