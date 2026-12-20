'use strict';
// Contract v5: freight is estimated, forwarded and approved before a shipment, and posted once at the approved amount.
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, clearOrder, approveFreight } = require('./helpers');

let app, db, kin, lub, product, customer;
const as = {};
test.before(async () => {
  app = await start();
  db = app.db;
  for (const n of ['md', 'finance', 'plant', 'lubumbashi', 'quality', 'sales', 'worker']) as[n] = await app.signIn(n);
  kin = db.val("SELECT id FROM sites WHERE code='KIN'");
  lub = db.val("SELECT id FROM sites WHERE code='LUB'");
  product = db.val("SELECT id FROM items WHERE code='RFN500'");
  customer = db.val("SELECT id FROM customers WHERE city='Matadi'");
  db.run('UPDATE customers SET credit_limit = 99999999999999');
});
test.after(() => app?.stop());
// Each test starts with every vehicle back at its plant.
test.beforeEach(() => db.run("UPDATE vehicles SET status='available'"));

const ok = (r, what = '') => { assert.ok(r.status < 300, `${what} ${r.status} ${r.error?.message || ''}`); return r.data; };
const refused = (r, status, what) => assert.equal(r.status, status, `${what} ${r.error?.message || ''}`);
async function ready(qty, locations) {
  const id = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty }], ...(locations && { locations }) })).id;
  ok(await as.md.act('sales_orders', id, 'assign', { site_id: kin }));
  clearOrder(id);
  ok(await as.plant.act('sales_orders', id, 'allocate'));
  return id;
}
const dispatch = (id, input = {}, who = 'plant') => as[who].act('sales_orders', id, 'dispatch', input);
const count = (sql, ...p) => db.val('SELECT COUNT(*) FROM ' + sql, ...p);

test('nothing leaves until the freight is approved, whatever the request says', async () => {
  const id = await ready(100);
  const url = `/api/orders/${id}/freight`;
  const bypass = { historyImport: true, history: true, legacyNumber: true, amount: 1, freight_amount: 1, freight_estimate_id: 999999 };
  refused(await dispatch(id), 409, 'no estimate');
  refused(await dispatch(id, bypass, 'md'), 409, 'request fields open nothing');
  const raw = await as.plant.post(`/api/r/sales_orders/${id}/actions/dispatch`, { version: db.val('SELECT version FROM sales_orders WHERE id=?', id), historyImport: true, input: {} });
  refused(raw, 409, 'nor does the body');
  const before = [count('journals'), count('expenses')];
  const e = ok(await as.plant.post(url + '/estimate', { amount: 1, status: 'approved', distance_km: 1, breakdown: [], forwarded_by: 1 }));
  assert.deepEqual([count('journals'), count('expenses')], before, 'an estimate posts nothing');
  assert.equal(e.status, 'draft');
  assert.equal(e.forwarded_by, null);
  assert.ok(e.amount > 1000, 'the server works out the amount');
  assert.equal(Math.round(e.breakdown.reduce((s, l) => s + l.amount, 0) * 100), Math.round(e.amount * 100));
  assert.deepEqual(e.breakdown.map(l => l.key), ['distance', 'road', 'fuel_use', 'fuel_price', 'condition', 'load', 'driver', 'tolls', 'wear', 'risk']);
  refused(await dispatch(id), 409, 'draft');
  refused(await as.finance.post(`/api/freight/${e.id}/decide`, { decision: 'approved', note: 'Early' }), 409, 'not forwarded yet');
  ok(await as.plant.post(`/api/freight/${e.id}/forward`, { amount: 2 }));
  assert.ok(db.val("SELECT COUNT(*) FROM notifications n JOIN users u ON u.id=n.user_id WHERE u.email='finance@visio.internal' AND n.link=? AND n.title LIKE 'Freight%'", `#/order/${id}`), 'Finance is told');
  refused(await dispatch(id), 409, 'pending');
  ok(await as.finance.post(`/api/freight/${e.id}/decide`, { decision: 'approved', note: 'Agreed', amount: 3 }));
  assert.equal(db.val('SELECT amount FROM freight_estimates WHERE id=?', e.id), Math.round(e.amount * 100), 'no request changes the amount');
  const view = ok(await as.plant.get(url));
  assert.deepEqual(Object.keys(view).sort(), ['can', 'destinations', 'estimates', 'needed']);
  assert.equal(view.needed, false);
  assert.equal(view.estimates[0].plate, db.val('SELECT plate FROM vehicles WHERE id=?', e.vehicle_id));
  const shipped = ok(await dispatch(id));
  const d = db.get('SELECT * FROM dispatches WHERE id=?', shipped.dispatch_id);
  assert.deepEqual([d.freight_estimate_id, d.vehicle_id, d.location_id], [e.id, e.vehicle_id, e.location_id]);
  refused(await as.finance.post(`/api/freight/${e.id}/decide`, { decision: 'rejected', note: 'Late' }), 409, 'already used');
});

