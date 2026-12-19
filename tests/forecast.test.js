'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db');
const forecast = require('../server/forecast');
const plantOptions = require('../server/plant-options');
const { today, addDays } = require('../server/core');

const add = db.insert;
const grant = (...permissions) => ({ user: { id: 1, site_id: 1, overrides: [], grants: permissions.map(p => ({ permission: p, scope: 'org' })) } });
const full = grant('*.*.*');
const noCost = grant('sales.sales_orders.view', 'finance.statements.view', 'production.work_orders.view');
let a, b, fg, concentrate, bottle, label, customer, supplier, lineA, seq;

const ym = ago => {
  const d = new Date(today() + 'T00:00:00Z');
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - ago, 10)).toISOString().slice(0, 10);
};

beforeEach(() => {
  db.open(':memory:');
  seq = 0;
  a = add('sites', { code: 'KIN', name: 'Kinshasa', country: 'CD' });
  b = add('sites', { code: 'LUB', name: 'Lubumbashi', country: 'CD' });
  supplier = add('suppliers', { name: 'Vendor', country: 'CD' });
  customer = add('customers', { name: 'Buyer', country: 'CD' });
  fg = add('items', { code: 'FG', name: 'Mango Juice', kind: 'finished', uom: 'bottle', std_cost: 500 });
  concentrate = add('items', { code: 'CO', name: 'Concentrate', kind: 'raw', uom: 'kg', std_cost: 300, moq: 1, lead_days: 3, supplier_id: supplier });
  bottle = add('items', { code: 'BO', name: 'Bottle', kind: 'pack', uom: 'pcs', std_cost: 20, moq: 1000, lead_days: 3, supplier_id: supplier });
  label = add('items', { code: 'LA', name: 'Label', kind: 'pack', uom: 'pcs', std_cost: 5, moq: 1, lead_days: 3, supplier_id: supplier });
  lineA = add('production_lines', { code: 'A1', name: 'Line A1', site_id: a, rated_per_hour: 700, conversion_cost: 40 });
  const v = add('recipe_versions', { product_id: fg, version_no: 1, status: 'approved', created_at: today() });
  for (const [c, q] of [[concentrate, 0.02], [bottle, 1], [label, 1]]) add('recipe_version_lines', { recipe_version_id: v, component_id: c, qty_per_unit: q });
});
afterEach(() => db.close());

const lot = (item, site, qty, extra = {}) => add('lots', { code: 'L' + (++seq), item_id: item, site_id: site, qty, made_on: today(), unit_cost: 450, ...extra });
function order(qty, { due = addDays(today(), 20), status = 'confirmed', site = a } = {}) {
  const id = add('sales_orders', { number: 'SO-' + (++seq), customer_id: customer, site_id: site, date: today(), due_date: due, status });
  const line = add('so_lines', { parent_id: id, item_id: fg, qty, unit_price: 1000, gst_rate: 16, amount: qty * 1000, tax: 0 });
  return { id, line };
}
function ship(ago, qty, site = a) {
  const o = order(qty, { status: 'dispatched', site });
  db.run('UPDATE so_lines SET shipped_qty=qty WHERE id=?', o.line);
  const d = add('dispatches', { number: 'DN-' + (++seq), sales_order_id: o.id, site_id: site, date: ym(ago) });
  const l = lot(fg, site, 1, { qty: 1 });
  return add('dispatch_lines', { dispatch_id: d, so_line_id: o.line, lot_id: l, qty, unit_cost: 450, cost: qty * 450 });
}
const history = (n, base = 1000) => { for (let ago = n; ago >= 1; ago--) ship(ago, base + (ago % 5) * 40 + (ago % 12 === 0 ? 200 : 0)); };
const row = (rows, month) => rows.find(r => r.month === month);
const thisMonth = () => today().slice(0, 7);

test('fewer than six months of history is a labelled scenario with no range or error', () => {
  history(4);
  const r = forecast.demand(full, { months: 2 });
  assert.equal(r.coverage, 'insufficient');
  assert.equal(r.forecast.length, 2);
  for (const f of r.forecast) {
    assert.equal(f.basis, 'scenario');
    assert.match(f.label, /Scenario/);
    assert.equal(f.low, null);
    assert.equal(f.high, null);
  }
  assert.equal(r.error.mape, null);
  assert.deepEqual(r.error.backtest, []);
});

test('with enough history the forecast carries a range and a back-test error', () => {
  history(18);
  const r = forecast.demand(full, { months: 3 });
  assert.equal(r.coverage, 'ok');
  assert.equal(r.forecast.length, 3);
  assert.equal(r.forecast[0].basis, 'forecast');
  assert.ok(r.forecast[0].low <= r.forecast[0].qty && r.forecast[0].qty <= r.forecast[0].high);
  assert.ok(r.error.mape >= 0 && r.error.tested >= 3);
  assert.match(r.method, /larger of confirmed/);
  assert.equal(r.history.filter(h => !h.partial).length, 18);
  const grown = forecast.demand(full, { months: 3, growth_pct: 10 });
  assert.ok(grown.forecast[0].qty > r.forecast[0].qty);
});

