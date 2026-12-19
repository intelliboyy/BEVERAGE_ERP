'use strict';
// What the entry forms send and read: receipt lines with lots, accounts for a CDF company, lab verdicts, report links.
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');

let app;
const as = {};
test.before(async () => {
  app = await start();
  for (const n of ['md', 'finance', 'plant', 'quality']) as[n] = await app.signIn(n);
});
test.after(() => app.stop());

const val = (sql, ...p) => app.db.val(sql, ...p);
const id = (table, where, ...p) => val(`SELECT id FROM ${table} WHERE ${where}`, ...p);
const ok = (r, what) => { assert.ok(r.status < 300, `${what}: ${r.status} ${r.error?.message || ''}`); return r.data; };

/** The browser module with just enough of a browser around it to load. */
async function webFields() {
  globalThis.sessionStorage ??= { getItem: () => 'test-tab', setItem() {} };
  globalThis.localStorage ??= { getItem: () => null, setItem() {} };
  return import('../web/js/fields.js');
}

test('receipt form: line labels and quantities are readable, and quantity plus lot per line is accepted', async () => {
  const site = id('sites', "code = 'KIN'");
  const sugar = id('items', "code = 'SUG'");
  const other = val("SELECT id FROM items WHERE kind = 'raw' AND code <> 'SUG' ORDER BY id LIMIT 1");
  const po = ok(await as.md.post('/api/r/purchase_orders', { supplier_id: id('suppliers', '1 = 1'), site_id: site, lines: [{ item_id: sugar, qty: 100 }, { item_id: other, qty: 50 }] }), 'create');
  ok(await as.md.act('purchase_orders', po.id, 'submit'), 'submit');
  const pending = app.db.get("SELECT id FROM approvals WHERE entity='purchase_orders' AND entity_id=? AND status='pending'", po.id);
  if (pending) ok(await as.finance.post(`/api/approvals/${pending.id}`, { decision: 'approved' }), 'approve');
  const detail = ok(await as.plant.get(`/api/r/purchase_orders/${po.id}`), 'detail');
  const action = detail.actions.find(a => a.key === 'receive');
  assert.equal(action.input.find(f => f.type === 'po_receipt').name, 'quantities');
  const [first, second] = detail.record.lines;
  assert.ok(first._labels.item_id && typeof first.qty === 'number' && first.received_qty === 0, 'the form shows item, ordered and received');
  ok(await as.plant.act('purchase_orders', po.id, 'receive', { quantities: { [first.id]: 40, [second.id]: 0 }, lots: { [first.id]: 'FORM-LOT-1' } }), 'receive');
  assert.equal(val('SELECT received_qty FROM po_lines WHERE id = ?', first.id), 40);
  assert.equal(val('SELECT received_qty FROM po_lines WHERE id = ?', second.id), 0);
  assert.equal(val("SELECT qty FROM lots WHERE code = 'FORM-LOT-1'"), 40);
  const again = ok(await as.plant.get(`/api/r/purchase_orders/${po.id}`), 'detail again');
  assert.equal(again.record.lines[0].received_qty, 40, 'the next receipt shows what is left');
  assert.equal((await as.plant.act('purchase_orders', po.id, 'receive', { quantities: { [first.id]: 61 } })).status, 400, 'more than is left is refused');
});

test('a company on CDF does not list Indian GST accounts that have no postings', async () => {
  const shown = ok(await as.finance.get('/api/r/accounts?size=100'), 'accounts').rows.map(r => r.code);
  assert.equal(val("SELECT value FROM settings WHERE key = 'base_currency'"), 'CDF');
  for (const code of ['1300', '2100']) {
    const used = val('SELECT COUNT(*) FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id WHERE a.code = ?', code);
    assert.equal(shown.includes(code), used > 0, `${code} appears only when it has postings`);
  }
  assert.ok(shown.includes('2120') && shown.includes('2130'), 'DRC accounts stay');
  assert.equal(val("SELECT COUNT(*) FROM accounts WHERE code IN ('1300','2100')"), 2, 'the chart itself is unchanged');
});

