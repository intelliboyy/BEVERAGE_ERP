'use strict';
// Finance and accounting: expenses anyone adds, procurement freight, invoices for hours and bonuses, payments, lists and money by order.
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const { start } = require('./helpers');

let app, as = {}, order;
const val = (sql, ...args) => app.db.val(sql, ...args);
const ok = (r, label = '') => { assert.ok(r.status < 300, `${label} ${r.status} ${r.error?.message || ''}`); return r.data; };
const account = code => val('SELECT id FROM accounts WHERE code = ?', code);
const balance = code => val('SELECT COALESCE(SUM(l.debit - l.credit), 0) FROM journal_lines l WHERE l.account_id = ?', account(code));
const ledgerBalances = () => assert.equal(val('SELECT COALESCE(SUM(debit) - SUM(credit), 0) FROM journal_lines'), 0, 'debits equal credits');
const expense = (over = {}) => ({ amount: 1000, description: 'Taxi to the supplier', account_id: account('5200'), ...over });

before(async () => {
  app = await start();
  for (const who of ['md', 'finance', 'plant', 'lubumbashi', 'quality', 'worker', 'buyer']) as[who] = await app.signIn(who);
  order = app.db.get("SELECT o.* FROM sales_orders o JOIN sites s ON s.id = o.site_id WHERE s.code = 'KIN' AND o.settled_at IS NULL AND o.status != 'cancelled' ORDER BY o.id LIMIT 1");
  assert.ok(order, 'an open order at Kinshasa');
});
after(() => app.stop());

test('every role adds an expense without approval, and Finance reviews it later', async () => {
  for (const who of ['worker', 'quality', 'plant', 'buyer', 'md', 'finance']) {
    const added = ok(await as[who].post('/api/finance/expenses', expense({ description: `Added by ${who}` })), who);
    // Finance does not review its own expense: that one goes to the Managing Director.
    assert.equal(added.status, who === 'finance' ? 'pending_approval' : 'pending_finance', who);
  }
  const mine = ok(await as.worker.get('/api/finance/expenses'));
  assert.ok(mine.rows.length && mine.rows.every(r => r.description === 'Added by worker'), 'a worker sees only their own');
  const own = val("SELECT id FROM expenses WHERE description = 'Added by finance'");
  assert.equal((await as.finance.post(`/api/finance/expenses/${own}/review`, { decision: 'approved' })).status, 403, 'not their own');
  ok(await as.md.post(`/api/finance/expenses/${own}/review`, { decision: 'approved' }), 'the Managing Director reviews it');
});

test('an expense reaches the ledger only when Finance approves it', async () => {
  const before = balance('5200');
  const { id } = ok(await as.plant.post('/api/finance/expenses', expense({ amount: 250.5, sales_order_id: order.id, stage: 'purchasing' })));
  assert.equal(balance('5200'), before, 'nothing posted yet');
  let money = ok(await as.md.get(`/api/orders/${order.id}/money`));
  assert.equal(money.summary.waiting_expenses, 250.5);
  const profit = money.summary.profit;
  assert.equal((await as.plant.post(`/api/finance/expenses/${id}/review`, { decision: 'approved' })).status, 403);
  assert.equal((await as.finance.post(`/api/finance/expenses/${id}/review`, { decision: 'rejected' })).status, 400, 'a refusal needs a reason');
  ok(await as.finance.post(`/api/finance/expenses/${id}/review`, { decision: 'approved' }), 'approve');
  assert.equal(balance('5200') - before, 25050);
  money = ok(await as.md.get(`/api/orders/${order.id}/money`));
  assert.equal(money.summary.waiting_expenses, 0);
  assert.equal(Math.round((profit - money.summary.profit) * 100), 25050, 'approved spending lowers the profit');
  assert.ok(money.phases.some(p => p.expenses.some(e => e.id === id)), 'shown in its phase');
  ledgerBalances();
});

