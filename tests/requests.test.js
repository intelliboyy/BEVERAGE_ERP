'use strict';
// Requests, approval rules and who may hire.
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');

let app;
const as = {};
test.before(async () => {
  app = await start();
  for (const n of ['md', 'finance', 'buyer', 'quality', 'plant', 'nashik', 'supervisor', 'technician', 'worker', 'hr', 'sales']) as[n] = await app.signIn(n);
});
test.after(() => app.stop());

const val = (sql, ...p) => app.db.val(sql, ...p);
const id = (table, where, ...p) => val(`SELECT id FROM ${table} WHERE ${where}`, ...p);
const ok = (r, what) => assert.ok(r.status < 300, `${what}: ${r.status} ${r.error?.message}`);
const pending = (entity, record) => id('approvals', "entity = ? AND entity_id = ? AND status = 'pending'", entity, record);
const decide = (who, approval, decision = 'approved') => as[who].post(`/api/approvals/${approval}`, { decision });
const pune = () => id('sites', "code = 'PUN'");

async function raise(who, body) {
  const r = await as[who].post('/api/r/requests', { site_id: pune(), ...body });
  ok(r, 'raise');
  ok(await as[who].act('requests', r.data.id, 'submit'), 'send');
  return r.data.id;
}
const status = record => val('SELECT status FROM requests WHERE id = ?', record);

test('only HR adds employees, and nobody else can give that right away', async () => {
  const body = { code: 'E900', name: 'New Joiner', site_id: pune(), department_id: id('departments', "code = 'PRD'") };
  for (const who of ['md', 'finance', 'plant']) assert.equal((await as[who].post('/api/r/employees', body)).status, 403, who);
  ok(await as.hr.post('/api/r/employees', body), 'HR adds');
  const grant = [{ permission: 'hr.employees.create', scope: 'org' }];
  assert.equal((await as.md.post('/api/admin/roles', { key: 'hirer', name: 'Hirer', level: 5, grants: grant })).status, 403);
  const hr = (await as.md.get('/api/admin/roles')).data.roles.find(r => r.key === 'hr_manager');
  ok(await as.md.patch(`/api/admin/roles/${hr.id}`, { ...hr, inherits: '', grants: hr.grants }), 'MD can still edit the HR role');
});

test('a supervisor material request goes to the plant manager, then the MD, then a purchase order', async () => {
  const item = id('items', "code = 'SUG'");
  const request = await raise('supervisor', { type: 'material', description: 'Sugar', item_id: item, qty: 100, amount: 4000 });
  assert.equal((await decide('md', pending('requests', request))).status, 403, 'the plant manager goes first');
  assert.equal((await decide('nashik', pending('requests', request))).status, 403, 'the other plant has no say');
  ok(await decide('plant', pending('requests', request)), 'plant manager');
  ok(await decide('md', pending('requests', request)), 'MD');
  assert.equal(status(request), 'approved');
  const supplier = id('suppliers', '1 = 1');
  assert.equal((await as.plant.act('requests', request, 'order', { supplier_id: supplier })).status, 403);
  ok(await as.md.act('requests', request, 'order', { supplier_id: supplier }), 'order');
  assert.equal(status(request), 'ordered');
  assert.equal(val('SELECT p.status FROM requests r JOIN purchase_orders p ON p.id = r.po_id WHERE r.id = ?', request), 'draft');
});

test('a plant manager material request needs a supplier quote before it reaches the MD', async () => {
  const request = await raise('plant', { type: 'material', description: 'Closures', item_id: id('items', "code = 'CAP'"), qty: 1000 });
  assert.equal((await decide('buyer', pending('requests', request))).status, 409, 'quote first');
  ok(await as.buyer.act('requests', request, 'quote', { supplier_id: id('suppliers', '1 = 1'), unit_price: 0.5 }), 'quote');
  ok(await decide('buyer', pending('requests', request)), 'procurement');
  ok(await decide('md', pending('requests', request)), 'MD');
  assert.equal(status(request), 'approved');
});

test('spare parts and lab spend follow their own routes', async () => {
  const spare = await raise('technician', { type: 'spare', description: 'Seal kit' });
  ok(await decide('plant', pending('requests', spare)), 'approve spare');
  ok(await as.plant.act('requests', spare, 'fulfil'), 'supply');
  assert.equal(status(spare), 'fulfilled');

  const lab = await raise('quality', { type: 'lab', description: 'Buffers', amount: 900 });
  ok(await decide('plant', pending('requests', lab)), 'approve lab');
  assert.equal(status(lab), 'converted');
  const expense = val('SELECT expense_id FROM requests WHERE id = ?', lab);
  ok(await decide('md', pending('expenses', expense)), 'MD');
  ok(await decide('finance', pending('expenses', expense)), 'Finance');
  assert.equal(val('SELECT status FROM expenses WHERE id = ?', expense), 'approved');
});

test('people only raise the kinds of request their role allows, for their own plant', async () => {
  const body = { type: 'lab', description: 'x', amount: 5, site_id: pune() };
  assert.equal((await as.technician.post('/api/r/requests', body)).status, 403);
  assert.equal((await as.worker.post('/api/r/requests', body)).status, 403);
  assert.equal((await as.supervisor.post('/api/r/requests', { type: 'spare', description: 'x', site_id: id('sites', "code = 'NSK'") })).status, 403);
});

test('only the MD changes approval rules, and new requests follow them', async () => {
  for (const who of ['finance', 'plant', 'hr']) assert.equal((await as[who].get('/api/approval-rules')).status, 403, who);
  assert.equal((await as.md.post('/api/approval-rules/expense', { first_role: 'finance_head', second_role: 'finance_head' })).status, 400);
  assert.equal((await as.md.post('/api/approval-rules/expense', { first_role: 'site_manager' })).status, 400, 'no money limit');
  ok(await as.md.post('/api/approval-rules/expense', { first_role: 'managing_director', second_role: 'finance_head', skip_below: 10000 }), 'save');

  const spend = async amount => {
    const e = await as.plant.post('/api/r/expenses', { account_id: id('accounts', "code = '5200'"), amount, description: 'Bits', site_id: pune() });
    ok(await as.plant.act('expenses', e.data.id, 'submit'), 'submit');
    return val('SELECT status FROM expenses WHERE id = ?', e.data.id);
  };
  assert.equal(await spend(500), 'pending_finance', 'small amounts go straight to Finance');
  assert.equal(await spend(50000), 'pending_approval');

  const record = await as.plant.get(`/api/r/expenses/${id('expenses', "description = 'Bits'")}`);
  assert.equal(record.data.track[0].label, 'Raised');
});

test('sales runs customers without reaching money or people', async () => {
  ok(await as.sales.post('/api/r/customers', { name: 'Fresh Mart' }), 'customer');
  for (const url of ['/api/r/journals', '/api/r/employees', '/api/r/expenses']) assert.equal((await as.sales.get(url)).status, 403, url);
});