test('lab verdict typed in the form matches the server result', async () => {
  const { judge } = await webFields();
  const lot = app.db.get('SELECT l.id, l.site_id, l.item_id FROM lots l JOIN specs s ON s.product_id = l.item_id LIMIT 1');
  const spec = app.db.get('SELECT * FROM specs WHERE product_id = ?', lot.item_id);
  const mid = (lo, hi) => (lo != null && hi != null ? (lo + hi) / 2 : lo ?? hi ?? null);
  const good = { brix: mid(spec.brix_min, spec.brix_max), co2: mid(spec.co2_min, spec.co2_max), ph: mid(spec.ph_min, spec.ph_max), fill_ml: mid(spec.fill_min, spec.fill_max) };
  const bad = { ...good, ph: (spec.ph_max ?? spec.ph_min ?? 3) + 5 };
  for (const [readings, micro] of [[good, 'pass'], [good, 'pending'], [bad, 'pass'], [good, 'fail']]) {
    const created = await as.quality.post('/api/r/inspections', { lot_id: lot.id, site_id: lot.site_id, micro, ...Object.fromEntries(Object.entries(readings).filter(([, v]) => v != null)) });
    const row = ok(await as.quality.get(`/api/r/inspections/${created.data?.id}`), `inspection ${created.error?.message || ''}`).record;
    assert.equal(judge(spec, readings, micro).result, row.result, `readings ${JSON.stringify(readings)} micro ${micro}`);
  }
});

test('every browser module loads and every role builds its menu', () => {
  const { execFileSync } = require('node:child_process');
  const out = execFileSync(process.execPath, ['--no-warnings', 'tests/web-load.mjs'], { cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 30000 });
  for (const role of ['md', 'finance', 'plant', 'quality', 'sales']) assert.match(out, new RegExp(`^${role}: \\d+ areas`, 'm'));
});

test('lot lookup: unique readable labels, waiting first, sold-out left out, plant scope kept', async () => {
  const all = ok(await as.quality.get('/api/lookup/lots'), 'lookup');
  assert.equal(new Set(all.map(o => o.label)).size, all.length, 'labels are unique');
  assert.ok(all.every(o => o.label.split(' · ').length === 4), 'code · product · plant · status');
  const list = ok(await as.quality.get('/api/lookup/lots?for=inspection'), 'inspection lookup');
  const waiting = list.map(o => o.group === 'Waiting for results');
  assert.equal(waiting.indexOf(false) === -1 || waiting.lastIndexOf(true) < waiting.indexOf(false), true, 'waiting batches come first');
  const gone = val('SELECT code FROM lots WHERE qty <= 0 LIMIT 1');
  if (gone) assert.ok(!list.some(o => o.label.startsWith(gone + ' · ')), 'sold-out batch absent');
  const plant = await app.signIn('plant');
  const mine = ok(await plant.get('/api/lookup/lots'), 'plant lookup');
  const site = val("SELECT site_id FROM users WHERE email = 'plant@brimworks.internal'");
  const other = val('SELECT COUNT(*) FROM lots WHERE site_id <> ?', site);
  assert.ok(other > 0 && mine.length < all.length + other);
  for (const o of mine) assert.equal(val('SELECT site_id FROM lots WHERE id = ?', o.id), site, 'only own plant');
});

test('specification limits are tidy in the seed and in the form text', async () => {
  const { tidy } = await webFields();
  assert.equal(tidy(10.600000000000001), '10.6');
  assert.equal(tidy(3.9000000000000004), '3.9');
  assert.equal(tidy(11), '11');
  for (const s of app.db.all('SELECT * FROM specs'))
    for (const [k, v] of Object.entries(s)) if (/_(min|max)$/.test(k) && v != null) assert.equal(Math.round(v * 100) / 100, v, `${k} ${v}`);
});