test('wrong expenses are refused with a plain reason', async () => {
  const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  for (const [bad, why] of [[{ amount: 0 }, 'zero'], [{ amount: -5 }, 'negative'], [{ amount: 'x' }, 'not a number'], [{ description: ' ' }, 'no purpose'], [{ account_id: account('1000') }, 'not an expense account'], [{ date: tomorrow }, 'future'],
    [{ stage: 'nowhere' }, 'unknown step'], [{ tax_type: 'billable' }, 'billable without a customer'], [{ customer_id: 99999 }, 'unknown customer']]) {
    assert.equal((await as.plant.post('/api/finance/expenses', expense(bad))).status, 400, why);
  }
  const elsewhere = val("SELECT o.id FROM sales_orders o JOIN sites s ON s.id = o.site_id WHERE s.code = 'LUB' LIMIT 1");
  assert.ok((await as.plant.post('/api/finance/expenses', expense({ sales_order_id: elsewhere }))).status >= 403, 'another plant');
});

test('the plant approves procurement freight itself and Finance deducts it later', async () => {
  const url = `/api/orders/${order.id}/inbound-freight`;
  assert.equal((await as.quality.post(url, { amount: 10 })).status, 403);
  assert.equal((await as.finance.post(url, { amount: 10 })).status, 403);
  assert.ok((await as.lubumbashi.post(url, { amount: 10 })).status >= 403, 'the other plant');
  assert.equal((await as.plant.post(url, { amount: 0 })).status, 400);

  const bank = balance('1000'), owed = balance('2300'), freight = balance('5650');
  const { id, status } = ok(await as.plant.post(url, { amount: 1000, vat: true, note: 'Two trucks' }));
  assert.equal(status, 'approved');
  assert.equal(balance('5650') - freight, 100000);
  assert.equal(balance('2300') - owed, -116000, 'owed to the carrier with VAT');
  assert.equal(balance('1000'), bank, 'no money has moved');
  const row = ok(await as.finance.get('/api/finance/accounting/freight')).rows.find(r => r.id === id);
  assert.equal(row.status, 'to_deduct');

  assert.equal((await as.plant.post(`/api/finance/freight/${id}/deduct`, {})).status, 403);
  const done = ok(await as.finance.post(`/api/finance/freight/${id}/deduct`, { amount: 1200, vat: true }));
  assert.deepEqual([done.estimate, done.actual], [1160, 1392]);
  assert.equal(balance('5650') - freight, 120000);
  assert.equal(balance('2300'), owed, 'nothing owed any more');
  assert.equal(balance('1000') - bank, -139200);
  assert.equal((await as.finance.post(`/api/finance/freight/${id}/deduct`, {})).status, 409, 'only once');
  ledgerBalances();
});

test('freight withdrawn by the plant leaves no trace in the balances', async () => {
  const freight = balance('5650'), owed = balance('2300'), vat = balance('1320');
  const { id } = ok(await as.plant.post(`/api/orders/${order.id}/inbound-freight`, { amount: 300, vat: true }));
  ok(await as.plant.post(`/api/finance/freight/${id}/cancel`));
  assert.deepEqual([balance('5650'), balance('2300'), balance('1320')], [freight, owed, vat]);
  assert.equal((await as.finance.post(`/api/finance/freight/${id}/deduct`, {})).status, 409);
});

test('billable hours become an invoice, and part payments settle it', async () => {
  const customer = val('SELECT MIN(id) FROM customers'), employee = val('SELECT MIN(id) FROM employees');
  const entry = ok(await as.finance.post('/api/r/time_entries', { employee_id: employee, customer_id: customer, date: '2026-01-05', hours: 4, rate: 50, description: 'Line audit' }), 'hours');
  const invoice = ok(await as.finance.post('/api/finance/bill-hours', { customer_id: customer }), 'bill');
  assert.equal(val('SELECT status FROM time_entries WHERE id = ?', entry.id), 'billed');
  assert.ok((await as.finance.post('/api/finance/bill-hours', { customer_id: customer })).status >= 400, 'the same hours are not billed twice');
  if (val('SELECT status FROM service_invoices WHERE id = ?', invoice.id) === 'draft') ok(await as.finance.act('service_invoices', invoice.id, 'issue'), 'issue');
  const total = val('SELECT total FROM service_invoices WHERE id = ?', invoice.id) / 100;
  assert.equal(total, 232, '200 and 16% VAT');
  const pay = amount => as.finance.post('/api/finance/payments', { entity: 'service_invoices', id: invoice.id, amount, method: 'bank' });
  ok(await pay(100), 'part');
  assert.equal(ok(await as.finance.get('/api/finance/accounting/invoices')).rows.find(r => r.entity === 'service_invoices' && r.id === invoice.id).status, 'partial');
  assert.ok((await pay(500)).status >= 400, 'more than is due');
  ok(await pay(132), 'rest');
  assert.equal(ok(await as.finance.get('/api/finance/accounting/invoices')).rows.find(r => r.entity === 'service_invoices' && r.id === invoice.id).status, 'paid');
  assert.equal((await as.plant.post('/api/finance/payments', { entity: 'service_invoices', id: invoice.id, amount: 1, method: 'bank' })).status, 403);
  ledgerBalances();
});