test('whoever forwards never decides, and other plants and roles stay out', async () => {
  const id = await ready(50);
  const estimate = async () => ok(await as.plant.post(`/api/orders/${id}/freight/estimate`, {})).id;
  const decide = (who, e, decision = 'approved') => as[who].post(`/api/freight/${e}/decide`, { decision, note: 'Checked' });
  const first = await estimate();
  refused(await as.lubumbashi.get(`/api/orders/${id}/freight`), 404, 'other plant reads');
  refused(await as.lubumbashi.post(`/api/orders/${id}/freight/estimate`, {}), 404, 'other plant estimates');
  refused(await as.lubumbashi.post(`/api/freight/${first}/forward`, {}), 404, 'other plant forwards');
  for (const who of ['finance', 'sales', 'quality', 'worker']) assert.ok([403, 404].includes((await as[who].post(`/api/freight/${first}/forward`, {})).status), who);
  ok(await as.plant.post(`/api/freight/${first}/forward`, {}));
  for (const who of ['plant', 'sales', 'quality', 'worker']) assert.ok([403, 404].includes((await decide(who, first)).status), who);
  refused(await as.finance.post(`/api/freight/${first}/decide`, { decision: 'approved' }), 400, 'a decision needs its reason');
  refused(await as.finance.post(`/api/freight/${first}/decide`, { decision: 'used', note: 'x' }), 400, 'only approve or reject');
  ok(await decide('md', first, 'rejected'));
  refused(await dispatch(id), 409, 'rejected');

  const second = await estimate();
  ok(await as.md.post(`/api/freight/${second}/forward`, {}));
  assert.equal(ok(await as.md.get(`/api/orders/${id}/freight`)).can.decide, false);
  refused(await decide('md', second), 403, 'the Managing Director forwarded it');
  assert.equal(ok(await as.finance.get(`/api/orders/${id}/freight`)).can.decide, true);
  ok(await decide('finance', second));
  ok(await dispatch(id));
});

test('approved freight reaches the ledger and the order cost exactly once', async () => {
  const id = await ready(80);
  const e = await approveFreight(as.plant, as.finance, id);
  const first = ok(await dispatch(id, { client_key: 'once' }));
  assert.deepEqual(ok(await dispatch(id, { client_key: 'once' })), first, 'sending twice ships once');
  const d = db.get('SELECT * FROM dispatches WHERE id=?', first.dispatch_id);
  const minor = Math.round(e.amount * 100);
  assert.deepEqual([db.val('SELECT amount FROM expenses WHERE id=?', d.freight_expense_id), db.val('SELECT status FROM expenses WHERE id=?', d.freight_expense_id)], [minor, 'approved']);
  const ledger = () => db.val(`SELECT SUM(l.debit-l.credit) FROM journal_lines l JOIN journals j ON j.id=l.journal_id JOIN accounts a ON a.id=l.account_id
    WHERE a.code='5600' AND j.ref_type='expenses' AND j.ref_id=?`, d.freight_expense_id);
  assert.equal(ledger(), minor);
  assert.equal(count("approvals WHERE entity='expenses' AND entity_id=?", d.freight_expense_id), 0, 'it was approved as freight already');
  refused(await as.md.act('dispatches', d.id, 'freight', { amount: 5000 }), 409, 'the manual entry is closed');
  assert.ok(!JSON.stringify(ok(await as.finance.get('/api/r/dispatches/' + d.id)).actions).includes('freight'));
  ok(await as.plant.act('dispatches', d.id, 'deliver', { delivered_on: '2026-12-20', received_by: 'Desk' }));
  assert.equal(db.val('SELECT status FROM vehicles WHERE id=?', e.vehicle_id), 'available');
  const invoice = db.get('SELECT * FROM invoices WHERE sales_order_id=?', id);
  ok(await as.finance.act('invoices', invoice.id, 'receipt', { amount: invoice.total / 100 }));
  ok(await as.finance.act('sales_orders', id, 'settle', { note: 'Agrees' }));
  const costs = ok(await as.md.get(`/api/orders/${id}/costs`));
  assert.equal(costs.incurred.freight, e.amount);
  assert.equal(costs.entries.filter(x => x.component === 'freight').length, 1);
  assert.equal(costs.reconciliation.difference, 0);
  assert.equal(ledger(), minor);
});

