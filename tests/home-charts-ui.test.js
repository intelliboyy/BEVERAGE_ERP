'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const data = require('./metro-data.js');

data.installDom();
const setup = async () => {
  const ui = await import('../web/js/ui.js');
  ui.state.me = { csrf: 'x', base_currency: 'CDF', user: { name: 'Finance Head', level: 3, roles: [{ name: 'Finance Head' }] }, can: {}, reports: [], resources: [] };
  return { ui, hc: await import('../web/js/home-charts.js') };
};
const bad = text => assert.doesNotMatch(text, /undefined|NaN|\[object|null/);
const days = Array.from({ length: 14 }, (_, i) => ({ label: `2026-12-${String(i + 6).padStart(2, '0')}`, value: i * 100 }));
const budget = { month: '2026-12', currency: 'CDF', budget: 1000000, used: 400000, left: 600000, waiting: 150000,
  plants: [{ site_id: 1, plant: 'Kinshasa', budget: 600000, used: 400000, left: 200000, waiting: 150000 }, { site_id: 2, plant: 'Lubumbashi' }] };
const payload = () => ({ kind: 'close', budget,
  cards: [{ key: 'bank', label: 'Bank balance', value: 123456.5, format: 'money', tone: 'info', hint: '', href: '#/reports/balance_sheet', series: [] },
    { key: 'budget_left', label: 'Purchasing budget left', value: 600000, format: 'money', tone: 'good', hint: '', href: '#/r/requests', series: days },
    { key: 'rate', label: 'Plan reached', value: null, format: 'percent', tone: 'warn', hint: 'Last 14 days', href: null, series: [] }],
  charts: [
    { key: 'cash', type: 'pairs', title: 'Cash in and out', sub: '', format: 'money', names: ['In', 'Out'], href: null, rows: [{ label: '2026-11', a: 5000, b: 3000 }, { label: '2026-12', a: 7000, b: null }] },
    { key: 'budget', type: 'donut', title: 'Purchasing budget', sub: '', format: 'money', href: '#/r/requests', centre: ['600000', 'Left'], rows: [{ label: 'Used', value: 400000 }, { label: 'Available', value: 600000, tone: 'good' }] },
    { key: 'output', type: 'columns', title: 'Units made each day', sub: '', format: 'number', href: null, rows: days },
    { key: 'ageing', type: 'bars', title: 'Unpaid invoices by age', sub: '', format: 'money', href: null, rows: Array.from({ length: 10 }, (_, i) => ({ label: `Customer ${i}`, value: 100 * (i + 1) })) },
    { key: 'stock', type: 'gauge', title: 'Stock against reorder level', sub: '', format: 'number', href: null, rows: Array.from({ length: 8 }, (_, i) => ({ label: `Item ${i}`, value: 10 * i, target: 40, unit: 'kg', tone: i < 3 ? 'warn' : 'good' })) },
    { key: 'work_orders', type: 'donut', title: 'Work orders by stage', sub: '', format: 'number', href: null, centre: ['7', 'Total'], rows: [{ label: 'Planned', value: 3 }, { label: 'Done', value: 4 }] },
    { key: 'readings', type: 'control', title: 'Batch readings against limits', sub: 'Cola', format: 'number', href: null, lo: 10, hi: 12, unit: 'pH', rows: [{ label: '2026-12-01', value: 11 }, { label: '2026-12-02', value: 12.4 }] }] });

test('every chart type draws, the budget leads, dates read short, bars fold', async () => {
  const { hc } = await setup();
  const root = hc.homeChartsSection(payload(), 'CDF');
  const text = data.text(root);
  for (const t of ['Purchasing budget', 'Cash in and out', 'Units made each day', 'Unpaid invoices by age', 'Stock against reorder level', 'Work orders by stage', 'Batch readings against limits']) assert.ok(text.includes(t), t);
  bad(text);
  const keys = data.find(root, n => n.attrs['data-key']?.startsWith('hc-card-')).map(n => n.attrs['data-key']);
  assert.equal(keys[0], 'hc-card-budget_left');
  const charts = data.find(root, n => n.tag === 'figure').map(n => n.attrs['data-key']);
  assert.equal(charts[0], 'hc-budget');
  assert.ok(text.includes('19 Dec') && text.includes('Nov') && !text.includes('2026-12-19'));
  assert.ok(text.includes('Others'));
  assert.ok(text.includes('CDF 123,456.50') && text.includes('Not available'));
  assert.ok(text.includes('Approved requests and orders are taken off as soon as Finance approves them.'));
  assert.ok(text.includes('CDF 600,000.00') && text.includes('CDF 150,000.00') && text.includes('No budget set'));
  assert.ok(data.find(root, n => n.tag === 'details').length >= 6);
});

test('budget ring: used, waiting and free add up to the whole; waiting is lighter and inside left', async () => {
  const { hc } = await setup();
  const p = hc.budgetParts(budget);
  assert.equal(Math.round(p.usedLen + p.waitLen + p.freeLen), 100);
  assert.equal(Math.round(p.usedLen), 40);
  assert.equal(Math.round(p.waitLen), 15);
  const over = hc.budgetParts({ ...budget, used: 1200000, left: -200000, waiting: 50000 });
  assert.equal(over.over, 200000);
  assert.equal(over.usedLen, 100);
  assert.equal(over.waitLen + over.freeLen, 0);
});

test('overspent budget says by how much; a missing budget falls back to the plain donut or nothing', async () => {
  const { hc } = await setup();
  const p = payload();
  p.budget = { ...budget, used: 1200000, left: -200000, plants: [] };
  const text = data.text(hc.homeChartsSection(p, 'CDF'));
  assert.match(text, /Over budget by CDF 200,000\.00/);
  bad(text);
  const none = payload();
  none.budget = null;
  const t2 = data.text(hc.homeChartsSection(none, 'CDF'));
  assert.ok(t2.includes('Purchasing budget'));
  bad(t2);
});

test('empty rows, null values and bad shapes give plain messages, never broken text', async () => {
  const { hc } = await setup();
  const empty = { kind: 'x', budget: null, cards: [{ key: 'a', label: 'A', value: 0, format: 'number', tone: 'odd', series: null }], charts: ['donut', 'bars', 'columns', 'pairs', 'gauge', 'control'].map(type => ({ key: type, type, title: type + ' chart', rows: [], lo: null, hi: null })) };
  const text = data.text(hc.homeChartsSection(empty));
  assert.match(text, /Nothing recorded yet/);
  assert.match(text, /No readings yet/);
  bad(text);
  const nulls = { cards: [], charts: [{ key: 'c', type: 'columns', title: 'C', format: 'money', rows: [{ label: '2026-12', value: null }, { label: '2026-11', value: 5 }] }, { key: 'd', type: 'donut', title: 'D', rows: [{ label: 'A', value: null }], centre: null }, { key: 'z', type: 'mystery', title: 'Z', rows: null }] };
  bad(data.text(hc.homeChartsSection(nulls)));
  assert.equal(hc.homeChartsSection(null), null);
  assert.equal(hc.homeChartsSection({}), null);
  assert.equal(hc.homeChartsSection({ cards: [], charts: [] }), null);
});

test('a failed request gives null; a good one gives the data', async () => {
  const { hc } = await setup();
  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: { message: 'x' } }) });
  assert.equal(await hc.loadHomeCharts(), null);
  globalThis.fetch = async () => { throw new Error('offline'); };
  assert.equal(await hc.loadHomeCharts(), null);
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: payload() }) });
  assert.equal((await hc.loadHomeCharts()).kind, 'close');
});

test('stable keys: the same data twice gives the same keys, so a live refresh patches in place', async () => {
  const { hc } = await setup();
  const keys = () => data.find(hc.homeChartsSection(payload(), 'CDF'), n => n.attrs['data-key']).map(n => n.attrs['data-key']);
  assert.deepEqual(keys(), keys());
});

test('dates', async () => {
  const { hc } = await setup();
  assert.equal(hc.dateLabel('2026-12-19'), '19 Dec');
  assert.equal(hc.dateLabel('2026-12'), 'Dec');
  assert.equal(hc.dateLabel('Line 1'), 'Line 1');
});
