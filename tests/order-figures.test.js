'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const data = require('./metro-data.js');

data.installDom();
const BANNED_TEXT = /undefined|NaN|\[object|\bnull\b|Infinity/;
const load = async () => {
  const ui = await import('../web/js/ui.js');
  ui.state.me = { csrf: 'x', base_currency: 'CDF', user: { name: 'Nadine Okoro', level: 1 }, can: { finance: true }, resources: [], reports: [] };
  return import('../web/js/order-figures.js');
};
const now = new Date('2026-12-20T10:00:00Z');
const order = (id, extra = {}) => ({ id, number: `SO-${id}`, customer: 'Kin Depot', site: { id: 1, name: 'Brimworks - Kinshasa' }, currency: 'CDF', value: 1000, cost_so_far: 100, expected_profit: 400, due_date: '2026-12-10', closed_at: null, ...extra });
const finished = [
  order(1, { closed_at: '2026-12-09T08:00:00Z', customer: 'Lubumbashi Retail', site: { id: 2, name: 'Brimworks - Lubumbashi' } }),
  order(2, { closed_at: '2026-12-12T08:00:00Z', value: 3000 }),
  order(3, { closed_at: '2026-11-02T08:00:00Z', due_date: '2026-11-05' }),
  order(4, { closed_at: '2025-11-30T08:00:00Z' })
];

test('the figures add up: finished per month, on time and per plant', async () => {
  const f = await load();
  const months = f.finishedByMonth(finished, now);
  assert.equal(months.length, 12);
  assert.equal(months.at(-1).value, 2, 'two finished in December');
  assert.equal(months.at(-1).worth, 4000);
  assert.equal(months.at(-2).value, 1);
  assert.equal(months.reduce((t, m) => t + m.value, 0), 3, 'the order a year ago falls outside the window');
  assert.deepEqual(f.onTime(finished), { total: 4, on_time: 3, late: 1, percent: 75 });
  const plants = f.byPlant([...finished, order(5)]);
  assert.deepEqual(plants.map(p => [p.label, p.count, p.value, p.profit]), [['Kinshasa', 4, 6000, 1600], ['Lubumbashi', 1, 1000, 400]]);
  assert.equal(f.byPlant([order(6, { expected_profit: null })])[0].profit, null, 'no profit is shown to someone who may not see it');
});

test('open orders are counted at their step, and every step of the line is listed', async () => {
  const f = await load();
  const net = data.network();
  const steps = f.byStep(net.orders, net.stations);
  assert.equal(steps.length, 12);
  assert.equal(steps.reduce((t, s) => t + s.value, 0), net.orders.length);
  assert.ok(steps.some(s => s.value === 0), 'empty steps stay');
});

test('time left: soonest first, late in red and soon in amber', async () => {
  const f = await load();
  const rows = f.dueRows([order(1, { days_left: 9 }), order(2, { days_left: -2 }), order(3, { days_left: 2 }), order(4, { days_left: null })]);
  assert.deepEqual(rows.map(r => [r.label, r.tone]), [['SO-2', 'late'], ['SO-3', 'soon'], ['SO-1', 'ok']]);
});

test('the charts draw with their numbers on them and without broken text', async () => {
  const f = await load();
  const net = data.network();
  const open = data.text(f.openCharts(net.orders, net.stations)) + data.text(f.openFigures(net.orders));
  for (const words of ['Where the open orders are', 'Time left before the due date', 'Value and expected margin of each order', 'Open orders', 'Due in 7 days']) assert.ok(open.includes(words), words);
  const history = data.text(f.historyCharts([...finished, order(5)], now));
  assert.match(history, /Delivered on time.*75%/s);
  assert.match(history, /Orders by plant.*Kinshasa.*Lubumbashi/s);
  assert.match(history, /Biggest customers by order value/);
  const money = data.text(f.moneyCharts([
    { plant: 'Brimworks - Kinshasa', customer: 'Kin Depot', sales: 800, profit: 200, received: 600, outstanding: 200 },
    { plant: 'Brimworks - Lubumbashi', customer: 'Lubumbashi Retail', sales: 200, profit: -20, received: 200, outstanding: 0 }]));
  assert.match(money, /Sales and profit by plant.*Kinshasa/s);
  assert.match(money, /Most profitable customers.*Kin Depot.*25%.*margin/s);
  assert.match(money, /Paid so far.*80%/s);
  for (const text of [open, history, money]) assert.doesNotMatch(text, BANNED_TEXT);
});

test('nothing to show draws nothing, rather than an empty frame', async () => {
  const f = await load();
  assert.equal(f.openCharts([], []), null);
  assert.equal(f.historyCharts([]), null);
  assert.equal(f.moneyCharts([{ sales: 1 }]), null);
  assert.match(data.text(f.historyCharts([order(1)], now)), /No order has finished yet\./);
});

test('a share too small to round still shows it is there', async () => {
  const f = await load();
  const text = data.text(f.historyCharts([order(1, { value: 1e9, customer: 'A' }), order(2, { value: 1, customer: 'B' })], now));
  assert.match(text, /under 1%/);
});