test('a change of quantity, destination or vehicle needs a fresh approval', async () => {
  const stops = [];
  for (const [name, city] of [['North store', 'Matadi'], ['Port store', 'Boma']]) stops.push(ok(await as.md.post('/api/locations', { name, city, customer_id: customer })).id);
  const id = await ready(100, stops.map(location_id => ({ location_id, qty: 50 })));
  const allocation = db.val('SELECT id FROM allocations WHERE sales_order_id=?', id);
  const e = await approveFreight(as.plant, as.finance, id, { location_id: stops[0], qty: 40 });
  const other = db.val("SELECT id FROM vehicles WHERE home_site_id=? AND id<>? AND capacity_kg>100", kin, e.vehicle_id);
  const quantities = { [allocation]: 40 };
  refused(await dispatch(id), 409, 'the whole order');
  refused(await dispatch(id, { quantities: { [allocation]: 41 } }), 409, 'more');
  refused(await dispatch(id, { quantities, location_id: stops[1] }), 409, 'elsewhere');
  refused(await dispatch(id, { quantities, vehicle_id: other }), 409, 'another vehicle');
  refused(await dispatch(id, { quantities, vehicle: 'ZZ 0000' }), 409, 'another plate');
  db.update('vehicles', e.vehicle_id, { status: 'maintenance' });
  refused(await dispatch(id, { quantities }), 409, 'a vehicle off the road');
  db.update('vehicles', e.vehicle_id, { status: 'available' });
  ok(await dispatch(id, { quantities, location_id: stops[0], vehicle_id: e.vehicle_id, freight_estimate_id: e.id }));
  refused(await dispatch(id, { quantities: { [allocation]: 40 }, freight_estimate_id: e.id }), 409, 'an approval is used once');
  for (const input of [{ qty: 11, location_id: stops[0] }, { qty: -1 }, { qty: 'x' }, { location_id: 99999999 }, { vehicle_id: 'one' }]) {
    refused(await as.plant.post(`/api/orders/${id}/freight/estimate`, input), 400, JSON.stringify(input));
  }
  const away = db.val('SELECT id FROM vehicles WHERE home_site_id=? LIMIT 1', lub);
  refused(await as.plant.post(`/api/orders/${id}/freight/estimate`, { vehicle_id: away }), 409, "another plant's vehicle");
});

test('two destinations, two shipments, one invoice', async () => {
  const stops = [];
  for (const [name, lat, lon] of [['Depot A', -5.8, 13.4], ['Depot B', -5.85, 13.05]]) stops.push(ok(await as.md.post('/api/locations', { name, lat, lon, customer_id: customer })).id);
  assert.equal(ok(await as.md.post('/api/locations', { name: 'depot a', lat: -5.8, lon: 13.4, customer_id: customer })).id, stops[0], 'the same place is found again');
  const short = [{ location_id: stops[0], qty: 60 }, { location_id: stops[1], qty: 30 }];
  refused(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 100 }], locations: short }), 400, 'every unit has a destination');
  const id = await ready(100, [{ location_id: stops[0], qty: 60 }, { location_id: stops[1], qty: 40 }]);
  assert.deepEqual(ok(await as.md.get(`/api/orders/${id}/locations`)).map(l => [l.location_id, l.qty]), [[stops[0], 60], [stops[1], 40]]);
  const allocation = db.val('SELECT id FROM allocations WHERE sales_order_id=?', id);
  await approveFreight(as.plant, as.finance, id, { location_id: stops[0] });
  const one = ok(await dispatch(id, { quantities: { [allocation]: 60 }, location_id: stops[0] }));
  assert.equal(one.invoice_id, undefined);
  assert.equal(count('invoices WHERE sales_order_id=?', id), 0);
  const trip = ok(await as.plant.get('/api/freight/overview')).trips.find(t => t.dispatch_id === one.dispatch_id);
  assert.equal(trip.to.name, 'Depot A');
  assert.ok(trip.duration_s >= 2 && trip.duration_s <= 5 && trip.started_at && trip.route.length >= 2);
  // With no place named, the next estimate goes to the place that still waits for its load.
  const next = ok(await as.plant.get(`/api/orders/${id}/freight`));
  assert.deepEqual(next.destinations, [{ location_id: stops[1], name: 'Depot B', left: 40, open: false }]);
  const { id: estimate, location_id } = ok(await as.plant.post(`/api/orders/${id}/freight/estimate`));
  assert.equal(location_id, stops[1]);
  ok(await as.plant.post(`/api/freight/${estimate}/forward`, { note: 'Load checked' }));
  // It is listed for whoever may decide it, never for the person who forwarded it, and leaves the list once decided.
  const listed = async who => ok(await as[who].get('/api/approvals')).freight.some(f => f.id === estimate && f.order_id === id);
  assert.deepEqual([await listed('finance'), await listed('md'), await listed('plant')], [true, true, false]);
  const waiting = ok(await as.finance.get('/api/dashboard')).home.approvals.count;
  ok(await as.finance.post(`/api/freight/${estimate}/decide`, { decision: 'approved', note: 'Agreed' }));
  assert.equal(await listed('finance'), false);
  assert.equal(ok(await as.finance.get('/api/dashboard')).home.approvals.count, waiting - 1);
  const two = ok(await dispatch(id, { location_id: stops[1] }));
  assert.ok(two.invoice_id);
  assert.equal(count('invoices WHERE sales_order_id=?', id), 1);
  assert.equal(count('dispatches WHERE invoice_id=?', two.invoice_id), 2);
  assert.equal(db.val('SELECT SUM(qty) FROM invoice_lines WHERE invoice_id=?', two.invoice_id), 100);
  assert.equal(count('dispatches WHERE sales_order_id=? AND freight_expense_id IS NOT NULL', id), 2);
});

