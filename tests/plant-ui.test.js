'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const data = require('./metro-data.js');

data.installDom();
const BANNED = /undefined|\bNaN\b|\[object|\bnull\b|\b(?:[Dd]emo|[Ss]ample|[Dd]ummy|[Pp]laceholder)\b/;
const text = n => data.text(n);
const all = (n, f) => data.find(n, f);
const classOf = (n, c) => n.classes.includes(c);
const buttons = n => all(n, x => x.tag === 'button' || (x.tag === 'a' && classOf(x, 'btn'))).map(text);
const flat = nodes => ({ tag: 'div', attrs: {}, children: [nodes].flat(Infinity).filter(Boolean), get classes() { return []; }, get textContent() { return this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); } });

const iso = off => { const d = new Date(); d.setDate(d.getDate() + off); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const today = iso(0);

const line = (id, over = {}) => ({ id, name: `Line ${id}`, site_id: 1, site: 'Kinshasa', status: 'running', issue: null, canStop: false, canStart: false, needsResolution: false, ticket: null,
  wo: { id: 10 + id, number: `WO-00${id}`, product: 'Cola 500 ml', qty: 4000, good: 1500, status: 'in_progress' }, queue: [], todayGood: 1200, weekGood: 6000, weekPlanned: 8000, ...over });
const plantData = (over = {}) => ({
  today, days: [-6, -5, -4, -3, -2, -1, 0, 1, 2, 3].map(iso), sites: [{ id: 1, name: 'Kinshasa' }, { id: 2, name: 'Lubumbashi' }],
  lines: [line(1, { canStop: true }), line(2, { status: 'down', issue: 'Capper: motor fault', canStart: true, needsResolution: true, ticket: 5 }), line(3, { status: 'idle', wo: null, weekPlanned: 0, weekGood: 0, todayGood: 0 })],
  orders: [
    { id: 11, number: 'WO-001', line_id: 1, status: 'in_progress', date: today, completed_on: null, qty: 4000, good: 1500, product: 'Cola 500 ml' },
    { id: 12, number: 'WO-002', line_id: 1, status: 'completed', date: iso(-1), completed_on: today, qty: 3000, good: 2900, product: 'Orange 1 L' },
    { id: 13, number: 'WO-003', line_id: 2, status: 'planned', date: iso(1), completed_on: null, qty: 2000, good: 0, product: 'Water 1.5 L' }],
  assets: [{ id: 1, name: 'Filler', line_id: 1, health: 92, next_pm_date: iso(3), down: null }, { id: 2, name: 'Capper', line_id: 2, health: 70, next_pm_date: iso(-2), down: 5 }, { id: 3, name: 'Boiler', line_id: null, health: 85, next_pm_date: null, down: null }],
  materials: [{ site_id: 1, name: 'Sugar', uom: 'kg', kind: 'raw', reorder: 100, value: 80 }, { site_id: 1, name: 'Bottles', uom: 'pcs', kind: 'pack', reorder: 1000, value: 5000 }],
  readings: [{ product: 'Cola 500 ml', date: iso(-2), brix: 10.5, co2: 3.1, ph: 3.2, fill_ml: 500, brix_min: 10, brix_max: 11, co2_min: 3, co2_max: 3.5, ph_min: 3, ph_max: 3.5, fill_min: 495, fill_max: 505 },
    { product: 'Cola 500 ml', date: iso(-1), brix: 12, co2: 3.1, ph: 3.2, fill_ml: 500, brix_min: 10, brix_max: 11, co2_min: 3, co2_max: 3.5, ph_min: 3, ph_max: 3.5, fill_min: 495, fill_max: 505 }],
  incoming: [{ id: 1, number: 'PO-0001', status: 'approved', allocation: 'pending', site_id: 1, site: 'Kinshasa', supplier: 'Sucre SARL', expected_date: iso(4), total: 120000, items: 'Sugar', canAllocate: true, canAnswer: true }],
  ...over
});
const EMPTY = { today, days: [], sites: [], lines: [], orders: [], assets: [], materials: [], readings: [], incoming: [] };

let plant, rows;
globalThis.fetch = async url => {
  if (url.startsWith('/api/plant')) return { ok: true, status: 200, json: async () => ({ data: plant }) };
  if (url.startsWith('/api/insights/')) return { ok: true, status: 200, json: async () => ({ data: { rows } }) };
  if (/^\/api\/r\/work_orders\/\d+/.test(url)) return { ok: true, status: 200, json: async () => ({ data: { record: { id: 11 }, actions: [{ key: 'complete', label: 'Complete order' }, { key: 'cancel', label: 'Cancel' }] } }) };
  return { ok: false, status: 404, json: async () => ({ error: { message: 'No' } }) };
};
const ctx = () => ({ state: {}, args: [], query: new URLSearchParams(), refresh: async () => {} });
const ui = () => import('../web/js/ui.js');
async function as(resources = ['purchase_orders', 'work_orders', 'tickets']) {
  const u = await ui();
  u.state.me = { csrf: 'x', base_currency: 'CDF', user: { name: 'Plant', level: 3 }, resources: resources.map(key => ({ key, can: { view: true, create: true } })) };
}
const fieldsOf = spec => spec.split(' ').map(s => { const [name, type, label] = s.split(':'); return { name, type, label: label || name }; });

test('plant live: figures, line cards and every control are drawn when the server allows them', async () => {
  plant = plantData(); await as();
  const { plantLive } = await import('../web/js/plant-live.js');
  const page = flat(await plantLive(ctx()));
  const t = text(page);
  assert.doesNotMatch(t, BANNED);
  assert.match(t, /Lines running/); assert.match(t, /1 of 3/); assert.match(t, /Cases made today/); assert.match(t, /2,400/);
  assert.equal(all(page, n => classOf(n, 'pz-fig')).length, 4);
  assert.equal(all(page, n => classOf(n, 'lc') && n.attrs['data-key']?.startsWith('card-')).length, 3);
  const labels = buttons(page);
  for (const want of ['Stop line', 'Start line', 'Accept', 'Reject', 'Allocate to plant']) assert.ok(labels.includes(want) || labels.some(l => l === want), `${want} is drawn`);
  assert.ok(all(page, n => n.tag === 'svg' && /Lines running/.test(n.attrs['aria-label'] || '')).length, 'ring has a text alternative');
  assert.match(t, /Material levels/); assert.match(t, /Reorder now/);
});

test('plant live: controls the server forbids are absent; empty plant and missing fields stay tidy', async () => {
  plant = plantData({ lines: plantData().lines.map(l => ({ ...l, canStart: false, canStop: false })), incoming: plantData().incoming.map(o => ({ ...o, canAllocate: false, canAnswer: false })), materials: [] });
  await as(['work_orders']);
  const { plantLive } = await import('../web/js/plant-live.js');
  let page = flat(await plantLive(ctx()));
  const labels = buttons(page);
  for (const gone of ['Stop line', 'Start line', 'Accept', 'Reject', 'Allocate to plant', 'Report breakdown']) assert.ok(!labels.includes(gone), `${gone} is not drawn`);
  assert.doesNotMatch(text(page), BANNED);
  plant = { ...EMPTY, lines: [line(1, { wo: null, queue: [], weekPlanned: 0, weekGood: 0, todayGood: 0, status: 'idle' })] };
  page = flat(await plantLive(ctx()));
  assert.doesNotMatch(text(page), BANNED);
  assert.match(text(page), /No work scheduled/);
});

test('schedule, equipment health and control charts: strip on top, board below, empty states', async () => {
  plant = plantData(); await as();
  const v = await import('../web/js/plant-views.js');
  const sched = flat(await v.schedule());
  assert.match(text(sched), /Work orders by status/); assert.match(text(sched), /Cases planned per day/); assert.match(text(sched), /Today/);
  assert.ok(buttons(sched).includes('All work orders'));
  const eq = flat(await v.equipment());
  assert.match(text(eq), /Machines by condition/); assert.match(text(eq), /Services due/); assert.match(text(eq), /Needs attention/);
  assert.ok(buttons(eq).includes('Maintenance tickets'));
  const qc = flat(await v.qualityCharts(ctx()));
  assert.match(text(qc), /Readings inside limits/); assert.match(text(qc), /Inside limits, by product/); assert.ok(buttons(qc).includes('Inspections'));
  for (const p of [sched, eq, qc]) assert.doesNotMatch(text(p), BANNED);
  plant = { ...EMPTY };
  for (const page of [await v.schedule(), await v.equipment(), await v.qualityCharts(ctx())]) assert.doesNotMatch(text(flat(page)), BANNED);
  plant = plantData({ assets: [{ id: 9, name: 'Mixer', line_id: null, health: 90, next_pm_date: null, down: null }], readings: [{ product: 'Cola', date: iso(0), brix: null, brix_min: null, brix_max: null }] });
  for (const page of [await v.equipment(), await v.qualityCharts(ctx())]) assert.doesNotMatch(text(flat(page)), BANNED);
});

test('list strips: normal, empty and partly missing rows', async () => {
  await as();
  const { insights } = await import('../web/js/insights.js');
  const cases = {
    work_orders: ['number:text planned_date:date qty_planned:number qty_good:number status:status line_id:ref:Line', [
      { id: 1, number: 'W1', planned_date: iso(-1), qty_planned: 1000, qty_good: 900, status: 'completed', _labels: { line_id: 'Line 1' } },
      { id: 2, number: 'W2', planned_date: iso(0), qty_planned: 500, qty_good: null, status: 'planned', _labels: { line_id: 'Line 2' } }]],
    production_lines: ['code:text name:text site_id:ref rated_per_hour:number', [{ id: 1, name: 'Line 1', site_id: 1, rated_per_hour: 3000, _labels: { site_id: 'Kinshasa' } }, { id: 2, name: 'Line 2', site_id: 1, rated_per_hour: null }]],
    requests: ['number:text needed_by:date amount:money status:status', [{ id: 1, needed_by: iso(2), amount: 1200, status: 'pending' }, { id: 2, needed_by: null, amount: 800, status: 'approved' }]],
    purchase_orders: ['number:text supplier_id:ref date:date total:money status:status', [{ id: 1, date: iso(-40), total: 5000, status: 'approved', _labels: { supplier_id: 'Sucre SARL' } }, { id: 2, date: iso(-2), total: 700, status: 'draft' }]],
    items: ['name:text kind:select', [{ id: 1, name: 'Sugar', kind: 'raw', on_hand: 40 }, { id: 2, name: 'Cola', kind: 'finished', on_hand: null }]],
    lots: ['code:text qty:number status:status made_on:date expires_on:date', [{ id: 1, qty: 10, status: 'available', made_on: iso(-5), expires_on: iso(20) }, { id: 2, qty: 5, status: 'quarantine', made_on: iso(-60), expires_on: null }, { id: 3, qty: 1, status: 'available', made_on: iso(-3), expires_on: iso(-4) }]],
    dispatches: ['number:text date:date status:status transporter:text', [{ id: 1, date: iso(-1), status: 'dispatched', transporter: 'Kin Freight' }, { id: 2, date: iso(0), status: 'planned', transporter: null }]],
    tickets: ['number:text status:status type:select opened_at:datetime', [{ id: 1, status: 'open', type: 'breakdown', opened_at: `${iso(-1)}T08:00:00` }]],
    unknown_key: ['name:text', [{ id: 1, name: 'A' }]]
  };
  for (const [key, [spec, list]] of Object.entries(cases)) {
    const r = { key, label: key, fields: fieldsOf(spec) };
    rows = list;
    const strip = await insights(r);
    assert.ok(strip, `${key} has a strip`);
    const t = text(strip);
    assert.doesNotMatch(t, BANNED, key);
    assert.match(t, /Records/, key);
    assert.ok(all(strip, n => classOf(n, 'vz-cell')).length <= 3, `${key} has at most three visuals`);
    for (const svg of all(strip, n => n.tag === 'svg')) assert.ok(svg.attrs['aria-label'] || svg.attrs['aria-hidden'], `${key} chart text alternative`);
    rows = [];
    assert.equal(await insights(r), null, `${key} empty list has no strip`);
  }
  rows = cases.work_orders[1];
  assert.equal(all(await insights({ key: 'work_orders', fields: fieldsOf(cases.work_orders[0]) }), n => classOf(n, 'vz-cell')).length, 3);
  rows = cases.lots[1];
  assert.match(text(await insights({ key: 'lots', fields: fieldsOf(cases.lots[0]) })), /Expired/);
});

test('bars: a true zero is shown, one series is one colour, a one-group donut is left out', async () => {
  await as();
  const v = await import('../web/js/plant-views.js');
  const bad = { product: 'Cola', date: iso(-1), brix: 20, brix_min: 10, brix_max: 11 };
  plant = plantData({ readings: [bad, { ...bad, product: 'Tonic', brix: 10.5 }] });
  const qc = flat(await v.qualityCharts(ctx()));
  const bars = all(qc, n => classOf(n, 'vz-bar'));
  const cola = bars.find(n => /Cola/.test(text(n)));
  assert.match(text(cola), /0\s*%/);
  assert.equal(all(cola, n => n.tag === 'i').length, 0, 'zero draws an empty track');
  assert.match(all(bars.find(n => /Tonic/.test(text(n))), n => n.tag === 'i')[0].attrs.style, /width:100%/, 'percentages scale to 100');
  const { vzBars, toneFill } = await import('../web/js/viz.js');
  const fills = all(vzBars([{ label: 'A', value: 5 }, { label: 'B', value: 3 }, { label: 'Other', value: 1 }]), n => n.tag === 'i').map(n => n.attrs.style.match(/background:([^;]+)/)[1]);
  assert.deepEqual(fills, ['var(--viz-1)', 'var(--viz-1)', 'var(--viz-other)']);
  assert.equal(toneFill('good'), 'var(--green-f)');
  const { insights } = await import('../web/js/insights.js');
  const lines = { key: 'production_lines', fields: fieldsOf('name:text site_id:ref rated_per_hour:number') };
  rows = [{ id: 1, name: 'L1', site_id: 1, rated_per_hour: 3000, _labels: { site_id: 'Kinshasa' } }, { id: 2, name: 'L2', site_id: 1, rated_per_hour: 2000, _labels: { site_id: 'Kinshasa' } }];
  assert.doesNotMatch(text(await insights(lines)), /Lines by plant/);
  rows[1] = { ...rows[1], site_id: 2, _labels: { site_id: 'Lubumbashi' } };
  assert.match(text(await insights(lines)), /Lines by plant/);
});
