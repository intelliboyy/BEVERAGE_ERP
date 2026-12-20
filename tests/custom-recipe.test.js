'use strict';
// A standard and a custom recipe coexist; an order line may choose an approved custom version; the order's route is on the read shape.
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, clearOrder } = require('./helpers');

let app, db, kin, product, customer, custom;
const as = {};
test.before(async () => {
  app = await start();
  db = app.db;
  for (const n of ['md', 'finance', 'plant', 'lubumbashi', 'quality']) as[n] = await app.signIn(n);
  kin = db.val("SELECT id FROM sites WHERE code='KIN'");
  product = db.val("SELECT id FROM items WHERE code='RFN500'");
  customer = db.val('SELECT MIN(id) FROM customers');
  db.run('UPDATE customers SET credit_limit = 99999999999999');
});
test.after(() => app?.stop());

const val = (sql, ...p) => db.val(sql, ...p);
const ok = (r, what = '') => { assert.ok(r.status < 300, `${what} ${r.status} ${r.error?.message || ''}`); return r.data; };
const standard = () => val("SELECT id FROM recipe_versions WHERE product_id=? AND kind='standard' AND status='approved'", product);
const bom = () => db.all('SELECT component_id, qty_per_unit FROM bom_lines WHERE product_id=? ORDER BY component_id', product).map(r => `${r.component_id}:${r.qty_per_unit}`).join();

test('approving a custom version supersedes only the earlier custom one and never touches bom_lines or the default', async () => {
  const before = { standard: standard(), bom: bom() };
  const mgc = val("SELECT id FROM items WHERE code='FNC'");
  const make = async qty => {
    const id = ok(await as.md.post('/api/recipes', { product: { id: product }, kind: 'custom', components: [{ component_id: mgc, qty }] })).version_id;
    ok(await as.md.post(`/api/recipes/versions/${id}/submit`));
    ok(await as.quality.post(`/api/recipes/versions/${id}/approve`));
    return id;
  };
  const first = await make(0.05);
  assert.equal(val('SELECT status FROM recipe_versions WHERE id=?', first), 'approved');
  assert.equal(standard(), before.standard, 'the standard stays approved and the default');
  assert.equal(bom(), before.bom, 'a custom version never writes bom_lines');
  custom = await make(0.07);
  assert.equal(val('SELECT status FROM recipe_versions WHERE id=?', first), 'superseded');
  assert.equal(val('SELECT status FROM recipe_versions WHERE id=?', custom), 'approved');
  assert.equal(standard(), before.standard);
  assert.equal(bom(), before.bom);
});

test('an order line may choose an approved custom version of its product; planning, stages and work follow it; it is fixed after assignment', async () => {
  const mgc = val("SELECT id FROM items WHERE code='FNC'");
  const other = val("SELECT id FROM items WHERE code='FNB'");
  assert.equal((await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 1000, recipe_version_id: 999999 }] })).status, 400);
  const wrong = val("SELECT id FROM recipe_versions WHERE product_id<>? AND status='approved' LIMIT 1", product);
  assert.equal((await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 1000, recipe_version_id: wrong }] })).status, 400, 'another product\'s recipe');
  const draft = val("SELECT id FROM recipe_versions WHERE product_id=? AND status='superseded' LIMIT 1", product);
  assert.equal((await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 1000, recipe_version_id: draft }] })).status, 400, 'not approved');

  const plain = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 50000 }] })).id;
  const special = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 50000, recipe_version_id: custom }] })).id;
  assert.equal(val('SELECT recipe_version_id FROM so_lines WHERE parent_id=?', special), custom);
  assert.equal(val('SELECT recipe_version_id FROM so_lines WHERE parent_id=?', plain), null);
  for (const id of [plain, special]) ok(await as.md.act('sales_orders', id, 'assign', { site_id: kin }));
  const need = async id => ok(await as.plant.get(`/api/orders/${id}/requirements`)).materials.find(m => m.item_id === mgc).need;
  assert.equal(await need(plain), 40000 * 0.02, 'the standard recipe is the default');
  assert.equal(await need(special), Math.round(40000 * 0.07 * 1000) / 1000, 'the custom recipe drives the requirement');
  const options = ok(await as.md.get(`/api/orders/${special}/plant-options`));
  assert.ok(options.options.length > 0);

  // Fixed after assignment.
  const record = ok(await as.md.get(`/api/r/sales_orders/${special}`)).record;
  const changed = await as.md.patch(`/api/r/sales_orders/${special}`, { version: record.version, lines: [{ item_id: product, qty: 50000 }] });
  assert.equal(changed.status, 409);
  assert.equal(val('SELECT recipe_version_id FROM so_lines WHERE parent_id=?', special), custom);

  // The linked work order is made to the custom recipe.
  const counts = {};
  for (const code of ['RFN500', 'FNC', 'FNS', 'FNB', 'FNK', 'FNL']) {
    const id = val('SELECT id FROM items WHERE code=?', code);
    counts[id] = val("SELECT COALESCE(SUM(qty),0) FROM lots WHERE item_id=? AND site_id=? AND status='available'", id, kin);
  }
  ok(await as.plant.post(`/api/orders/${special}/stock-check`, { counts }));
  assert.equal(await need(special), Math.round(40000 * 0.07 * 1000) / 1000);
  db.insert('lots', { code: 'CUSTOM-FNC', item_id: mgc, site_id: kin, qty: 100000, made_on: '2026-01-01', unit_cost: 1 });
  const line = val("SELECT id FROM production_lines WHERE code='KMJ'");
  db.run("UPDATE sales_orders SET status='confirmed' WHERE id=?", special);
  for (const code of ['FNB', 'FNL']) db.insert('lots', { code: 'CUSTOM-' + code, item_id: val('SELECT id FROM items WHERE code=?', code), site_id: kin, qty: 100000, made_on: '2026-01-01', unit_cost: 1 });
  clearOrder(special);
  const work = ok(await as.plant.post('/api/r/work_orders', { product_id: product, line_id: line, site_id: kin, qty_planned: 100, sales_order_id: special }), 'work').id;
  const checkOne = require('../server/domain').materialCheck(db.get('SELECT * FROM work_orders WHERE id=?', work));
  assert.equal(checkOne.find(c => c.component_id === mgc).need, 7, 'a hundred bottles at 0.07');
  void other;
});