test('search is paged, filtered and kept to what each person may see', async () => {
  const total = count('sales_orders');
  const seen = new Set();
  for (let page = 1; page <= Math.ceil(total / 50); page++) {
    const r = ok(await as.md.get(`/api/search/orders?size=50&page=${page}`));
    assert.equal(r.total, total);
    r.rows.forEach(row => seen.add(row.id));
  }
  assert.equal(seen.size, total);
  const mine = ok(await as.plant.get('/api/search/orders?size=100'));
  assert.equal(mine.total, count('sales_orders WHERE site_id=?', kin));
  assert.ok(mine.rows.every(r => db.val('SELECT site_id FROM sales_orders WHERE id=?', r.id) === kin));
  for (const [who, site] of [['plant', kin], ['lubumbashi', lub]]) {
    const fleet = ok(await as[who].get('/api/search/vehicles'));
    assert.equal(fleet.total, count('vehicles WHERE home_site_id=?', site));
    const view = ok(await as[who].get('/api/freight/overview'));
    assert.ok(view.vehicles.every(v => v.home_site_id === site));
    assert.ok(view.trips.every(t => db.val('SELECT site_id FROM dispatches WHERE id=?', t.dispatch_id) === site));
  }
  refused(await as.worker.get('/api/search/customers'), 403, 'no customer access');
  refused(await as.worker.get('/api/freight/overview'), 403, 'no freight access');
  refused(await as.md.get('/api/search/users'), 404, 'unknown kind');
  for (const q of ['page=0', 'page=x', 'size=-1', 'page=1.5']) refused(await as.md.get('/api/search/items?' + q), 400, q);
  assert.equal(ok(await as.md.get('/api/search/items?size=5000')).size, 100);
  assert.equal(ok(await as.md.get('/api/search/items?q=' + encodeURIComponent("%' OR 1=1 --"))).total, 0);
  const item = ok(await as.md.get('/api/search/items?q=nectar, 500')).rows.find(r => r.id === product);
  assert.deepEqual(Object.keys(item.extra).sort(), ['excise_rate', 'gst_rate', 'price', 'role', 'uom']);
  assert.equal(item.extra.role, 'final_product');
});

test('ten thousand customers stay searchable', () => {
  const search = require('../server/destinations').search;
  const user = require('../server/rbac').load(db.get("SELECT * FROM users WHERE email='md@visio.internal'"));
  db.run('SAVEPOINT many');
  try {
    for (let i = 0; i < 10000; i++) db.insert('customers', { name: 'Bulk ' + String(i).padStart(5, '0') });
    const t = Date.now();
    const r = search({ user }, 'customers', { q: 'Bulk', page: 500, size: 20 });
    assert.deepEqual([r.total, r.rows.length, r.rows[0].label], [10000, 20, 'Bulk 09980']);
    assert.ok(Date.now() - t < 500);
  } finally { db.run('ROLLBACK TO many'); db.run('RELEASE many'); }
});