test('back-test never uses data from after the month it predicts', () => {
  history(18);
  const before = forecast.demand(full).error.backtest;
  const month = ym(3).slice(0, 7);
  const target = db.get(`SELECT x.id, x.qty FROM dispatch_lines x JOIN dispatches d ON d.id=x.dispatch_id WHERE substr(d.date,1,7)=?`, month);
  db.run('UPDATE dispatch_lines SET qty=? WHERE id=?', target.qty * 5, target.id);
  const after = forecast.demand(full).error.backtest;
  assert.equal(before.length, after.length);
  for (let i = 0; i < before.length; i++) {
    assert.equal(before[i].month, after[i].month);
    if (before[i].month <= month) assert.equal(after[i].predicted, before[i].predicted, 'prediction for ' + before[i].month + ' changed');
  }
  assert.ok(after.some((x, i) => x.month > month && x.predicted !== before[i].predicted), 'later predictions should react');
});

test('confirmed orders are not counted twice', () => {
  history(12);
  const base = forecast.demand(full, { months: 1 }).forecast[0];
  order(base.qty * 3, { due: addDays(today(), 1) });
  const month = addDays(today(), 1).slice(0, 7);
  const r = forecast.demand(full, { months: 2 });
  const f = row(r.forecast, month);
  assert.equal(f.confirmed, base.qty * 3);
  assert.equal(f.planned, Math.max(f.confirmed, f.qty - f.shipped_to_date));
  assert.ok(f.planned < f.confirmed + f.qty);
  const small = forecast.demand(full, { months: 3 }).forecast.at(-1);
  assert.equal(small.planned, small.qty);
});

test('reserved, expired and held stock is not counted as free', () => {
  order(1000, { due: addDays(today(), 25) });
  lot(fg, a, 300);
  lot(fg, a, 400, { expires_on: addDays(today(), -1) });
  lot(fg, a, 500, { status: 'quarantine' });
  lot(fg, a, 600, { status: 'blocked' });
  const reservedLot = lot(fg, a, 200);
  const other = order(150, { due: addDays(today(), 25) });
  add('allocations', { sales_order_id: other.id, lot_id: reservedLot, qty: 150 });
  const free = plantOptions.freeStock(fg, a);
  assert.equal(free, 350);
  const r = forecast.demand(full, { months: 3 });
  const used = r.plan.filter(p => p.product_id === fg).reduce((s, p) => s + p.free_stock, 0);
  assert.equal(used, 350);
});

test('a plant that cannot make the order is not recommended, however cheap', () => {
  lot(concentrate, a, 5000); lot(bottle, a, 100000); lot(label, a, 100000);
  lot(concentrate, b, 5000); lot(bottle, b, 100000); lot(label, b, 100000);
  add('production_lines', { code: 'B0', name: 'Idle line', site_id: b, rated_per_hour: 0, conversion_cost: 1 });
  const o = order(2000);
  const r = plantOptions.forOrder(full, o.id);
  assert.equal(r.options.length, 2);
  assert.equal(r.recommended.id, a);
  const other = r.options.find(x => x.site_id === b);
  assert.equal(other.feasible, false);
  assert.ok(other.blockers.some(x => /No production line/.test(x)));
  assert.equal(r.options[0].site_id, a);
  assert.equal(r.transport_cost, undefined);
  assert.equal(r.options[0].transport_cost, null);
});

test('no plant is recommended when none can finish by the due date', () => {
  lot(concentrate, a, 5000); lot(bottle, a, 100000); lot(label, a, 100000);
  const o = order(500000, { due: addDays(today(), 2) });
  const r = plantOptions.forOrder(full, o.id);
  assert.equal(r.recommended, null);
  assert.ok(r.options[0].blockers.some(x => /Cannot finish by the due date/.test(x)));
});

test('a plant without an approved recipe is infeasible', () => {
  db.run("UPDATE recipe_versions SET status='superseded'");
  const o = order(100);
  const r = plantOptions.forOrder(full, o.id);
  assert.equal(r.recommended, null);
  assert.ok(r.options.every(x => x.blockers.some(m => /No approved recipe/.test(m))));
});

test('a single-plant user sees only their plant', () => {
  lot(fg, a, 5000); lot(fg, b, 5000);
  const o = order(100);
  const user = { user: { id: 2, site_id: a, overrides: [], grants: [{ permission: 'sales.sales_orders.view', scope: 'site' }] } };
  const r = plantOptions.forOrder(user, o.id);
  assert.deepEqual(r.options.map(x => x.site_id), [a]);
  assert.equal(r.recommended.id, a);
});

