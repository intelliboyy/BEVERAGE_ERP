'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');

let h;
before(async () => { h = await start(); });
after(() => h.stop());

const home = async who => (await (await h.signIn(who)).get('/api/dashboard')).data.home;

test('company figures equal the profit and loss report for the same period; commitments are not costs', async () => {
  for (const who of ['md', 'finance']) {
    const user = await h.signIn(who);
    const { company } = (await user.get('/api/dashboard')).data.home;
    assert.ok(company, `${who} gets company figures`);
    const pl = (await user.get(`/api/reports/profit_and_loss?from=${company.period.from}&to=${company.period.to}`)).data;
    const sum = type => Math.round(pl.rows.filter(r => r.type === type).reduce((t, r) => t + r.amount, 0) * 100) / 100;
    assert.ok(Math.abs(company.revenue - sum('income')) < 0.005);
    assert.ok(Math.abs(company.cost - sum('expense')) < 0.005);
    assert.ok(company.collected >= 0 && company.outstanding >= 0);
  }
  // A purchase order and a supplier payment must not move the cost.
  const before = (await home('finance')).company.cost;
  const po = h.db.get("SELECT id, site_id, supplier_id FROM purchase_orders LIMIT 1");
  h.db.run('UPDATE purchase_orders SET total = total + 100000 WHERE id = ?', po.id);
  assert.equal((await home('finance')).company.cost, before);
});

test('roles without finance access get no company figures', async () => {
  for (const who of ['plant', 'quality', 'sales', 'buyer', 'worker']) assert.equal((await home(who)).company, undefined, who);
});

test('bills to match: received value not covered by a matched bill; finance only', async () => {
  const finance = await home('finance');
  const { orders, mismatched } = finance.bills_to_match;
  assert.ok(Array.isArray(orders) && Array.isArray(mismatched));
  const po = h.db.get("SELECT p.* FROM purchase_orders p WHERE p.status IN ('received','part_received') LIMIT 1");
  h.db.run('UPDATE purchase_orders SET received_value = 500000 WHERE id = ?', po.id);
  h.db.run('DELETE FROM supplier_bills WHERE purchase_order_id = ?', po.id);
  let list = (await home('finance')).bills_to_match.orders;
  assert.ok(list.some(r => r.id === po.id), 'uncovered order is listed');
  h.db.insert('supplier_bills', { number: 'SB-HOME1', bill_no: 'HOME-1', purchase_order_id: po.id, supplier_id: po.supplier_id, site_id: po.site_id, date: '2026-12-01', due_date: '2026-12-31', amount: 500000, status: 'matched' });
  list = (await home('finance')).bills_to_match.orders;
  assert.ok(!list.some(r => r.id === po.id), 'matched bill covers it');
  h.db.run("UPDATE supplier_bills SET status = 'mismatch' WHERE bill_no = 'HOME-1'");
  const after = (await home('finance')).bills_to_match;
  assert.ok(after.orders.some(r => r.id === po.id), 'a mismatched bill does not cover it');
  assert.ok(after.mismatched.some(r => r.number === 'SB-HOME1'), 'and it stays listed as mismatched');
  for (const who of ['md', 'plant', 'quality', 'sales']) assert.equal((await home(who)).bills_to_match, undefined, who);
});

test('plant home carries only its own plant work lists', async () => {
  const plant = await home('plant');
  assert.ok(plant.receipts.every(r => ['approved', 'part_received'].includes(r.status)));
  assert.ok(plant.jobs.length <= 8 && plant.jobs.every(j => ['planned', 'released', 'in_progress'].includes(j.status)));
  const sites = new Set((await (await h.signIn('plant')).get('/api/r/work_orders?size=100')).data.rows.map(r => r.site_id));
  assert.equal(sites.size, 1);
});

test('a work order linked to two orders appears once, with both order numbers', async () => {
  const wo = h.db.get("SELECT id FROM work_orders WHERE status IN ('planned','released','in_progress') AND site_id = 1 ORDER BY planned_date, id LIMIT 1");
  const orders = h.db.all('SELECT id, number FROM sales_orders ORDER BY id LIMIT 2');
  h.db.run("DELETE FROM order_links WHERE entity = 'work_orders' AND entity_id = ?", wo.id);
  for (const o of orders) h.db.insert('order_links', { sales_order_id: o.id, entity: 'work_orders', entity_id: wo.id, created_at: '2026-12-19' });
  const jobs = (await home('plant')).jobs.filter(j => j.id === wo.id);
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].orders.map(o => o.id), orders.map(o => o.id));
  assert.equal(jobs[0].sales_order_id, orders[0].id);
  assert.equal(jobs[0].order_number, orders[0].number);
});
