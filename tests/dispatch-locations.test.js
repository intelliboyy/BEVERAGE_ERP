'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, clearOrder, approveFreight } = require('./helpers');

let app, db, site, customer, item, a, b, c;
const as = {};
const ok = r => { assert.ok(r.status < 300, r.error?.message); return r.data; };
const path = id => `/api/orders/${id}/locations`;
const stop = (location_id, qty = null) => ({ location_id, qty });
const read = async id => ok(await as.plant.get(path(id)));
const ship = (id, input) => as.plant.act('sales_orders', id, 'dispatch', input);
async function put(who, id, locations) {
  const res = await fetch(app.base + path(id), { method: 'PUT', headers: { ...as[who].headers, 'content-type': 'application/json' },
    body: JSON.stringify({ locations }) });
  return { status: res.status, ...await res.json() };
}
async function order(locations = [], ready = true) {
  const { id } = ok(await as.md.post('/api/r/sales_orders', {
    site_id: site, customer_id: customer, lines: [{ item_id: item, qty: 100 }], locations
  }));
  ok(await as.md.act('sales_orders', id, 'assign', { site_id: site }));
  if (ready) {
    clearOrder(id);
    ok(await as.plant.act('sales_orders', id, 'allocate'));
  }
  return id;
}

test.before(async () => {
  app = await start();
  db = app.db;
  for (const role of ['md', 'plant', 'lubumbashi', 'sales', 'quality', 'finance']) as[role] = await app.signIn(role);
  site = db.val("SELECT id FROM sites WHERE code='KIN'");
  customer = db.val("SELECT id FROM customers WHERE city='Matadi'");
  item = db.val("SELECT id FROM items WHERE code='RFN500'");
  db.run('UPDATE customers SET credit_limit = 99999999999999');
  [a, b, c] = await Promise.all(['River depot', 'East depot', 'South depot'].map(async name =>
    ok(await as.md.post('/api/locations', { name, city: 'Matadi', customer_id: customer })).id));
});
test.after(() => app?.stop());
test.beforeEach(() => db.run("UPDATE vehicles SET status='available'"));

test('existing freight migrates with the shipment links, index and constraints intact', async () => {
  const id = await order([stop(a)]);
  const e = await approveFreight(as.plant, as.finance, id);
  ok(await ship(id));
  const before = db.get('SELECT * FROM freight_estimates WHERE id=?', e.id);
  const sql = db.val("SELECT sql FROM sqlite_master WHERE name='freight_estimates'");
  const legacy = sql.replace(",'superseded'", '').replace('freight_estimates', 'legacy_freight');
  db.open().exec(`PRAGMA foreign_keys=OFF;
    ${legacy};
    INSERT INTO legacy_freight SELECT * FROM freight_estimates;
    DROP TABLE freight_estimates;
    ALTER TABLE legacy_freight RENAME TO freight_estimates;`);
  db.close();
  db.open();
  assert.deepEqual(db.get('SELECT * FROM freight_estimates WHERE id=?', e.id), before);
  assert.equal(db.val('SELECT freight_estimate_id FROM dispatches WHERE id=?', before.dispatch_id), e.id);
  assert.equal(db.val('PRAGMA foreign_keys'), 1);
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
  assert.ok(db.get("SELECT 1 FROM sqlite_master WHERE name='ix_estimate_order'"));
  assert.throws(() => db.run("UPDATE freight_estimates SET status='invalid' WHERE id=?", e.id), /CHECK/);
  assert.equal((await put('md', id, [stop(b)])).status, 409);
});