test('costs stay hidden without inventory.cost.view', () => {
  lot(concentrate, a, 100); lot(fg, a, 100);
  const o = order(50000);
  const hidden = plantOptions.forOrder(noCost, o.id);
  assert.ok(hidden.options.every(x => x.estimated_unit_cost === null && x.cost_visible === false));
  assert.ok(!JSON.stringify(hidden).includes('"unit_cost":' + 5));
  const shown = plantOptions.forOrder(full, o.id);
  assert.ok(shown.options.find(x => x.site_id === a).estimated_unit_cost > 0);
  assert.equal(shown.options.find(x => x.site_id === b).estimated_unit_cost, null, 'no line, so no estimate');
  const plain = forecast.demand(noCost, { months: 3 });
  assert.ok(plain.buy.length > 0);
  assert.ok(plain.buy.every(x => x.est_cost === null));
  assert.equal(plain.cost_visible, false);
  const costed = forecast.demand(full, { months: 3 });
  assert.ok(costed.buy.every(x => x.est_cost > 0));
});

test('the 50,000 bottle order: 10,000 in stock, 40,000 to make, shortages of 200 kg, 8,000 bottles, 2,000 labels', () => {
  lot(fg, a, 10000);
  lot(concentrate, a, 600);
  lot(bottle, a, 32000);
  lot(label, a, 38000);
  const o = order(50000);

  const r = plantOptions.forOrder(full, o.id);
  const here = r.options.find(x => x.site_id === a);
  assert.equal(here.free_stock, 10000);
  assert.equal(here.to_produce, 40000);
  const short = Object.fromEntries(here.materials.map(m => [m.name, m.short]));
  assert.deepEqual(short, { Concentrate: 200, Bottle: 8000, Label: 2000 });
  assert.equal(here.feasible, true);
  assert.equal(r.recommended.id, a);

  const d = forecast.demand(full, { months: 3 });
  const make = d.plan.filter(p => p.product_id === fg);
  assert.equal(make.reduce((s, p) => s + p.net_production, 0), 40000);
  assert.equal(make[0].plant.id, a);
  assert.ok(make[0].start_by <= make[0].need_by);
  const buy = Object.fromEntries(d.buy.map(x => [x.name, x]));
  assert.equal(buy.Concentrate.short, 200);
  assert.equal(buy.Bottle.short, 8000);
  assert.equal(buy.Label.short, 2000);
  assert.equal(buy.Bottle.buy_qty, 8000);
  assert.equal(buy.Concentrate.supplier.name, 'Vendor');
  assert.ok(buy.Concentrate.order_by <= make[0].start_by);
});

test('buy quantity is rounded up to the minimum order and open receipts are netted', () => {
  lot(fg, a, 10000); lot(concentrate, a, 600); lot(bottle, a, 32000); lot(label, a, 38000);
  order(50000);
  const po = add('purchase_orders', { number: 'PO-1', supplier_id: supplier, site_id: a, date: today(), status: 'approved' });
  add('po_lines', { parent_id: po, item_id: bottle, qty: 5000, unit_price: 20, amount: 100000, tax: 0 });
  const buy = Object.fromEntries(forecast.demand(full, { months: 3 }).buy.map(x => [x.name, x]));
  assert.equal(buy.Bottle.inbound, 5000);
  assert.equal(buy.Bottle.short, 3000);
  assert.equal(buy.Bottle.buy_qty, 3000);
  db.run('UPDATE items SET moq=2500 WHERE id=?', bottle);
  const again = Object.fromEntries(forecast.demand(full, { months: 3 }).buy.map(x => [x.name, x]));
  assert.equal(again.Bottle.buy_qty, 5000);
});

test('reading changes no table', () => {
  history(14);
  lot(fg, a, 100); lot(concentrate, a, 10);
  const o = order(5000);
  const snapshot = () => db.all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .map(t => [t.name, JSON.stringify(db.all(`SELECT * FROM "${t.name}"`))]);
  const before = snapshot();
  forecast.demand(full, { months: 6, growth_pct: 5 });
  plantOptions.forOrder(full, o.id);
  assert.deepEqual(snapshot(), before);
});

test('rejects invalid parameters', () => {
  assert.throws(() => forecast.demand(full, { months: 99 }), /months/);
  assert.throws(() => forecast.demand(full, { growth_pct: 'x' }), /growth_pct/);
  assert.throws(() => forecast.demand(full, { site: 999 }), /plant/);
});

test('a plant user is held to their own plant', () => {
  ship(2, 100, a); ship(2, 900, b);
  const user = { user: { id: 3, site_id: a, overrides: [], grants: [{ permission: 'production.work_orders.view', scope: 'site' }] } };
  const r = forecast.demand(user, { site: b });
  assert.equal(r.scope.site_id, a);
  assert.equal(r.history.reduce((s, h) => s + h.qty, 0), 100);
});
