'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-lean-'));
process.env.ERP_DATA_DIR = dir;
const db = require('../server/db');
const domain = require('../server/domain');
const planning = require('../server/planning');
const plantOptions = require('../server/plant-options');
const forecast = require('../server/forecast');
const rbac = require('../server/rbac');
const { today, addDays } = require('../server/core');

const banned = /\b(?:demo|sample|dummy|mock|fake|fixture|test\s+data|placeholder|simulated)\b/i;
let app, started;
const as = email => ({ user: rbac.load(db.get('SELECT * FROM users WHERE email = ?', `${email}@visio.internal`)), ip: 'test' });
const site = code => db.val('SELECT id FROM sites WHERE code = ?', code);
const item = code => db.val('SELECT id FROM items WHERE code = ?', code);

before(async () => {
  const t = Date.now();
  require('../server/records').seed({ password: 'Test-Password-123' });
  started = Date.now() - t;
  app = { dir, stop: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
});
after(() => app?.stop());

test('seed is quick and has the agreed counts', () => {
  assert.ok(started < 15000, `seed took ${started} ms`);
  const n = sql => db.val(sql);
  assert.equal(n('SELECT COUNT(*) FROM sites'), 2);
  assert.deepEqual(db.all('SELECT email FROM users ORDER BY id').map(u => u.email.split('@')[0]), ['md', 'finance', 'quality', 'plant', 'lubumbashi']);
  assert.equal(n('SELECT COUNT(*) FROM employees WHERE user_id IS NULL'), 3);
  assert.equal(n('SELECT COUNT(*) FROM production_lines'), 3);
  assert.equal(n("SELECT COUNT(*) FROM production_lines WHERE site_id=" + site('KIN')), 2);
  assert.ok(n('SELECT COUNT(*) FROM assets') >= 3);
  assert.equal(n('SELECT COUNT(*) FROM customers'), 120);
  assert.equal(n('SELECT COUNT(DISTINCT customer_id) FROM locations WHERE lat IS NOT NULL'), 120);
  assert.equal(n('SELECT COUNT(*) FROM vehicles'), 8);
  assert.equal(n('SELECT COUNT(*) FROM suppliers'), 5);
  assert.ok(n("SELECT COUNT(*) FROM suppliers WHERE city IN ('Mbuji-Mayi','Matadi','Kinshasa','Goma','Likasi')") === 5);
  assert.equal(n("SELECT COUNT(*) FROM items WHERE kind='finished'"), 2);
  assert.equal(n("SELECT COUNT(*) FROM recipe_versions WHERE status='approved'"), 2);
  assert.equal(n('SELECT COUNT(*) FROM specs'), 2);
  assert.equal(n("SELECT price FROM items WHERE code='RFN500'"), 164500);
  assert.ok(n("SELECT credit_limit FROM customers WHERE name='FreshDrop Distributor'") >= 50000 * 164500 * 1.4);
  for (const t of ['payroll_runs', 'leave_requests', 'attendance', 'tickets', 'deviations']) assert.equal(n(`SELECT COUNT(*) FROM ${t}`), 0, t);
});

test('three orders are open at different stages and the rest of the books are closed', () => {
  const n = sql => db.val(sql);
  const { stageOf } = require('../server/stages');
  const open = db.all("SELECT id, site_id FROM sales_orders WHERE status NOT IN ('dispatched','cancelled') ORDER BY id");
  assert.deepEqual(open.map(o => stageOf(o.id)), ['materials', 'production', 'dispatch']);
  assert.deepEqual(db.all('SELECT sales_order_id, status FROM freight_estimates WHERE dispatch_id IS NULL').map(Object.values), [[open[2].id, 'pending_approval']]);
  assert.equal(n("SELECT COUNT(*) FROM approvals WHERE status='pending'"), 0);
  assert.equal(n("SELECT COUNT(*) FROM tasks WHERE status NOT IN ('done','closed','cancelled')"), 0);
  assert.equal(n("SELECT COUNT(*) FROM notifications WHERE read_at IS NULL AND link NOT IN (SELECT '#/order/' || id FROM sales_orders WHERE status<>'dispatched') AND link NOT LIKE '#/r/work_orders/%'"), 0);
  assert.equal(n("SELECT COUNT(*) FROM work_orders WHERE status NOT IN ('completed','cancelled')"), 1);
  assert.equal(n("SELECT COUNT(*) FROM purchase_orders WHERE status NOT IN ('received','closed','cancelled')"), 0);
  assert.equal(n("SELECT COUNT(*) FROM invoices WHERE status != 'paid'"), 0);
  assert.equal(n("SELECT COUNT(*) FROM requests WHERE status NOT IN ('fulfilled','rejected','ordered','cancelled')"), 0);
});

test('ledger is balanced and the past order is complete', () => {
  assert.equal(db.val('SELECT COALESCE(SUM(debit)-SUM(credit),0) FROM journal_lines'), 0);
  assert.equal(db.val('SELECT COUNT(*) FROM journals j WHERE (SELECT SUM(debit)-SUM(credit) FROM journal_lines WHERE journal_id=j.id) != 0'), 0);
  const so = db.get("SELECT * FROM sales_orders WHERE status='dispatched' AND id IN (SELECT sales_order_id FROM order_links WHERE entity='work_orders')");
  assert.equal(so.status, 'dispatched');
  assert.equal(db.val('SELECT COUNT(*) FROM invoices WHERE sales_order_id=?', so.id), 1);
  const inv = db.get('SELECT * FROM invoices WHERE sales_order_id=?', so.id);
  assert.equal(inv.status, 'paid');
  assert.equal(db.val('SELECT SUM(amount) FROM payments WHERE invoice_id=?', inv.id), inv.total);
  assert.equal(db.val("SELECT COUNT(*) FROM lots WHERE status != 'available'"), 0);
  assert.equal(db.val('SELECT COUNT(*) FROM inspections WHERE released_by IS NULL'), 0);
});

test('stock figures and the shortage for 50,000 bottles', () => {
  const kin = site('KIN'), lub = site('LUB');
  assert.equal(domain.onHand(item('RFN500'), kin), 10000);
  assert.equal(domain.onHand(item('RFN500'), lub), 1850);
  const need = { FNC: 800, FNS: 400, FNB: 40000, FNK: 40000, FNL: 40000 };
  const short = s => Object.fromEntries(Object.entries(need).map(([c, q]) => [c, Math.max(0, q - domain.onHand(item(c), s))]));
  assert.deepEqual(short(kin), { FNC: 200, FNS: 0, FNB: 8000, FNK: 0, FNL: 2000 });
  assert.equal(Object.values(short(lub)).filter(v => v > 0).length, 5);
});

test('recommendation for 50,000 bottles due in 10 days is Kinshasa', () => {
  const md = as('md');
  const customer = db.val("SELECT id FROM customers WHERE name='FreshDrop Distributor'");
  const { id } = require('../server/crud').create(md, 'sales_orders', { customer_id: customer, site_id: site('KIN'), due_date: addDays(today(), 10), lines: [{ item_id: item('RFN500'), qty: 50000 }] });
  const r = plantOptions.forOrder(md, id);
  assert.equal(r.recommended?.name.includes('Kinshasa'), true, r.reason);
  const need = planning.requirements(md, id);
  assert.equal(need.products[0].to_produce, 40000);
  assert.equal(need.materials.filter(m => m.short > 0).length, 3);
  require('../server/crud').act(md, 'sales_orders', id, 'cancel', { version: 1 });
});

test('forecast returns monthly history', () => {
  const out = forecast.demand(as('md'), { product: item('RFN500') });
  assert.ok(JSON.stringify(out).length > 200);
  assert.ok(db.val("SELECT COUNT(DISTINCT substr(date,1,7)) FROM dispatches") >= 12);
});

test('no banned words in any stored text', () => {
  const hits = [];
  for (const { name } of db.all("SELECT name FROM sqlite_master WHERE type='table'")) {
    for (const row of db.all(`SELECT * FROM ${name}`)) {
      for (const [k, v] of Object.entries(row)) if (typeof v === 'string' && k !== 'password_hash' && banned.test(v.replace(/\blab\s+sample\b/gi, ''))) hits.push(`${name}.${k}: ${v}`);
    }
  }
  assert.deepEqual(hits, []);
});

const lifecycle = require('../server/lifecycle');
const costs = require('../server/costs');
const crud = require('../server/crud');

test('each person sees the open orders of their plant; the past order has all twelve stages finished', () => {
  for (const [who, open] of [['md', 3], ['plant', 2], ['finance', 3], ['lubumbashi', 1]]) {
    const net = lifecycle.network(as(who), {});
    assert.equal(net.orders.length, open, who);
    assert.equal(net.summary.open, open, who);
  }
  const past = db.get("SELECT id FROM sales_orders WHERE status='dispatched' AND id IN (SELECT sales_order_id FROM order_links WHERE entity='work_orders')");
  const model = lifecycle.order(as('md'), past.id);
  assert.equal(model.stations.length, 12);
  assert.deepEqual(model.stations.filter(s => !['done', 'not_required'].includes(s.state)).map(s => s.key), []);
});

test('a 50,000 bottle order shows a sensible value and expected profit', () => {
  const md = as('md');
  const { id } = crud.create(md, 'sales_orders', { customer_id: db.val("SELECT id FROM customers WHERE name='FreshDrop Distributor'"), site_id: site('KIN'), due_date: addDays(today(), 10), lines: [{ item_id: item('RFN500'), qty: 50000 }] });
  const row = lifecycle.network(md, {}).orders.find(o => o.id === id);
  assert.equal(row.value, db.val('SELECT total FROM sales_orders WHERE id=?', id) / 100);
  assert.ok(row.expected_profit > 0.3 * 50000 * 1645 && row.expected_profit < 0.8 * 50000 * 1645, String(row.expected_profit));
  assert.equal(row.expected_profit, costs.rollups([id]).get(id).expected_profit);
  const order = costs.order(md, id);
  assert.equal(Math.round((order.revenue.net - order.estimated.total) * 100) / 100, row.expected_profit);
  crud.act(md, 'sales_orders', id, 'cancel', { version: db.val('SELECT version FROM sales_orders WHERE id=?', id) });
});

test('an unlinked order is costed with the line that would make it, and both paths agree', () => {
  const md = as('md'), lub = site('LUB');
  const first = db.val('SELECT id FROM production_lines WHERE site_id=? ORDER BY id LIMIT 1', lub);
  const cheapRate = db.val('SELECT conversion_cost FROM production_lines WHERE id=?', first);
  db.run('UPDATE production_lines SET conversion_cost=? WHERE id=?', 116800, first);
  const fast = db.insert('production_lines', { code: 'LMJ-X', name: 'Fast juice line', site_id: lub, rated_per_hour: 5000, conversion_cost: 1300 });
  try {
    const { id } = crud.create(md, 'sales_orders', { customer_id: db.val("SELECT id FROM customers LIMIT 1"), site_id: lub, due_date: addDays(today(), 20), lines: [{ item_id: item('RCN500'), qty: 1000 }] });
    const a = costs.order(md, id), b = costs.rollups([id]).get(id);
    assert.equal(a.estimated.conversion, 1000 * 13);
    assert.equal(Math.round((a.revenue.net - a.estimated.total) * 100) / 100, b.expected_profit);
  } finally {
    db.run('UPDATE production_lines SET conversion_cost=? WHERE id=?', cheapRate, first);
    db.run('DELETE FROM production_lines WHERE id=?', fast);
  }
});

test('stored names are scientific, with no flavour words', () => {
  const flavour = /\b(mango|orange|papaya|cola|lemon|lime|apple|pineapple|ginger|tamarind|jaljeera)s?\b/i;
  const hits = [];
  for (const { name } of db.all("SELECT name FROM sqlite_master WHERE type='table'")) {
    for (const row of db.all(`SELECT * FROM ${name}`)) for (const [k, v] of Object.entries(row)) if (typeof v === 'string' && k !== 'password_hash' && flavour.test(v)) hits.push(`${name}.${k}: ${v}`);
  }
  assert.deepEqual(hits, []);
  assert.equal(db.val("SELECT name FROM items WHERE code='RFN500'"), 'Mangifera indica nectar, 500 ml');
});
