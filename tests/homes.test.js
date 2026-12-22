'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const data = require('./metro-data.js');

data.installDom();
const KEYS = ['sales_orders', 'dispatches', 'purchase_orders', 'supplier_bills', 'invoices', 'payments', 'requests', 'items', 'lots', 'stock_moves', 'production_lines', 'bom_lines', 'work_orders', 'specs', 'inspections', 'deviations', 'customers', 'suppliers', 'accounts', 'payroll_runs', 'expenses'];
const REPORTS = ['order_profitability', 'unbilled_dispatches', 'budget_vs_actual'];
const as = async (level, name, can = {}, drop = []) => {
  const ui = await import('../web/js/ui.js');
  ui.state.approvals = { visible: true, count: 2 };
  ui.state.me = { csrf: 'x', base_currency: 'CDF', user: { name, level, roles: [{ name }] }, can, reports: REPORTS.map(key => ({ key })),
    resources: KEYS.filter(k => !drop.includes(k)).map(key => ({ key, label: key, can: { view: true, create: true, edit: true } })) };
  return { ui, nav: await import('../web/js/nav.js') };
};
// A group that opens in the menu (Accounting, Organization) is a box: its name is on the box.
const labels = nav => nav.menu().children.map(a => (typeof a.children[0] === 'string' ? a.children[0] : a.attrs['data-area']));
const tabsOf = (nav, route) => { const bar = nav.tabBar(route); return bar ? bar.children.map(a => data.text(a)) : []; };

test('Managing Director menu: plain areas with the money first, no area over four tabs', async () => {
  const { nav } = await as(1, 'Managing Director', { plant: true, finance: true });
  assert.deepEqual(labels(nav), ['Home', 'Finance', 'Accounting', 'Orders', 'Approvals', 'Plants and forecast', 'Map', 'Recipes', 'Organization', 'All records']);
  for (const route of ['/', '/network', '/plant', '/geo', '/all']) assert.ok(tabsOf(nav, route).length <= 4);
  for (const route of ['/progress', '/network', '/order-charts', '/order/7']) assert.deepEqual(tabsOf(nav, route), ['Order progress', 'All orders', 'Order charts']);
});

test('Plant, Finance and Quality menus', async () => {
  let r = await as(3, 'Plant Manager', { plant: true, shift: true }, ['accounts', 'payroll_runs', 'customers', 'invoices', 'payments', 'supplier_bills']);
  assert.deepEqual(labels(r.nav), ['Home', 'Orders', 'Materials and purchasing', 'Production', 'Dispatch', 'Expenses', 'Recipes']);
  r = await as(3, 'Finance Head', { finance: true });
  assert.deepEqual(labels(r.nav), ['Home', 'Finance', 'Accounting', 'Orders', 'Approvals', 'Supplier bills', 'Organization']);
  r = await as(3, 'Quality Manager', { qualityWrite: true, quality: true, plant: true }, ['accounts', 'payroll_runs', 'sales_orders']);
  assert.deepEqual(labels(r.nav).filter(x => x !== 'Orders'), ['Home', 'Incoming materials', 'Batch testing', 'Expenses', 'Recipes']);
  for (const route of ['/r/lots', '/r/inspections']) assert.ok(tabsOf(r.nav, route).length <= 4);
});

test('the search box follows the short menu, and All records lists what the Managing Director may open', async () => {
  const { ui, nav } = await as(1, 'Managing Director', { plant: true });
  assert.ok(nav.FOCUSED);
  const { recordGroups } = await import('../web/js/all-records.js');
  const titles = recordGroups().map(g => g.title);
  assert.ok(titles.includes('Selling') && titles.includes('Buying and stock'));
  assert.ok(recordGroups().every(g => g.places.every(p => p.path.startsWith('#/') && p.about)));
  assert.equal(ui.palette.source().find(e => e.path === '#/r/invoices').label, 'Open Invoices');
});

test('dates read as 9 Oct 2026 with no time-zone shift; other values stay as they are', async () => {
  const { ui } = await as(1, 'Managing Director');
  assert.equal(ui.format('2026-10-09', 'date'), '9 Oct 2026');
  assert.equal(ui.format('2026-01-01T23:30:00-11:00', 'date'), '1 Jan 2026');
  assert.equal(ui.format('not a date', 'date'), 'not a date');
  assert.equal(ui.format(null, 'date'), '–');
});

