'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const data = require('./metro-data.js');

data.installDom();
const BANNED_TEXT = /undefined|NaN|\[object|\bnull\b|\b(?:not_started|in_progress|awaiting_approval|not_required|on_hold)\b/;
const classOf = (node, name) => node.classes.includes(name);
const has = (node, name) => data.find(node, n => classOf(n, name));

let net;
let dash;
let status = {};
const calls = [];
globalThis.fetch = async (url) => {
  calls.push(url);
  const reply = (code, body) => ({ ok: code < 400, status: code, json: async () => (code < 400 ? { data: body } : { error: { message: 'Not available' } }) });
  if (url.startsWith('/api/orders/network')) {
    if (status.network) return reply(status.network);
    return reply(200, url.includes('closed=1') ? { ...net, orders: [data.order({ id: 9, number: 'SO-0009', stations: data.stations('none'), days_left: -12 })] } : net);
  }
  if (/\/api\/orders\/\d+\/lifecycle/.test(url)) return reply(status.lifecycle || 200, data.lifecycle(net.orders.find(o => o.id === Number(url.match(/orders\/(\d+)/)[1])) || net.orders[0]));
  if (url === '/api/dashboard') return status.dashboard ? reply(status.dashboard) : reply(200, dash);
  return reply(404);
};

async function load() {
  const ui = await import('../web/js/ui.js');
  ui.state.me = { csrf: 'x', base_currency: 'CDF', user: { name: 'Nadine Okoro', level: 1 }, resources: [{ key: 'sales_orders', can: { create: true }, fields: [] }] };
  return { ...(await import('../web/js/md-home.js')), ui };
}
const reset = () => { net = data.network(); dash = data.dashboard(); status = {}; calls.length = 0; };
const ctx = () => ({ state: {}, args: [], query: new URLSearchParams(), refresh: async () => {} });
const run = async (c = ctx()) => { const { mdHome } = await load(); const [root] = await mdHome(c); return { root, c }; };

test('the home reads: greeting with one summary line, the most urgent order large, the others compact', async () => {
  reset();
  const { root } = await run();
  const text = data.text(root);
  assert.match(data.text(data.find(root, n => n.tag === 'h1')[0]), /^Good (morning|afternoon|evening), Nadine$/);
  assert.match(text, /3 open orders: 1 on track · 1 needs you · 1 late/);
  const feature = data.find(root, n => classOf(n, 'mdh-feature'))[0];
  assert.match(data.text(feature), /Cola 500 ml/, 'the problem order is the large one');
  assert.match(data.text(feature), /12,000 bottles/);
  assert.match(data.text(feature), /Lubumbashi Retail/);
  assert.match(data.text(feature), /Batch B-0231 failed the taste test\./);
  assert.match(data.text(feature), /A new batch is needed before dispatch\./);
  assert.match(data.text(feature), /Waiting since 5 hours ago/);
  assert.match(data.text(feature), /1 day late/);
  const action = data.find(feature, n => classOf(n, 'mdh-action'));
  assert.equal(action.length, 1, 'one main button');
  assert.equal(data.text(action[0]), 'Open the batch');
  const money = data.text(data.find(feature, n => classOf(n, 'mdh-money'))[0]);
  assert.match(money, /Value\s*CDF 8,400,000\.00/);
  assert.match(money, /Cost so far\s*CDF 2,150,000\.00/);
  assert.match(money, /Expected profit\s*CDF 3,100,000\.00/);
  assert.equal(data.find(feature, n => n.tag === 'li' && classOf(n, 'mline-stop')).length, 12);
  const others = data.find(root, n => classOf(n, 'mdh-list'))[0].children;
  assert.equal(others.length, 2);
  assert.match(data.text(others[0]), /Orange Juice 1 L/, 'waiting for me comes before running');
  assert.match(data.text(others[1]), /Sparkling Water 1\.5 L/);
  assert.match(text, /See all orders/);
  assert.doesNotMatch(text, BANNED_TEXT);
});

test('at most five other orders are listed', async () => {
  reset();
  net.orders = Array.from({ length: 9 }, (_, i) => data.order({ id: 30 + i, number: `SO-${30 + i}`, at: 'production', look: 'now', needs_me: false, days_left: 5 + i, headline: { sentence: 'Running.', next: '', holder: null, since: null, tone: 'info', action: null } }));
  const { root } = await run();
  assert.equal(data.find(root, n => classOf(n, 'mdh-list'))[0].children.length, 5);
});

test('opening a stop shows its panel in place: sentence, who, when, records with links, files, cost', async () => {
  reset();
  const c = ctx();
  c.state.md = { orderId: 12, stop: 'budget' };
  const { root } = await run(c);
  const panel = data.find(root, n => n.attrs.id === 'md-panel')[0];
  const text = data.text(panel);
  assert.match(text, /Budget approved/);
  assert.match(text, /waiting for a decision/);
  assert.match(text, /Held by\s*Finance head/);
  assert.match(text, /Since\s*2 days ago/);
  assert.match(text, /Cost at this step\s*CDF 1,680,000\.00/);
  const links = data.find(panel, n => n.tag === 'a').map(n => n.getAttribute('href'));
  assert.ok(links.includes('#/r/requests/41') && links.includes('#/r/requests/42'), links.join(' '));
  assert.ok(links.includes('#/order/12?at=budget'), 'the full order opens at this stop');
  assert.ok(links.some(href => href.startsWith('/api/files/9')), 'files are listed');
  assert.ok(calls.some(url => url === '/api/orders/12/lifecycle'));
  const line = data.find(root, n => classOf(n, 'mline') && classOf(n, 'full'))[0];
  assert.equal(data.find(line, n => n.getAttribute('data-key') === 'stop-budget')[0].getAttribute('aria-expanded'), 'true');
});

test('a locked stop says what has to happen first', async () => {
  reset();
  const c = ctx();
  c.state.md = { orderId: 13, stop: 'dispatch' };
  const { root } = await run(c);
  assert.match(data.text(data.find(root, n => n.attrs.id === 'md-panel')[0]), /This step opens after Lab test\. Lab test must be finished first\./);
});

test('a stop that is not one of the twelve is ignored and the panel stays closed', async () => {
  reset();
  const c = ctx();
  c.state.md = { orderId: 12, stop: 'procurement' };
  const { root } = await run(c);
  assert.equal(data.find(root, n => n.attrs.id === 'md-panel').length, 0);
  assert.equal(c.state.md.stop, null);
});

test('the chosen order is kept; a closed one falls back to the most urgent', async () => {
  reset();
  const c = ctx();
  c.state.md = { orderId: 14, stop: null };
  let { root } = await run(c);
  assert.match(data.text(data.find(root, n => classOf(n, 'mdh-feature'))[0]), /Sparkling Water/);
  c.state.md = { orderId: 999, stop: null };
  ({ root } = await run(c));
  assert.match(data.text(data.find(root, n => classOf(n, 'mdh-feature'))[0]), /Cola 500 ml/);
});

test('decisions and plants come from the dashboard payload; each plant is one line', async () => {
  reset();
  const { root } = await run();
  const decisions = data.find(root, n => n.attrs['data-key'] === 'mdh-decisions')[0];
  assert.match(data.text(decisions), /Needs your decision/);
  const rows = data.find(decisions, n => n.tag === 'li');
  assert.equal(rows.length, 2);
  for (const row of rows) assert.deepEqual(data.find(row, n => n.tag === 'button' || (n.tag === 'a' && classOf(n, 'btn'))).map(data.text), ['Approve', 'Reject', 'Open']);
  assert.ok(data.find(rows[0], n => n.tag === 'a').some(a => a.getAttribute('href') === '#/order/12?at=budget'));
  const plants = data.find(root, n => n.attrs['data-key'] === 'mdh-plants')[0];
  const lines = data.find(plants, n => n.tag === 'li');
  assert.equal(lines.length, 2);
  assert.match(data.text(lines[0]), /Kinshasa\s*1 running\s*1 idle/);
  assert.match(data.text(lines[1]), /Lubumbashi\s*1 running\s*0 idle\s*1 stopped\s*Line B: Capper motor fault/);
});

test('with no open order: a calm welcome, one large New order button and the last finished order', async () => {
  reset();
  net.orders = [];
  net.summary = { open: 0, on_track: 0, needs_me: 0, late: 0 };
  const { root } = await run();
  const welcome = data.find(root, n => classOf(n, 'mdh-welcome'))[0];
  assert.match(data.text(welcome), /No orders are open/);
  const buttons = data.find(root, n => n.tag === 'button' && data.text(n) === 'New order');
  assert.equal(buttons.length, 1);
  assert.ok(classOf(buttons[0], 'mdh-big'));
  assert.match(data.text(welcome), /Last finished order/);
  assert.match(data.text(welcome), /Finished/);
  assert.equal(data.find(root, n => classOf(n, 'mdh-feature')).length, 0);
});

test('New order is offered only to someone who may create sales orders', async () => {
  reset();
  const { ui } = await load();
  ui.state.me.resources = [{ key: 'sales_orders', can: { create: false }, fields: [] }];
  const { mdHome } = await import('../web/js/md-home.js');
  const [root] = await mdHome(ctx());
  assert.equal(data.find(root, n => n.tag === 'button' && data.text(n) === 'New order').length, 0);
});

test('missing fields read "Not available", never undefined or a raw state', async () => {
  reset();
  net.orders = [{ id: 5, number: 'SO-5', at: 'budget', stations: data.stations('budget', 'waiting').map(({ key, look }) => ({ key, look })) }];
  delete net.summary;
  const { root } = await run();
  const text = data.text(root);
  assert.match(text, /Product not available/);
  assert.match(text, /Value\s*Not available/);
  assert.match(text, /Cost so far\s*Not available/);
  assert.match(text, /Expected profit\s*Not available/);
  assert.match(text, /1 open order/);
  assert.doesNotMatch(text, BANNED_TEXT);
  net.orders = [{ id: 6, number: 'SO-6', stations: [] }];
  const again = await run();
  assert.equal(data.find(again.root, n => n.tag === 'li' && classOf(n, 'mline-stop')).length, 12);
  assert.doesNotMatch(data.text(again.root), BANNED_TEXT);
});

test('no access, load failure and an empty dashboard each give one sentence and a next step', async () => {
  reset();
  status = { network: 403 };
  let { root } = await run();
  assert.match(data.text(root), /Ask an administrator for access to sales orders\./);
  status = { network: 500 };
  ({ root } = await run());
  assert.match(data.text(root), /Orders could not be loaded\. Try again\./);
  assert.ok(data.find(root, n => n.tag === 'button' && data.text(n) === 'Try again').length);
  reset();
  status = { dashboard: 500 };
  ({ root } = await run());
  assert.match(data.text(root), /Decisions could not be loaded\./);
  assert.match(data.text(root), /Plants could not be loaded\./);
  assert.match(data.text(root), /Cola 500 ml/, 'orders still show when the dashboard fails');
  reset();
  dash = { home: { kind: 'decision', inbox: [], plants: [] } };
  ({ root } = await run());
  assert.match(data.text(root), /You have no decisions waiting\./);
  assert.match(data.text(root), /No plant lines to show\./);
  reset();
  status = { dashboard: 403 };
  ({ root } = await run());
  assert.match(data.text(root), /Ask an administrator for access to approvals\./);
});

test('the lifecycle is read only when a stop is open, and live refresh reads again', async () => {
  reset();
  const c = ctx();
  await run(c);
  assert.equal(calls.filter(url => url.includes('/lifecycle')).length, 0);
  c.state.md.stop = 'budget';
  c.state.md.reuse = true;
  const before = calls.length;
  await run(c);
  assert.equal(calls.slice(before).filter(url => url.includes('/network')).length, 0, 'choosing a stop does not reload the whole page');
  assert.equal(calls.slice(before).filter(url => url.includes('/lifecycle')).length, 1);
  await run(c);
  assert.ok(calls.slice(before).filter(url => url.includes('/network')).length >= 1, 'a refresh reads the orders again');
});

test('headline actions that are links render as links and everything else as one button', async () => {
  reset();
  const c = ctx();
  c.state.md = { orderId: 12 };
  const { root } = await run(c);
  const action = data.find(root, n => classOf(n, 'mdh-action'))[0];
  assert.equal(action.tag, 'a');
  assert.equal(action.getAttribute('href'), '#/order/12?at=budget');
  net.orders[0].headline.action = { label: 'Approve the budget', kind: 'action', entity: 'requests', id: 41, action: 'approve' };
  const next = await run(c);
  const button = data.find(next.root, n => classOf(n, 'mdh-action'))[0];
  assert.equal(button.tag, 'button');
  assert.equal(data.text(button), 'Approve the budget');
  net.orders[0].headline.action = null;
  const none = await run(c);
  assert.equal(data.find(none.root, n => classOf(n, 'mdh-action')).length, 0);
});
