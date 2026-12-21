'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');
const ctx = name => ({ user: require('../server/rbac').load(app.db.get('SELECT * FROM users WHERE email=?', name + '@visio.internal')) });
let app, id, report, KEYS;
before(async () => {
  app = await start();
  ({ report } = require('../server/stage-report'));
  ({ KEYS } = require('../server/stages'));
  id = app.db.val('SELECT id FROM sales_orders WHERE site_id=? LIMIT 1', ctx('plant').user.site_id);
});
after(() => app?.stop());
test('billing summary has a scoped route, order figures and typed stage details', async () => {
  const order = app.db.get('SELECT * FROM sales_orders WHERE id=?', id);
  for (const role of ['md', 'finance', 'quality']) {
    const client = await app.signIn(role);
    const { status, data } = await client.get(`/api/orders/${id}/report?stage=billing`);
    assert.equal(status, 200);
    const { header, stations, sections } = data;
    assert.equal(header.number, order.number);
    assert.equal(header.status, order.status);
    assert.equal(header.due_date, order.due_date);
    assert.ok(header.customer && header.plant && header.quantities.length);
    assert.ok(header.quantities.every(q => q.qty > 0 && q.uom));
    assert.ok(sections.every(s => 'by' in s && 'at' in s && s.facts.every(f => f[2])));
    assert.ok(!sections.some(s => s.stage === 'review'));
    assert.equal(sections.filter(s => s.current).map(s => s.stage).join(), role === 'quality' ? '' : 'billing');
    if (role === 'md') assert.deepEqual(stations.map(s => s.key), KEYS);
    if (role === 'quality') {
      assert.deepEqual(stations.map(s => s.key), ['materials', 'incoming', 'production', 'laboratory']);
      assert.doesNotMatch(JSON.stringify(data), /currency|order_value|amount|price|cost|money|CDF|INR|USD/i);
    } else {
      assert.equal(header.order_value, order.total / 100);
      assert.equal(header.currency, 'CDF');
      assert.deepEqual(sections[0].facts.find(f => f[0] === 'Order value'), ['Order value', header.order_value, 'money', header.currency]);
      const budget = sections.find(s => s.stage === 'budget');
      assert.ok(budget.facts.some(f => f[0] === 'Available' && f[2] === 'money' && f[3] === 'CDF'));
      assert.equal(budget.chart.type, 'donut');
    }
  }
});
test('the director report ends with the requested stage, which is its current card', () => {
  for (const stage of KEYS) {
    const { sections } = report(ctx('md'), id, stage);
    assert.deepEqual(sections.map(s => s.stage), KEYS.slice(0, KEYS.indexOf(stage) + 1));
    assert.deepEqual(sections.filter(s => s.current).map(s => s.stage), [stage]);
    // One vocabulary: every card carries the order line's own look, and a locked step has no owner or time.
    for (const s of sections) {
      assert.ok(['done', 'now', 'waiting', 'problem', 'locked', 'not_needed'].includes(s.look), s.look);
      if (s.look === 'locked') assert.deepEqual([s.by, s.at, s.facts, s.table], [null, null, [], undefined]);
    }
  }
  assert.throws(() => report(ctx('md'), id, 'unknown'));
});
test('quality receives only technical stages without financial fields or figures', () => {
  const r = report(ctx('quality'), id, 'dispatch');
  assert.deepEqual(r.sections.map(s => s.stage), ['materials', 'incoming', 'production', 'laboratory']);
  assert.doesNotMatch(JSON.stringify(r), /amount|budget|price|money|cost|CDF|INR/i);
});
test('batch readings carry units for Quality and stay out of the Finance verdict', () => {
  const row = app.db.get(`SELECT link.sales_order_id, l.code, i.* FROM order_links link
    JOIN work_orders w ON link.entity='work_orders' AND link.entity_id=w.id
    JOIN lots l ON l.id=w.lot_id JOIN inspections i ON i.lot_id=l.id WHERE i.brix IS NOT NULL LIMIT 1`);
  const lab = role => report(ctx(role), row.sales_order_id, 'billing').sections.find(s => s.stage === 'laboratory');
  const { columns, rows } = lab('quality').table;
  assert.deepEqual(columns, ['Batch', 'Status', 'Brix (°Bx)', 'pH', 'CO₂ (vol)', 'Fill (ml)', 'Microbiology']);
  assert.deepEqual(rows.find(r => r[0] === row.code), [row.code, row.result, row.brix, row.ph, row.co2, row.fill_ml, row.micro]);
  assert.equal(lab('finance').table, undefined);
});
test('finance sees a laboratory verdict only and plant sees the budget outcome only', () => {
  const lab = report(ctx('finance'), id, 'dispatch').sections.find(s => s.stage === 'laboratory');
  assert.match(lab.summary, /^(pending|pass|fail)$/);
  assert.deepEqual(lab.facts, []);
  assert.equal(lab.by, null);
  assert.equal(lab.at, null);
  assert.equal(lab.table, undefined);
  const budget = report(ctx('plant'), id, 'dispatch').sections.find(s => s.stage === 'budget');
  assert.deepEqual(budget.facts, []);
  assert.equal(budget.table, undefined);
  assert.throws(() => report(ctx('sales'), id, 'dispatch'));
});
test('the summary draws the vertical route, formats figures and navigates to visible cards', async t => {
  const dom = require('./metro-data');
  dom.installDom();
  Node.prototype.querySelectorAll = function(tag) { return dom.find(this, n => n.tag === tag); };
  const { state } = await import('../web/js/ui.js');
  state.me = { base_currency: 'CDF' };
  const { stageReport } = await import('../web/js/stage-report.js');
  const data = report(ctx('md'), id, 'billing');
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ data }) }));
  const node = stageReport(id, 'billing');
  await new Promise(resolve => setImmediate(resolve));
  const stops = dom.find(node, n => n.classes.includes('mline-btn'));
  const cards = dom.find(node, n => n.classes.includes('summary-card'));
  assert.equal(stops.length, 12);
  assert.equal(cards.length, 11);
  assert.equal(stops[11].disabled, true);
  assert.equal(stops[10].disabled, false);
  assert.equal(stops[3].disabled, false);
  let scrolled = false;
  const materials = dom.find(node, n => n.attrs['data-key'] === 'card-materials')[0];
  assert.equal(cards[0].attrs['data-key'], 'card-billing');
  materials.focus = () => {};
  materials.scrollIntoView = () => { scrolled = true; };
  stops[3].handlers.click();
  assert.ok(scrolled);
  assert.match(node.textContent, /CDF /);
  assert.match(node.textContent, /cases/);
  assert.doesNotMatch(node.textContent, /\d{4}-\d{2}-\d{2}|not_started|undefined|NaN|Laboratory/);
  assert.match(node.textContent, /Lab test/);
  // A budget with nothing requested is one ring of one colour: it is left out, so "Left after" is said once.
  assert.equal((node.textContent.match(/Left after/g) || []).length, 1);
  for (const cls of ['summary-figures', 'summary-facts', 'num']) assert.ok(dom.find(node, n => n.classes.includes(cls)).length, cls);
});
test('quality gets no money in any stage; finance budget view is advisory with a chart', () => {
  for (const stage of KEYS) assert.doesNotMatch(JSON.stringify(report(ctx('quality'), id, stage).sections), /amount|budget|price|cost|CDF|INR|"money"/i);
  const budget = report(ctx('finance'), id, 'dispatch').sections.find(s => s.stage === 'budget');
  if (budget?.facts.some(f => f[0] === 'Available')) {
    assert.deepEqual(budget.facts.map(f => f[0]).filter(l => ['Available', 'Requested', 'Left after'].includes(l)), ['Available', 'Requested', 'Left after']);
    assert.match(budget.summary, /budget|request/i);
  }
});