test('role home: next step from the headline, empty state says what comes next, missing orders are not invented', async () => {
  const { ui } = await as(3, 'Plant Manager', { plant: true });
  const { roleHome } = await import('../web/js/role-home.js');
  const net = data.network();
  let fail = false;
  globalThis.fetch = async url => fail ? { ok: false, status: 500, json: async () => ({ error: { message: 'x' } }) }
    : { ok: true, status: 200, json: async () => ({ data: url.includes('network') ? net : {} }) };
  const dash = { home: { kind: 'command', subtitle: 'Today', receipts: [], jobs: [] } };
  const ctx = { state: {}, refresh() {} };
  net.orders = net.orders.slice(0, 2).map(o => ({ ...o, needs_me: false, headline: { ...o.headline, action: null } }));
  let [root] = await roleHome(dash, ctx);
  assert.match(data.text(root), /Your next step/);
  assert.match(data.text(root), /Nothing is waiting for you/);
  assert.match(data.text(root), /Your orders/);
  net.orders[0].needs_me = true; net.orders[0].stations = data.stations('materials', 'now');
  [root] = await roleHome(dash, ctx);
  assert.match(data.text(root), /Open the order/);
  fail = true;
  [root] = await roleHome(dash, ctx);
  assert.match(data.text(root), /Orders could not be loaded/);
  assert.doesNotMatch(data.text(root), /undefined|NaN|\[object/);
  void ui;
});

const win = { from: '2026-01-01', to: '2026-12-19', keys: Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`) };
const invoices = [
  { date: '2026-02-10', subtotal: 100, fx_rate: 1, status: 'paid', _labels: { customer_id: 'A' } },
  { date: '2026-02-20', subtotal: 50, fx_rate: 2, status: 'open', _labels: { customer_id: 'B' } },
  { date: '2026-12-01', subtotal: 300, fx_rate: 1, status: 'partial', _labels: { customer_id: 'A' } },
  { date: '2025-01-01', subtotal: 999, fx_rate: 1, status: 'paid', _labels: { customer_id: 'Old' } },
  { date: '2026-03-01', subtotal: 5, fx_rate: 1, status: 'cancelled', _labels: { customer_id: 'C' } }
];

test('charts: month, customer and product totals all equal the same sales total; folding keeps the total', async () => {
  const c = await import('../web/js/charts.js');
  const total = rows => rows.reduce((t, r) => t + r.value, 0);
  assert.equal(total(c.byMonth(invoices, win)), 500);
  assert.equal(total(c.byCustomer(invoices, win)), 500);
  const report = { rows: Array.from({ length: 9 }, (_, i) => ({ product: `P${i}`, revenue: 10 * (i + 1) })) };
  const products = c.byProduct(report);
  assert.equal(products.length, 6);
  assert.equal(products.at(-1).label, 'Others');
  assert.equal(total(products), 450);
  assert.equal(c.costParts({ incurred: { material: 3, conversion: 2, freight: 0 } }).reduce((t, r) => t + r.value, 0), 5);
  assert.deepEqual(c.plantCover([{ site: { name: 'Brimworks - Kinshasa' }, data: { rows: [{ on_hand: 5, inbound: 0, demand: 9 }, { on_hand: 9, inbound: 0, demand: 1 }] } }]), [{ label: 'Kinshasa', enough: 1, short: 1, total: 2 }]);
});

test('charts section: titles, table view, link and a plain message when there is no data', async () => {
  const { ui } = await as(1, 'Managing Director');
  const c = await import('../web/js/charts.js');
  const full = c.glanceSection({ win, invoices: { data: { rows: invoices } }, products: { data: { rows: [{ product: 'RFN500', revenue: 500 }] } }, costs: { data: { incurred: { material: 3, conversion: 2, freight: 0 } } },
    plans: [], latest: { id: 7, number: 'SO-7' }, orders: data.network().orders, stages: data.network().stations }, 'CDF');
  const text = data.text(full);
  for (const title of ['Sales by month', 'Sales by product', 'Sales by customer', 'Open orders by step', 'Cost of the latest order']) assert.ok(text.includes(title), title);
  assert.ok(data.find(full, n => n.tag === 'details').length >= 5);
  assert.ok(data.find(full, n => n.tag === 'a' && n.attrs.href === '#/r/invoices').length);
  const none = c.glanceSection({ win, invoices: { data: { rows: [] } }, products: { error: new Error('x') }, costs: { data: null }, plans: [], latest: null, orders: [], stages: [] }, 'CDF');
  assert.match(data.text(none), /No sales have been invoiced/);
  assert.match(data.text(none), /Sales could not be loaded/);
  assert.doesNotMatch(data.text(none), /undefined|NaN|\[object/);
  void ui;
});

test('plurals, and Quality keeps "Your orders" only when the server returns them, with no access message', async () => {
  const { quantity, roleHome } = await import('../web/js/role-home.js');
  assert.equal(quantity(50000, 'bottle'), '50,000 bottles');
  assert.equal(quantity(1, 'case'), '1 case');
  assert.equal(quantity(20, 'kg'), '20 kg');
  await as(3, 'Quality Manager', { qualityWrite: true, quality: true }, ['accounts', 'payroll_runs']);
  const net = data.network();
  let status = 200;
  globalThis.fetch = async url => status !== 200 ? { ok: false, status, json: async () => ({ error: { message: 'no' } }) }
    : { ok: true, status: 200, json: async () => ({ data: url.includes('network') ? net : url.includes('recipes') ? { items: [], versions: {} } : {} }) };
  const dash = { home: { kind: 'release', quality: { quarantine: [] } } };
  const ctx = { state: {}, refresh() {} };
  let [root] = await roleHome(dash, ctx);
  assert.match(data.text(root), /Your orders/);
  status = 403;
  [root] = await roleHome(dash, ctx);
  assert.doesNotMatch(data.text(root), /Your orders|administrator/);
});

test('a sign-off action on the next step becomes a button, not a link', async () => {
  await as(3, 'Quality Manager', { qualityWrite: true, quality: true }, ['accounts', 'payroll_runs']);
  const { roleHome } = await import('../web/js/role-home.js');
  const net = data.network();
  net.orders = [data.order({ id: 21, at: 'laboratory', look: 'waiting', needs_me: true, headline: { sentence: 'The stock batches need your approval.', next: '', holder: null, since: null, tone: 'warn', action: { label: 'Approve the stock batches', kind: 'action', entity: 'orders', action: 'signoff', prefill: { stage: 'laboratory' } } } })];
  globalThis.fetch = async url => ({ ok: true, status: 200, json: async () => ({ data: url.includes('network') ? net : url.includes('recipes') ? { items: [], versions: {} } : {} }) });
  const [root] = await roleHome({ home: { kind: 'release', quality: { quarantine: [] } } }, { state: {}, refresh() {} });
  const go = data.find(root, n => n.classes.includes('rh-go'))[0];
  assert.equal(go.tag, 'button');
  assert.equal(data.text(go), 'Approve the stock batches');
});
