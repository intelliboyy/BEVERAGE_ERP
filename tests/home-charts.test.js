'use strict';
const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const { start } = require('./helpers');


let app;
const as = {};
const read = async actor => ok(await as[actor].get('/api/home/charts'));
function ok(response) {
  assert.ok(response.status < 300, JSON.stringify(response.error));
  return response.data;
}

const homes = [
  ['md', 'decision', 'budget_left', 'budget'],
  ['plant', 'command', 'budget_left made_today plan_reached lines_running', 'budget output work_orders stock'],
  ['supervisor', 'shift', 'made_today lines_running open_faults open_tasks', 'plan_vs_good work_orders downtime'],
  ['finance', 'close', 'bank budget_left receivable payable', 'budget budget_plants cash ageing suppliers'],
  ['quality', 'release', 'waiting_test pass_rate on_hold deviations', 'results tests readings'],
  ['buyer', 'replenishment', 'open_requests orders_out at_reorder arriving_week', 'requests suppliers stock'],
  ['sales', 'cashflow', 'revenue_month open_orders receivable overdue', 'sales orders customers'],
  ['hr', 'people', 'headcount present_today leave_waiting', 'attendance departments'],
  ['technician', 'dispatch', 'open_faults service_due machines_ok', 'health faults'],
  ['worker', 'shift-worker', 'my_jobs my_tasks days_present', 'my_work attendance']
];

before(async () => {
  app = await start();
  for (const actor of [...homes.map(h => h[0]), 'lubumbashi']) as[actor] = await app.signIn(actor);
});
after(() => app?.stop());