test('only the MD and own manager edit at dispatch, with an audit trail and no duplicate usage', async () => {
  const early = await order([], false);
  assert.equal((await put('md', early, [stop(a)])).status, 409);
  assert.equal((await as.plant.get(path(early) + '/suggest')).status, 409);
  assert.equal((await as.plant.post(path(early), { name: 'Depot' })).status, 409);
  const id = await order();
  for (const role of ['lubumbashi', 'sales', 'quality', 'finance']) {
    assert.equal((await put(role, id, [stop(a)])).status, 403, role);
    assert.equal((await as[role].get(path(id) + '/suggest')).status, 403, role);
    assert.equal((await as[role].post(path(id), { name: 'Depot' })).status, 403, role);
  }
  const uses = () => db.val('SELECT uses FROM locations WHERE id=?', a);
  const prior = uses();
  ok(await put('plant', id, [stop(a)]));
  ok(await put('md', id, [stop(b, 60), stop(a, 40)]));
  assert.equal(uses(), prior + 1);
  assert.deepEqual((await read(id)).map(l => [l.location_id, l.qty]), [[b, 60], [a, 40]]);
  const rows = db.all("SELECT detail,user_id FROM audit_log WHERE entity='sales_orders' AND entity_id=? AND action='edit_locations' ORDER BY id", id);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].user_id, db.val("SELECT id FROM users WHERE email='plant@visio.internal'"));
  assert.deepEqual(JSON.parse(rows[1].detail).before, [[a, null]]);
});

test('the order grants search and creation only for its own customer', async () => {
  const id = await order();
  const other = db.val('SELECT id FROM customers WHERE id<>?', customer);
  const foreign = ok(await as.md.post('/api/locations', { name: 'Private depot', customer_id: other }));
  const shared = ok(await as.md.post('/api/locations', { name: 'Central depot' }));
  const created = ok(await as.plant.post(path(id), { name: 'Port depot', city: 'Boma' }));
  assert.equal(created.customer_id, customer);
  const results = ok(await as.plant.get(path(id) + '/suggest?q=depot'));
  assert.ok(results.matches.some(l => l.id === created.id));
  assert.ok(!Object.values(results).flat().some(l => l.id === foreign.id || l.id === shared.id));
  assert.equal((await as.plant.get(path(id) + '/suggest?customer_id=' + other)).status, 403);
  assert.equal((await as.plant.post(path(id), { name: 'New', customer_id: other })).status, 403);
  assert.equal((await as.plant.get('/api/locations/suggest')).status, 403);
  assert.equal((await as.plant.post('/api/locations', { name: 'New' })).status, 403);
  assert.equal((await put('plant', id, [stop(foreign.id)])).status, 400);
  ok(await put('plant', id, [stop(created.id)]));
});

test('dispatch uses creation quantity and uniqueness rules, with atomic validation', async () => {
  const id = await order([stop(a)]);
  for (const locations of [undefined, null, {}, [stop(a), stop(a)], [stop(a, 1.1234), stop(b)], [stop(a, 0)],
    [stop(a, 101), stop(b)], [stop(a, 40), stop(b, 59)], [stop(a, 80), stop(b, 30)]]) {
    assert.equal((await put('plant', id, locations)).status, 400);
  }
  assert.deepEqual((await read(id)).map(l => [l.location_id, l.qty]), [[a, null]]);
  ok(await put('plant', id, [stop(a, 33.333), stop(b)]));
  ok(await put('plant', id, [stop(a, 33.333), stop(b, 66.667)]));
});

test('changed and removed destinations supersede active freight, requiring fresh approval to ship', async () => {
  const id = await order([stop(a, 50), stop(b)]);
  const base = '/api/orders/' + id;
  const quote = async key => ok(await as.plant.post(base + '/freight/estimate', { location_id: key }));
  const draft = await quote(a);
  const pending = await quote(a);
  ok(await as.plant.post('/api/freight/' + pending.id + '/forward'));
  const approved = await approveFreight(as.plant, as.finance, id, { location_id: b });
  assert.equal(ok(await as.md.get(base + '/costs')).freight_estimate.number, approved.number);
  assert.equal((await put('plant', id, [stop(c, 20)])).status, 400);
  assert.equal(db.val('SELECT status FROM freight_estimates WHERE id=?', approved.id), 'approved');
  ok(await put('plant', id, [stop(a, 40), stop(c)]));
  const freight = ok(await as.md.get(base + '/freight'));
  assert.equal(freight.needed, true);
  assert.deepEqual(freight.estimates.map(e => e.status), Array(3).fill('superseded'));
  assert.ok(freight.destinations.every(d => !d.open));
  assert.ok(!ok(await as.finance.get('/api/approvals')).freight.some(e => e.id === pending.id));
  assert.equal((await as.plant.post('/api/freight/' + draft.id + '/forward')).status, 409);
  assert.equal((await as.finance.post('/api/freight/' + pending.id + '/decide', { decision: 'approved', note: 'Checked' })).status, 409);
  assert.equal(ok(await as.md.get(base + '/costs')).freight_estimate, null);
  assert.equal(ok(await as.md.get(base + '/lifecycle')).costs.freight_estimate, null);
  const report = ok(await as.md.get(base + '/report?stage=billing')).sections.find(s => s.stage === 'dispatch');
  for (const e of [draft, pending, approved]) {
    const at = report.facts.findIndex(f => f[0] === 'Freight estimate' && f[1] === e.number);
    assert.ok(at >= 0, e.number);
    assert.deepEqual(report.facts[at + 1], ['Status', 'superseded', 'status']);
  }
  assert.ok(!ok(await as.md.get('/api/freight/overview')).trips.some(t => t.order_id === id));
  assert.equal((await ship(id, { freight_estimate_id: approved.id })).status, 409);
  assert.equal((await ship(id)).status, 409);
  const fresh = await approveFreight(as.plant, as.finance, id, { location_id: c });
  ok(await ship(id, { freight_estimate_id: fresh.id }));
  assert.equal(ok(await as.md.get(base + '/costs')).incurred.freight, fresh.amount);
});

