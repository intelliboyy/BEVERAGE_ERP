'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const data = require('./metro-data.js');

data.installDom();
const BANNED_TEXT = /undefined|NaN|\[object|\bnull\b|\b(?:not_started|in_progress|awaiting_approval|on_hold)\b/;
const month = new Date().toISOString().slice(0, 7);
const ages = values => ['Not due', '1-30 days', '31-60 days', 'Over 60 days'].map((label, i) => ({ label, value: values[i] }));
const overview = () => ({
  currency: 'CDF', from: `${month}-01`, to: `${month}-28`, today: `${month}-28`,
  kpis: [['cash', 'Cash in bank', 9000000], ['in', 'Money in this month', 5000000], ['out', 'Money out this month', 2000000], ['profit', 'Profit this month', 3000000]]
    .map(([key, label, value]) => ({ key, label, value, change_pct: 10, series: [1, 2, value], href: '#/finance' })),
  cash_flow: [{ month, in: 5000000, out: 2000000, net: 3000000, closing: 9000000 }],
  owed_to_us: { total: 300, ageing: ages([100, 200, 0, 0]) }, we_owe: { total: 50, ageing: ages([50, 0, 0, 0]) },
  attention: [{ tone: 'bad', title: '2 overdue invoices', detail: 'Lubumbashi Retail', amount: 331296, href: '#/reports/receivables' },
    { tone: 'warn', title: '3 expenses to review', detail: 'Added by the team', amount: 5, href: '#/expenses?review=waiting' }]
});

let net, dash, money, invoices, products, status, calls;
const reset = () => {
  net = data.network(); dash = data.dashboard(); money = overview(); status = {}; calls = [];
  invoices = { rows: [{ date: `${month}-01`, subtotal: 300, fx_rate: 1, status: 'paid', _labels: { customer_id: 'Lubumbashi Retail' } }, { date: `${month}-01`, subtotal: 100, fx_rate: 1, status: 'open', _labels: { customer_id: 'Kin Depot' } }] };
  products = { rows: [{ product: 'Cola 500 ml', revenue: 300 }, { product: 'Orange Juice 1 L', revenue: 100 }] };
};
globalThis.fetch = async url => {
  calls.push(url);
  const [name, body] = [['/api/orders/network', net], ['/api/dashboard', dash], ['/api/finance/overview', money], ['/api/insights/invoices', invoices], ['/api/reports/revenue_by_product', products]].find(([path]) => url.startsWith(path)) || [];
  const code = status[name] || (name ? 200 : 404);
  return { ok: code < 400, status: code, json: async () => (code < 400 ? { data: body } : { error: { message: 'Not available' } }) };
};
const run = async () => {
  const ui = await import('../web/js/ui.js');
  ui.state.me = { csrf: 'x', base_currency: 'CDF', user: { name: 'Nadine Okoro', level: 1 }, can: { finance: true }, resources: [], reports: [] };
  const { mdHome } = await import('../web/js/md-home.js');
  const ctx = { state: {}, args: [], query: new URLSearchParams(), refresh: async () => {} };
  const [root] = await mdHome(ctx);
  return { root, ctx };
};
const part = (root, key) => data.find(root, n => n.attrs['data-key'] === key)[0];

test('the home is about the business: greeting, four figures, then one card per question', async () => {
  reset();
  const { root, ctx } = await run();
  assert.match(data.text(data.find(root, n => n.tag === 'h1')[0]), /^Good (morning|afternoon|evening), Nadine$/);
  for (const label of ['Cash in bank', 'Money in this month', 'Money out this month', 'Profit this month']) assert.ok(data.text(part(root, 'kpis')).includes(label), label);
  for (const key of ['cash', 'decisions', 'attention', 'orders', 'plants', 'product', 'customers', 'owed']) assert.ok(part(root, key), key);
  assert.doesNotMatch(data.text(root), BANNED_TEXT);
  assert.equal(ctx.state.dash, dash, 'the menu count reads the same dashboard');
});

test('orders are only counted here, with a way to their own tab; no order line is drawn', async () => {
  reset();
  const { root } = await run();
  const text = data.text(part(root, 'orders'));
  assert.match(text, /3\s*open orders/);
  assert.match(text, /On track\s*1/); assert.match(text, /Needs you\s*1/); assert.match(text, /Late\s*1/);
  assert.ok(data.find(root, n => n.tag === 'a' && n.getAttribute('href') === '#/progress').length);
  assert.equal(data.find(root, n => n.classes.includes('mline')).length, 0);
  assert.ok(!calls.some(url => url.includes('/lifecycle')));
});

test('one order that makes up most of the value is named', async () => {
  reset();
  net.orders[1].value = net.orders[0].value * 1000;
  assert.match(data.text(part((await run()).root, 'orders')), /Most of it is one order:\s*SO-0013/);
  net.orders[1].value = net.orders[0].value;
  assert.doesNotMatch(data.text(part((await run()).root, 'orders')), /Most of it/);
});

test('a decision can be taken from the home, and opens where it belongs', async () => {
  reset();
  dash.home.inbox.push({ id: 73, entity: 'expenses', title: 'Expense EX-00065 · Brimworks - Kinshasa', requester: 'Patricia Mbuyi', amount: 135000 });
  const { root } = await run();
  const rows = data.find(part(root, 'decisions'), n => n.tag === 'li');
  assert.equal(rows.length, 3);
  for (const row of rows) assert.deepEqual(data.find(row, n => n.tag === 'button').map(data.text), ['Approve', 'Reject']);
  const links = rows.map(row => data.find(row, n => n.tag === 'a')[0].getAttribute('href'));
  assert.deepEqual(links, ['#/order/12?at=budget', '#/approvals', '#/expenses?review=waiting']);
  assert.match(data.text(rows[2]), /Expense EX-00065\s*Patricia Mbuyi · Kinshasa/);
  assert.doesNotMatch(data.text(part(root, 'attention')), /to review/, 'the same expenses are not listed twice');
  assert.match(data.text(part(root, 'attention')), /2 overdue invoices/);
});

test('each plant lists its lines, and a stopped line says why', async () => {
  reset();
  const text = data.text(part((await run()).root, 'plants'));
  assert.match(text, /2 of 4 lines running/);
  assert.match(text, /Kinshasa.*Bottling line 1\s*Running.*Bottling line 2\s*Idle.*Lubumbashi.*Line B\s*Capper motor fault\s*Stopped/s);
});

test('sales by product and by customer show the same total and their shares', async () => {
  reset();
  const { root } = await run();
  assert.match(data.text(part(root, 'product')), /CDF 400.*Cola 500 ml.*75/s);
  assert.match(data.text(part(root, 'customers')), /CDF 400.*Lubumbashi Retail.*75.*Kin Depot.*25/s);
});

test('a part that cannot be read says so and leaves the others standing', async () => {
  reset();
  status = { '/api/dashboard': 500, '/api/finance/overview': 500, '/api/orders/network': 500, '/api/insights/invoices': 500, '/api/reports/revenue_by_product': 500 };
  let { root } = await run();
  for (const sentence of ['Decisions could not be loaded.', 'Plants could not be loaded.', 'Orders could not be loaded. Try again.', 'The money figures could not be loaded.', 'Sales could not be loaded right now.']) assert.ok(data.text(root).includes(sentence), sentence);
  assert.equal(data.find(root, n => n.tag === 'button' && data.text(n) === 'Try again').length, 6);
  status = { '/api/dashboard': 403, '/api/finance/overview': 403, '/api/orders/network': 403 };
  ({ root } = await run());
  assert.match(data.text(root), /Ask an administrator for access to approvals\..*Ask an administrator for access to sales orders\./s);
  assert.match(data.text(root), /Top customers/);
});

test('a quiet day reads calmly', async () => {
  reset();
  net.orders = []; dash = { home: { kind: 'decision', inbox: [], plants: [] } }; invoices = { rows: [] }; products = { rows: [] }; money.attention = [];
  const text = data.text((await run()).root);
  for (const sentence of ['No orders are open', 'You have no decisions waiting.', 'No plant lines to show.', 'Nothing needs your attention right now.', 'No product has been sold in the last 12 months.', 'No customer has been invoiced in the last 12 months.']) assert.ok(text.includes(sentence), sentence);
  assert.doesNotMatch(text, BANNED_TEXT);
});