test('vehicles carry their details, and every photo is served', async () => {
  const { rows } = ok(await as.md.get('/api/search/vehicles'));
  assert.equal(rows.length, 8);
  for (const r of rows) {
    assert.deepEqual(Object.keys(r.extra).sort(), ['capacity_kg', 'condition_pct', 'photo', 'plate', 'status', 'summary']);
    assert.ok(ok(await as.md.get('/api/r/vehicles/' + r.id)).record.driver);
  }
  const photos = [...db.all('SELECT DISTINCT photo FROM vehicles'), ...db.all('SELECT photo FROM users WHERE photo IS NOT NULL')].map(r => r.photo);
  assert.ok(photos.length >= 8);
  for (const photo of new Set(photos)) {
    const res = await fetch(app.base + photo);
    assert.equal(res.status, 200, photo);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
  }
  const { user } = ok(await as.plant.get('/api/me'));
  assert.match(user.photo, /^\/img\/people\/\d\.jpg$/);
  assert.deepEqual(Object.keys(user.employee).sort(), ['code', 'department', 'designation', 'join_date', 'site']);
});

test('places: coordinates are checked, suggestions and the nearest plant use distance', async () => {
  for (const bad of [{ lat: 91, lon: 0 }, { lat: 0, lon: 181 }, { lat: 'x', lon: 1 }, { lat: 1 }]) refused(await as.md.post('/api/locations', { name: 'Nowhere', ...bad }), 400, JSON.stringify(bad));
  refused(await as.plant.post('/api/locations', { name: 'Mine' }), 403, 'needs the right to create orders');
  const near = ok(await as.md.get('/api/nearest-plant?city=Likasi'));
  assert.equal(near.site_id, lub);
  assert.deepEqual(near.others.map(o => o.site_id), [kin]);
  const s = ok(await as.md.get('/api/locations/suggest?q=Gombe&lat=-4.32&lon=15.31'));
  assert.deepEqual(Object.keys(s).sort(), ['matches', 'nearest', 'recent']);
  assert.ok(s.matches.some(m => m.label === 'Gombe' && m.distance_km < 10));
  const foreign = db.val('SELECT id FROM locations WHERE customer_id<>? LIMIT 1', customer);
  refused(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 1 }], locations: [{ location_id: foreign }] }), 400, "another customer's place");
});

test('a recipe request tells the plant manager, Quality and the Managing Director', async () => {
  const id = ok(await as.sales.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 10 }], recipe_request: { note: 'Less sucrose' } })).id;
  const told = db.all("SELECT u.email FROM notifications n JOIN users u ON u.id=n.user_id WHERE n.link=? AND n.title LIKE '%needs a new recipe%'", `#/order/${id}`).map(r => r.email.split('@')[0]).sort();
  assert.deepEqual(told, ['md', 'plant', 'quality']);
});

test('downloads take the language and currency from the address or a header, within the allowed lists', async () => {
  const { FORMATS } = require('../server/exports');
  const make = FORMATS.csv.make, pdf = FORMATS.pdf.make;
  const got = [];
  FORMATS.csv.make = t => { got.push([t.lang, t.cur]); return make(t); };
  FORMATS.pdf.make = t => { got.push([t.lang, t.cur]); return pdf(t); };
  try {
    const invoice = db.val('SELECT MAX(id) FROM invoices'), note = db.val('SELECT MAX(id) FROM dispatches');
    ok(await as.md.get('/api/export/customers?lang=fr&cur=USD'));
    ok(await as.md.get('/api/export/customers', { lang: 'fr', cur: 'INR' }));
    ok(await as.md.get('/api/export/customers?lang=de&cur=EUR'));
    ok(await as.md.get('/api/reports/balance_sheet?format=csv&lang=en&cur=CDF'));
    ok(await as.md.get(`/api/print/dispatches/${note}?lang=fr&cur=USD`));
    ok(await as.md.get(`/api/print/invoices/${invoice}?lang=fr&cur=USD`));
  } finally { FORMATS.csv.make = make; FORMATS.pdf.make = pdf; }
  assert.deepEqual(got, [['fr', 'USD'], ['fr', 'INR'], [undefined, undefined], ['en', 'CDF'], ['fr', 'USD'], ['fr', undefined]]);
});

test('suggested places say whose they are, so a place of another customer is never sent with an order', async () => {
  const rows = ok(await as.md.get('/api/locations/suggest?q=')).matches;
  const owned = rows.find(r => r.customer_id);
  assert.ok(owned, 'a customer place is suggested');
  const other = db.val('SELECT id FROM customers WHERE id<>? LIMIT 1', owned.customer_id);
  const copy = ok(await as.md.post('/api/locations', { name: owned.label, address: owned.address, city: owned.city, lat: owned.lat, lon: owned.lon, customer_id: other }));
  assert.notEqual(copy.id, owned.id);
  assert.equal(copy.customer_id, other);
});