test('partial shipments lock the destination and quantity, preserving used and unchanged freight', async () => {
  const id = await order([stop(a, 60), stop(b, 40)]);
  const first = await approveFreight(as.plant, as.finance, id, { location_id: a, qty: 30 });
  const next = await approveFreight(as.plant, as.finance, id, { location_id: a, qty: 30 });
  const allocation = db.val('SELECT id FROM allocations WHERE sales_order_id=?', id);
  ok(await ship(id, { freight_estimate_id: first.id, quantities: { [allocation]: 30 } }));
  const used = db.get('SELECT * FROM freight_estimates WHERE id=?', first.id);
  assert.equal((await put('plant', id, [stop(b)])).status, 409);
  assert.equal((await put('md', id, [stop(a, 30), stop(b, 70)])).status, 409);
  ok(await put('plant', id, [stop(a, 60), stop(c, 40)]));
  assert.deepEqual((await read(id)).map(l => l.locked), [true, false]);
  assert.deepEqual(db.get('SELECT * FROM freight_estimates WHERE id=?', first.id), used);
  assert.equal(db.val('SELECT status FROM freight_estimates WHERE id=?', next.id), 'approved');
});

test('a shipped fallback address is locked even when the order had no delivery plan', async () => {
  const id = await order();
  const e = await approveFreight(as.plant, as.finance, id, { qty: 20 });
  const allocation = db.val('SELECT id FROM allocations WHERE sales_order_id=?', id);
  ok(await ship(id, { quantities: { [allocation]: 20 } }));
  assert.equal((await read(id))[0].locked, true);
  assert.equal((await put('md', id, [])).status, 409);
  ok(await put('plant', id, [stop(e.location_id), stop(e.location_id === a ? b : a, 80)]));
});

test('adding the first destination invalidates an approval for a different fallback address', async () => {
  const id = await order();
  const e = await approveFreight(as.plant, as.finance, id);
  const status = () => db.val('SELECT status FROM freight_estimates WHERE id=?', e.id);
  ok(await put('md', id, []));
  assert.equal(status(), 'approved');
  ok(await put('md', id, [stop(e.location_id === a ? b : a)]));
  assert.equal(status(), 'superseded');
  assert.equal((await ship(id)).status, 409);
});

test('the dispatch editor is visible only for an eligible manager or director on an open order', async () => {
  require('./metro-data').installDom();
  const { state } = await import('../web/js/ui.js');
  const { dispatchLocations } = await import('../web/js/dispatch-locations.js');
  const show = (key, site_id, look = 'now', estimate = true) => {
    state.me = { user: { roles: [{ key }], site_id } };
    return dispatchLocations({}, { site: { id: site } }, { look }, { data: { can: { forward: true, estimate } } });
  };
  assert.equal(show('site_manager', site).textContent, 'Edit delivery locations');
  assert.equal(show('managing_director', null).tag, 'button');
  assert.equal(show('site_manager', site + 1), null);
  assert.equal(show('sales', site), null);
  assert.equal(show('site_manager', site, 'locked'), null);
  assert.equal(show('managing_director', site, 'done', false), null);
});
