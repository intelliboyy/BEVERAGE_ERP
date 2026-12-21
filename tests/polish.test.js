'use strict';
// Regression guards for the front-end polish pass: closed orders, whole francs, list defaults, decision card, current-stage card.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const data = require('./metro-data.js');
const { start } = require('./helpers');

data.installDom();
let app;
before(async () => { app = await start(); });
after(() => app?.stop());

test('a settled order has a closing date and no days late', async () => {
  const { dueText } = await import('../web/js/metro.js');
  assert.equal(dueText(-467, '2025-09-10', '2025-09-10T00:00:00.000Z'), 'Closed 10 Sep 2025');
  assert.equal(dueText(-3, '2026-12-01'), '3 days late');
  const md = await app.signIn('md');
  const id = app.db.val("SELECT id FROM sales_orders WHERE status = 'dispatched' ORDER BY id LIMIT 1");
  app.db.run("UPDATE sales_orders SET settled_at = '2025-09-10', due_date = '2025-01-01' WHERE id = ?", id);
  const { data: closed } = await md.get('/api/orders/network?closed=1');
  const row = closed.orders.find(o => o.id === id);
  assert.equal(row.days_left, null);
  assert.equal(row.closed_at, '2025-09-10');
  assert.equal(typeof row.value, 'number');
  assert.equal(row.currency, 'CDF');
  const { data: life } = await md.get(`/api/orders/${id}/lifecycle`);
  assert.equal(life.order.days_left, null);
  assert.equal(life.order.closed_at, '2025-09-10');
  const open = closed.orders.find(o => !o.closed_at && o.days_left != null);
  if (open) assert.equal(typeof open.days_left, 'number');
});

test('money is whole francs on screen, unit rates keep their decimals, and sentences follow', async () => {
  const ui = await import('../web/js/ui.js');
  const { t } = await import('../web/js/i18n.js');
  ui.state.me = { base_currency: 'CDF' };
  assert.equal(ui.format(130411.78, 'money', 'CDF'), 'CDF 130,412');
  assert.equal(ui.format(0.2, 'money', 'CDF'), 'CDF 0');
  assert.equal(ui.format(-1250.5, 'money', 'CDF'), 'CDF -1,250');
  assert.equal(ui.rate(3200, 'CDF/L'), '3,200 CDF/L');
  assert.equal(t('Freight FE-00010 is CDF 130,411.78'), 'Freight FE-00010 is CDF 130,412');
  ui.state.currency = 'USD';
  assert.equal(ui.rate(3200, 'CDF/L'), '1.14 USD/L');
  assert.equal(ui.format(2800, 'money', 'CDF'), '$1.00');
  assert.equal(ui.format('2026-12-21T00:00:00.000Z', 'datetime'), '21 Dec 2026');
  ui.state.currency = null;
});

test('a record list opens on every record, never on one status that hides them', async () => {
  const { listDefaults } = await import('../web/js/records.js');
  const q = listDefaults({ name: 'status', options: ['quarantine', 'available'] });
  assert.equal(q.f_status, '');
  assert.equal(listDefaults(null).f_status, '');
  assert.equal(listDefaults({ name: 'result' }).f_result, '');
});

test('the decision card says what is approved, with units and the shown currency', async () => {
  const ui = await import('../web/js/ui.js');
  ui.state.me = { base_currency: 'CDF' };
  const { decisionFacts } = await import('../web/js/stage-report.js');
  const rows = decisionFacts({ location: 'Distribution Nsanga SARL - Likasi', qty: 1200, plate: 'HK 3309 AE', condition_pct: 94, distance_km: 146.1, amount: 130411.78 }, 'bottle');
  assert.deepEqual(rows, [['Delivery location', 'Distribution Nsanga SARL - Likasi'], ['Quantity', '1,200 bottles'], ['Vehicle', 'HK 3309 AE'], ['Condition', '94%'], ['Distance', '146.1 km'], ['Estimate', 'CDF 130,412']]);
  // Money is withheld from a role that cannot see it, so the row is left out rather than shown empty.
  assert.equal(decisionFacts({ location: 'Likasi', qty: 1, amount: null }, 'bottle').at(-1)[1], null);
});

test('expected margin is net revenue less estimated cost, the same figure the home shows', async () => {
  const { marginOf } = await import('../web/js/order-logic.js');
  assert.deepEqual(marginOf({ revenue: { net: 1974000 }, estimated: { total: 693780 } }), { amount: 1280220, pct: 64.9 });
  assert.deepEqual(marginOf({ revenue: { net: null }, estimated: { total: 1 } }), { amount: null, pct: null });
  const md = await app.signIn('md');
  const id = app.db.val("SELECT id FROM sales_orders WHERE status NOT IN ('cancelled') ORDER BY id DESC LIMIT 1");
  const report = (await md.get(`/api/orders/${id}/report?stage=dispatch`)).data.header;
  const costs = (await md.get(`/api/orders/${id}/costs`)).data;
  assert.equal(report.expected_margin, Math.round((costs.revenue.net - costs.estimated.total) * 1000) / 1000);
  assert.equal(report.estimated_cost, costs.estimated.total);
  const quality = (await (await app.signIn('quality')).get(`/api/orders/${id}/report?stage=dispatch`)).data.header;
  assert.equal(quality.net_revenue, undefined);
  assert.equal(quality.expected_margin, undefined);
});

test('the opened step is the current card and a step that cannot start is one line', async () => {
  const { report } = require('../server/stage-report');
  const { KEYS } = require('../server/stages');
  const rbac = require('../server/rbac');
  const user = rbac.load(app.db.get('SELECT * FROM users WHERE email = ?', 'md@visio.internal'));
  const id = app.db.val("SELECT id FROM sales_orders WHERE status = 'draft' OR status = 'confirmed' ORDER BY id DESC LIMIT 1");
  const early = report({ user }, id, 'review');
  assert.deepEqual(early.sections.map(s => s.stage), KEYS);
  const locked = early.sections.filter(s => s.look === 'locked');
  assert.ok(locked.length > 0);
  for (const s of locked) assert.ok(s.locked_by === null || typeof s.locked_by === 'string');
  assert.ok(early.sections.every(s => s.look !== 'locked' || (s.by === null && s.at === null)));
  assert.equal(early.sections.filter(s => s.current).length, 1);
});

test('months read as words on axes and in tables', async () => {
  const { monthLabel } = await import('../web/js/viz.js');
  assert.equal(monthLabel('2026-06'), 'Jun 26');
  assert.equal(monthLabel('2026-06', true), 'Jun 2026');
  assert.equal(monthLabel('soon'), 'soon');
});