for (const [actor, kind, cards, charts] of homes) {
  test(kind + ' provides scoped cards, charts and working links', async () => {
    const data = await read(actor);
    assert.equal(data.kind, kind);
    for (const [items, expected] of [[data.cards, cards], [data.charts, charts]]) {
      assert.deepEqual(items.map(x => x.key).sort(), expected.split(' ').sort());
    }
    for (const href of new Set([...data.cards, ...data.charts].map(i => i.href).filter(Boolean))) {
      if (href === '#/reports/balance_sheet') {
        ok(await as[actor].get('/api/reports/balance_sheet'));
        continue;
      }
      assert.match(href, /^#\/r\//);
      ok(await as[actor].get('/api' + href.slice(1)));
    }
  });
}

test('seeded budgets have quoted material requests that Finance can approve at each plant', async () => {
  const finance = (await read('finance')).budget;
  const decisions = ok(await as.finance.get('/api/approvals'));
  for (const plant of finance.plants) {
    const kin = plant.plant === 'Kinshasa';
    const ratio = plant.used / plant.budget;
    assert.ok(ratio >= (kin ? 0.55 : 0.40) && ratio <= (kin ? 0.70 : 0.55), plant.plant);
    const eligible = app.db.all(`SELECT a.id FROM approvals a JOIN requests r ON r.id=a.entity_id
      JOIN request_quotes q ON q.id=r.quote_id JOIN user_roles ur ON ur.user_id=r.created_by
      JOIN roles role ON role.id=ur.role_id WHERE role.key='site_manager' AND a.entity='requests'
      AND a.status='pending' AND a.role='finance_head' AND a.next_role IS NULL
      AND r.type='material' AND r.site_id=? AND a.amount BETWEEN ? AND ?`, plant.site_id, plant.budget * 3, plant.budget * 10);
    assert.ok(eligible.length >= 2);
    assert.ok(eligible.every(a => decisions.toDecide.some(p => p.id === a.id)));
  }
});

test('approving a seeded waiting request lowers what is left for Finance and that plant', async () => {
  for (const [manager, name] of [['plant', 'Kinshasa'], ['lubumbashi', 'Lubumbashi']]) {
    const before = [(await read('finance')).budget, (await read(manager)).budget];
    const plant = before[1].plants[0];
    const row = app.db.get(`SELECT a.id, a.entity_id FROM approvals a JOIN requests r ON r.id=a.entity_id JOIN request_quotes q ON q.id=r.quote_id
      WHERE a.entity='requests' AND a.status='pending' AND a.role='finance_head' AND a.next_role IS NULL AND r.type='material' AND r.site_id=? ORDER BY a.id`, plant.site_id);
    assert.ok(row, name);
    const rev = ok(await as.finance.get('/api/pulse')).rev;
    ok(await as.finance.post('/api/approvals/' + row.id, { decision: 'approved', note: 'Budget review' }));
    assert.ok(ok(await as.finance.get('/api/pulse')).rev > rev);
    const after = [(await read('finance')).budget, (await read(manager)).budget];
    const drop = after[1].used - before[1].used;
    assert.ok(drop > 0, name);
    assert.equal(after[1].left, Math.round((before[1].left - drop) * 100) / 100);
    assert.equal(after[0].left, Math.round((before[0].left - drop) * 100) / 100);
  }
});

test('a denied resource is omitted', async () => {
  const id = app.db.val("SELECT id FROM users WHERE email='technician@visio.internal'");
  app.db.insert('user_overrides', { user_id: id, permission: 'maintenance.assets.view', effect: 'deny' });
  const data = await read('technician');
  assert.deepEqual(data.cards.map(c => c.key), ['open_faults']);
  assert.deepEqual(data.charts.map(c => c.key), ['faults']);
});

test('purchasing budget follows approval, conversion and settlement', async () => {
  const { today, addDays } = require('../server/core');
  const snapshots = async () => Promise.all(['plant', 'finance', 'lubumbashi'].map(async a => (await read(a)).budget));
  const [initial, company, other] = await snapshots();
  assert.deepEqual(initial.plants.map(p => p.plant), ['Kinshasa']);
  assert.deepEqual(other.plants.map(p => p.plant), ['Lubumbashi']);
  assert.equal(company.plants.length, 2);
  const check = async (used, waiting) => {
    const [kin, all, lub] = await snapshots();
    for (const [current, base] of [[kin, initial], [all, company]]) {
      assert.equal(current.left, base.left - used);
      assert.equal(current.used, base.used + used);
      assert.equal(current.waiting, base.waiting + waiting);
    }
    assert.deepEqual(lub, other);
  };
  const site_id = initial.plants[0].site_id;
  const item_id = app.db.val("SELECT id FROM items WHERE code='SUG'");
  const supplier_id = app.db.val('SELECT supplier_id FROM items WHERE id=?', item_id);
  const action = async (actor, key, id, name, input) => ok(await as[actor].act(key, id, name, input));
  const decide = async (entity, id, decision = 'approved') => {
    const step = app.db.val("SELECT id FROM approvals WHERE entity=? AND entity_id=? AND status='pending'", entity, id);
    ok(await as.finance.post('/api/approvals/' + step, { decision, note: 'Budget review' }));
  };
  const request = async () => {
    const { id } = ok(await as.plant.post('/api/r/requests', { type: 'material', site_id, item_id, qty: 10, amount: 100, description: 'Sugar for bottling' }));
    await action('plant', 'requests', id, 'submit');
    return id;
  };
  await decide('requests', await request(), 'rejected');
  await check(0, 0);
  const id = await request();
  await check(0, 100);
  const pulse = async () => ok(await as.plant.get('/api/pulse')).rev;
  const rev = await pulse();
  await decide('requests', id);
  assert.ok(await pulse() > rev);
  await check(100, 0);
  const { purchase_order_id: po } = await action('md', 'requests', id, 'order', { supplier_id, unit_price: 12 });
  await check(100, 0);
  await action('md', 'purchase_orders', po, 'submit');
  await check(100, 0);
  await decide('purchase_orders', po);
  await check(120, 0);
  await action('md', 'purchase_orders', po, 'cancel');
  await check(0, 0);
  const direct = async date => {
    const { id } = ok(await as.md.post('/api/r/purchase_orders', { site_id, supplier_id, date, lines: [{ item_id, qty: 5, unit_price: 12 }] }));
    await action('md', 'purchase_orders', id, 'submit');
    return id;
  };
  await decide('purchase_orders', await direct(addDays(today().slice(0, 7) + '-01', -1)));
  await check(0, 0);
  const order = await direct(today());
  await check(0, 60);
  await decide('purchase_orders', order);
  await check(60, 0);
  const line = app.db.val('SELECT id FROM po_lines WHERE parent_id=?', order);
  await action('plant', 'purchase_orders', order, 'receive', { quantities: { [line]: 2 }, lot_code: 'HC-SUGAR-1' });
  assert.equal(app.db.val('SELECT status FROM purchase_orders WHERE id=?', order), 'part_received');
  await check(60, 0);
  await action('plant', 'purchase_orders', order, 'receive', { lot_code: 'HC-SUGAR' });
  await check(60, 0);
  for (const { lot_id } of app.db.all("SELECT lot_id FROM stock_moves WHERE ref_type='purchase_orders' AND ref_id=? AND reason='receipt'", order)) {
    const ins = ok(await as.quality.post('/api/r/inspections', { site_id, lot_id, appearance: 'pass', quantity_ok: 'pass', certificate_ok: 'pass' }));
    await action('quality', 'inspections', ins.id, 'release');
  }
  const amount = app.db.val('SELECT total FROM purchase_orders WHERE id=?', order) / 100;
  ok(await as.finance.post('/api/r/supplier_bills', { bill_no: 'HC-SUGAR', purchase_order_id: order, amount }));
  await action('finance', 'purchase_orders', order, 'pay', { amount });
  await check(60, 0);
});