test('an employee bonus is an invoice we owe, listed with the invoices received', async () => {
  const site = val("SELECT id FROM sites WHERE code = 'KIN'"), employee = val('SELECT MIN(id) FROM employees');
  const bonus = await as.finance.post('/api/r/service_invoices', { type: 'bonus', employee_id: employee, site_id: site, lines: [{ description: 'Peak season bonus', qty: 1, unit_price: 500 }] });
  const { id } = ok(bonus, 'bonus');
  const cost = balance('5150');
  assert.equal((await as.finance.act('service_invoices', id, 'issue')).status, 403, 'Finance prepares a bonus, the Managing Director issues it');
  ok(await as.md.act('service_invoices', id, 'issue'), 'issue');
  assert.equal(balance('5150') - cost, 50000);
  const row = ok(await as.finance.get('/api/finance/accounting/bills')).rows.find(r => r.entity === 'service_invoices' && r.id === id);
  assert.ok(row && row.contact, 'shown with the employee');
  ledgerBalances();
});

test('accounting lists answer for Finance and the Managing Director only; expenses are open to all', async () => {
  for (const kind of ['estimates', 'received', 'invoices', 'bills', 'income', 'expenses', 'recurring', 'hours', 'payments', 'freight']) {
    for (const who of ['finance', 'md']) {
      const list = ok(await as[who].get(`/api/finance/accounting/${kind}`), kind);
      assert.ok(Array.isArray(list.rows) && list.rows.every(r => r.id && r.status !== undefined), kind);
    }
    assert.equal((await as.quality.get(`/api/finance/accounting/${kind}`)).status, kind === 'expenses' ? 200 : 403, kind);
  }
  assert.equal((await as.finance.get('/api/finance/accounting/nothing')).status, 404);
  for (const url of ['/api/finance/overview', '/api/finance/orders', '/api/finance/money', '/api/finance/accounting']) {
    ok(await as.md.get(url), url);
    assert.equal((await as.plant.get(url)).status, 403, url);
  }
});

test('the money of an order hides prices and profit from people who may not see them', async () => {
  const full = ok(await as.finance.get(`/api/orders/${order.id}/money`));
  assert.deepEqual(full.phases.map(p => p.key), ['estimate', 'budget', 'purchase', 'production', 'delivery', 'invoice', 'payment', 'profit']);
  for (const phase of full.phases) for (const line of phase.breakdown) assert.ok(['net', 'tax', 'charge', 'total'].includes(line.kind), phase.key);
  const plant = ok(await as.plant.get(`/api/orders/${order.id}/money`));
  assert.equal(plant.full, false);
  assert.ok(!plant.phases.some(p => ['estimate', 'invoice', 'payment', 'profit'].includes(p.key)));
  assert.ok(!plant.summary?.profit && !plant.taxes?.vat_charged);
  assert.ok((await as.lubumbashi.get(`/api/orders/${order.id}/money`)).status >= 403, 'the other plant');
});

test('dashboard totals agree with the ledger', async () => {
  const o = ok(await as.finance.get('/api/finance/overview'));
  const steps = o.waterfall.filter(s => s.kind === 'step').reduce((sum, s) => sum + s.value, 0);
  const first = o.waterfall[0].kind === 'total' ? o.waterfall[0].value : 0;
  assert.ok(Math.abs(first + steps - o.waterfall.at(-1).value) < 0.05, 'the waterfall adds up');
  assert.equal(o.cash_flow.length, 12);
  assert.ok(o.cash_flow.every(m => Math.abs(m.in - m.out - m.net) < 0.05));
});