test('network rows carry the customer and the route from the plant to the customer', async () => {
  const id = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 10 }] })).id;
  for (const who of ['md', 'finance', 'plant']) {
    const row = ok(await as[who].get('/api/orders/network')).orders.find(o => o.id === id);
    assert.equal(row.customer_id, customer, who);
    assert.deepEqual(Object.keys(row.route), ['from', 'to']);
    for (const end of [row.route.from, row.route.to]) assert.deepEqual(Object.keys(end), ['name', 'city', 'state', 'country']);
    assert.equal(row.route.from.city, 'Kinshasa');
    assert.equal(row.route.to.name, val('SELECT name FROM customers WHERE id=?', customer));
  }
  const view = ok(await as.md.get(`/api/orders/${id}/lifecycle`));
  assert.equal(view.order.route.from.country, 'CD');
  assert.equal(view.order.customer_id, customer);
});

test('a custom recipe may belong to a customer; Quality sees names only and a customer is optional', async () => {
  const mgc = val("SELECT id FROM items WHERE code='FNC'");
  const other = val('SELECT MAX(id) FROM customers');
  const body = extra => ({ product: { id: product }, kind: 'custom', components: [{ component_id: mgc, qty: 0.03 }], ...extra });
  const names = ok(await as.quality.get('/api/recipes/customers?q='));
  assert.equal(names.total, val('SELECT COUNT(*) FROM customers'));
  assert.deepEqual(Object.keys(names.rows[0]).sort(), ['id', 'label'], 'nothing but the name');
  assert.equal((await as.quality.get('/api/r/customers')).status, 403, 'the records stay closed');
  assert.equal((await as.finance.get('/api/recipes/customers')).status, 403);
  assert.equal((await as.quality.post('/api/find-or-create/customer', { name: 'New Buyer' })).status, 403);

  for (const customer_id of [999999, 'x', 1.5]) assert.equal((await as.quality.post('/api/recipes', body({ customer_id }))).status, 400);
  assert.equal((await as.quality.post('/api/recipes', body({ kind: 'standard', customer_id: customer }))).status, 400);
  const id = ok(await as.quality.post('/api/recipes', body({ customer_id: customer }))).version_id;
  const version = async () => ok(await as.quality.get('/api/recipes')).versions[product].find(v => v.id === id);
  assert.equal((await version()).customer, val('SELECT name FROM customers WHERE id=?', customer));
  ok(await as.quality.post('/api/recipes', body({ version_id: id })));
  assert.equal((await version()).customer_id, customer, 'an edit that does not mention it keeps it');
  ok(await as.quality.post('/api/recipes', body({ version_id: id, customer_id: null })));
  assert.equal((await version()).customer_id, null, 'blank clears it');

  // One customer's recipe never replaces another's.
  const make = async customer_id => {
    const made = ok(await as.md.post('/api/recipes', body({ customer_id }))).version_id;
    ok(await as.md.post(`/api/recipes/versions/${made}/submit`));
    ok(await as.quality.post(`/api/recipes/versions/${made}/approve`));
    return made;
  };
  const [a, b, c] = [await make(customer), await make(other), await make(customer)];
  assert.deepEqual([a, b, c].map(x => val('SELECT status FROM recipe_versions WHERE id=?', x)), ['superseded', 'approved', 'approved']);
});