test('freight below the estimate, or withdrawn, still agrees with the cost of the order', async () => {
  const reconciliation = async () => ok(await as.md.get(`/api/orders/${order.id}/costs`)).reconciliation;
  const before = (await reconciliation()).difference;
  const url = `/api/orders/${order.id}/inbound-freight`;
  const lower = ok(await as.plant.post(url, { amount: 1000, vat: true }));
  ok(await as.finance.post(`/api/finance/freight/${lower.id}/deduct`, { amount: 800, vat: true }));
  assert.equal((await reconciliation()).difference, before, 'deducted for less');
  const gone = ok(await as.plant.post(url, { amount: 300 }));
  ok(await as.plant.post(`/api/finance/freight/${gone.id}/cancel`));
  assert.equal((await reconciliation()).difference, before, 'withdrawn');
  const list = ok(await as.finance.get('/api/finance/expenses'));
  assert.equal(list.rows.find(r => r.id === gone.id).review, 'cancelled', 'not shown as waiting');
  assert.ok(ok(await as.finance.get(`/api/orders/${order.id}/money`)).cash.some(m => m.out === 928), 'the bank paid 800 and VAT');
  ledgerBalances();
});

test('our own expenses never change what the customer pays', async () => {
  const phase = async key => ok(await as.md.get(`/api/orders/${order.id}/money`)).phases.find(p => p.key === key).breakdown.at(-1).amount;
  const before = await phase('estimate');
  ok(await as.plant.post('/api/finance/expenses', expense({ sales_order_id: order.id, stage: 'order' })));
  assert.equal(await phase('estimate'), before);
});

test('a discounted estimate becomes an order with the same total, line by line', async () => {
  const item = val("SELECT id FROM items WHERE kind = 'finished' LIMIT 1");
  const { id } = ok(await as.finance.post('/api/r/quotations', { customer_id: order.customer_id, site_id: order.site_id, discount_pct: 7, lines: [{ item_id: item, qty: 1000, unit_price: 10.5 }] }), 'estimate');
  app.db.run("UPDATE quotations SET status = 'accepted' WHERE id = ?", id);
  const { goto } = ok(await as.md.act('quotations', id, 'convert'), 'convert');
  const so = Number(goto.split('/').at(-1));
  const lines = app.db.all('SELECT qty, unit_price, amount FROM so_lines WHERE parent_id = ?', so);
  assert.ok(lines.every(l => Math.round(l.qty * l.unit_price) === l.amount), 'invoicing multiplies to the same amount');
  assert.equal(val('SELECT subtotal FROM sales_orders WHERE id = ?', so), lines.reduce((t, l) => t + l.amount, 0));
});

test('an impossible date is refused, and an expense counts on the day it was spent', async () => {
  for (const date of ['2026-02-31', '2026-13-01', 'junk']) assert.equal((await as.plant.post('/api/finance/expenses', expense({ date }))).status, 400, date);
  const { id } = ok(await as.plant.post('/api/finance/expenses', expense({ date: '2026-01-05' })));
  ok(await as.finance.post(`/api/finance/expenses/${id}/review`, { decision: 'approved' }));
  assert.equal(val("SELECT date FROM journals WHERE ref_type = 'expenses' AND ref_id = ?", id), '2026-01-05');
});

test('company figures need a company-wide permission', () => {
  const rbac = require('../server/rbac');
  const user = scope => ({ overrides: [], grants: [{ permission: 'finance.statements.view', scope }] });
  assert.doesNotThrow(() => rbac.requireOrg(user('org'), 'finance.statements.view'));
  assert.throws(() => rbac.requireOrg(user('site'), 'finance.statements.view'));
});

test('example records are added once and never twice', () => {
  const examples = require('../server/finance-sample');
  examples.add();
  const count = () => ['expenses', 'incomes', 'service_invoices', 'recurring_items', 'time_entries', 'journals'].map(t => val(`SELECT COUNT(*) FROM ${t}`));
  const first = count();
  examples.add();
  assert.deepEqual(count(), first);
  ledgerBalances();
});
