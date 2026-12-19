'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, PASSWORD } = require('./helpers');

let app;
const as = {};
test.before(async () => {
  app = await start();
  for (const n of ['md', 'finance', 'plant', 'lubumbashi', 'supervisor', 'worker', 'worker2', 'buyer', 'quality', 'technician']) as[n] = await app.signIn(n);
  // No built-in role only administers users, so the escalation checks make one.
  await as.md.post('/api/admin/roles', { key: 'user_admin', name: 'User admin', level: 2, grants: [{ permission: 'admin.*.*', scope: 'org' }] });
  await as.md.post('/api/admin/users', { name: 'Admin', email: 'admin@brimworks.internal', password: 'Temporary-123', roles: ['user_admin'] });
  const temporary = await app.signIn('admin', 'Temporary-123');
  await temporary.post('/api/auth/password', { current: 'Temporary-123', next: 'Permanent-12345' });
  as.admin = await app.signIn('admin', 'Permanent-12345');
});
test.after(() => app.stop());

const idOf = (table, where, ...p) => app.db.val(`SELECT id FROM ${table} WHERE ${where}`, ...p);

test('requests without a session are refused', async () => {
  for (const url of ['/api/me', '/api/r/invoices', '/api/dashboard', '/api/files/1']) {
    assert.equal((await fetch(app.base + url)).status, 401, url);
  }
  assert.equal((await fetch(app.base + '/demo/app.js', { redirect: 'manual' })).status, 404);
});

test('wrong passwords are refused and lock the account', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await app.signIn('technician', 'nope-nope-1')).status, 401);
  assert.equal((await app.signIn('technician')).status, 401, 'locked even with the right password');
});

test('writes need the CSRF token', async () => {
  const r = await fetch(app.base + '/api/notifications/read', { method: 'POST', headers: { cookie: as.md.headers.cookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
});

test('modules outside a role are refused by the API, not just hidden', async () => {
  for (const [who, url] of [
    ['worker', '/api/r/invoices'], ['worker', '/api/r/employees'], ['worker', '/api/admin/users'], ['worker', '/api/reports/profit_and_loss'],
    ['buyer', '/api/r/employees'], ['quality', '/api/r/journals'], ['admin', '/api/r/invoices'], ['admin', '/api/reports/payroll'],
    ['plant', '/api/reports/profit_and_loss'], ['supervisor', '/api/export/work_orders'], ['finance', '/api/integrations']
  ]) assert.equal((await as[who].get(url)).status, 403, `${who} ${url}`);
  const resources = (await as.worker.get('/api/me')).data.resources.map(r => r.key);
  assert.ok(!resources.includes('invoices') && !resources.includes('journals'));
});

test('metadata supplies choices for every select and status field', async () => {
  for (const role of ['md', 'finance', 'plant', 'lubumbashi', 'supervisor', 'worker', 'worker2', 'buyer', 'quality', 'technician', 'admin']) {
    const me = (await as[role].get('/api/me')).data;
    for (const resource of me.resources) {
      for (const field of resource.fields.filter(f => ['select', 'status'].includes(f.type))) {
        assert.ok(Array.isArray(field.options), `${role}/${resource.key}/${field.name}`);
      }
    }
  }
});

test('unauthorised actions are blocked', async () => {
  // The plant fulfils its own orders now; another plant's order stays out of reach.
  const elsewhere = idOf('sales_orders', "status = 'confirmed' AND site_id = ?", idOf('sites', "code = 'LUB'"));
  assert.ok([403, 404].includes((await as.plant.act('sales_orders', elsewhere, 'allocate')).status));
  const so = idOf('sales_orders', "status = 'confirmed' AND site_id = ?", idOf('sites', "code = 'KIN'"));
  assert.equal((await as.quality.act('sales_orders', so, 'allocate')).status, 403);
  assert.equal((await as.worker.post('/api/r/customers', { name: 'X' })).status, 403);
  assert.equal((await as.quality.post('/api/r/customers', { name: 'X' })).status, 403);
  assert.equal((await as.quality.del('/api/r/customers/1')).status, 403);
});

test('a site manager sees and changes only their own site', async () => {
  const pune = idOf('sites', "code = 'KIN'");
  const lubumbashi = idOf('sites', "code = 'LUB'");
  const list = await as.lubumbashi.get('/api/r/lots?size=100');
  assert.equal(list.status, 200);
  assert.ok(list.data.rows.length > 0 && list.data.rows.every(r => r.site_id === lubumbashi));
  const puneWo = idOf('work_orders', 'site_id = ?', pune);
  assert.equal((await as.lubumbashi.get(`/api/r/work_orders/${puneWo}`)).status, 404);
  assert.equal((await as.lubumbashi.patch(`/api/r/work_orders/${puneWo}`, { version: 1, qty_planned: 1 })).status, 404);
  const product = idOf('items', "code = 'CL300P'");
  const r = await as.lubumbashi.post('/api/r/work_orders', { product_id: product, line_id: idOf('production_lines', "code = 'L1'"), site_id: pune, qty_planned: 10 });
  assert.ok([400, 403].includes(r.status), 'cannot create work at another site');
  assert.equal((await as.lubumbashi.post('/api/r/tasks', { title: 'x', site_id: pune })).status, 403);
});

test('workers only reach their own records', async () => {
  const mine = await as.worker.get('/api/r/tasks');
  const other = await as.worker2.get('/api/r/tasks');
  assert.ok(mine.data.total > 0);
  assert.equal(other.data.total, 0);
  const task = mine.data.rows[0];
  assert.equal((await as.worker2.get(`/api/r/tasks/${task.id}`)).status, 404);
  assert.equal((await as.worker.patch(`/api/r/tasks/${task.id}`, { version: task.version, title: 'changed' })).status, 403, 'cannot rewrite instructions');
  assert.equal((await as.worker.act('tasks', task.id, 'done')).status, 200);
  const attendance = await as.worker.get('/api/r/attendance');
  const own = idOf('employees', 'user_id = ?', idOf('users', "email = 'worker@brimworks.internal'"));
  assert.ok(attendance.data.rows.every(r => r.employee_id === own), 'only their own attendance');
  assert.equal((await as.worker.post('/api/r/attendance', { employee_id: 1 })).status, 403);
  assert.equal((await as.worker.post('/api/clock')).status, 200);
  assert.equal((await as.worker.get('/api/r/attendance')).data.total, attendance.data.total + 1);
  const otherEmployee = idOf('employees', 'user_id = ?', idOf('users', "email = 'technician@brimworks.internal'"));
  assert.equal((await as.worker.post('/api/r/leave', { employee_id: otherEmployee, from_date: '2027-01-04', to_date: '2027-01-04', type: 'sick' })).status, 400);
});

test('salary and bank fields are hidden without the sensitive permission', async () => {
  const hr = await as.finance.get('/api/r/employees');
  assert.ok(hr.data.rows[0].monthly_salary > 0);
  const plant = await as.plant.get('/api/r/employees');
  assert.equal(plant.status, 200);
  assert.ok(plant.data.rows.every(r => !('monthly_salary' in r) && !('bank_account' in r)));
  const report = await as.plant.get('/api/reports/employees');
  assert.ok(report.data.columns.every(c => c.key !== 'salary'));
  assert.ok(report.data.rows.every(r => !('salary' in r)));
  assert.equal((await as.plant.get('/api/r/employees?sort=monthly_salary&f_monthly_salary=1')).status, 400);
});

test('users cannot escalate their own or anyone else’s access', async () => {
  const adminId = idOf('users', "email = 'admin@brimworks.internal'");
  const mdId = idOf('users', "email = 'md@brimworks.internal'");
  assert.equal((await as.admin.patch(`/api/admin/users/${adminId}`, { roles: ['managing_director'] })).status, 403);
  assert.equal((await as.admin.patch(`/api/admin/users/${mdId}`, { password: 'Takeover-12345' })).status, 403);
  assert.equal((await as.admin.post('/api/admin/users', { name: 'n', email: 'n@brimworks.internal', password: 'Temporary-123', roles: ['managing_director'] })).status, 403);
  assert.equal((await as.admin.post('/api/admin/roles', { key: 'sneaky', name: 'Sneaky', level: 7, grants: [{ permission: 'finance.*.*', scope: 'org' }] })).status, 403);
  assert.equal((await as.buyer.post('/api/admin/users', { name: 'n' })).status, 403);
  assert.equal((await as.admin.post('/api/admin/roles', { key: 'borrowed', name: 'Borrowed', level: 7, inherits: 'finance_head', grants: [] })).status, 403);
});

test('custom roles and per-user overrides are enforced immediately', async () => {
  const role = await as.md.post('/api/admin/roles', { key: 'stock_auditor', name: 'Stock auditor', level: 7, grants: [{ permission: 'inventory.lots.view', scope: 'site' }] });
  assert.equal(role.status, 200, role.error?.message);
  const site = idOf('sites', "code = 'LUB'");
  const user = await as.md.post('/api/admin/users', { name: 'Auditor', email: 'auditor@brimworks.internal', password: 'Temporary-123', site_id: site, roles: ['stock_auditor'] });
  assert.equal(user.status, 200, user.error?.message);
  let session = await app.signIn('auditor', 'Temporary-123');
  assert.equal((await session.get('/api/r/lots')).status, 403, 'temporary password must be changed first');
  assert.equal((await session.post('/api/auth/password', { current: 'Temporary-123', next: 'Permanent-12345' })).status, 200);
  assert.equal((await session.get('/api/r/lots')).status, 200);
  assert.equal((await as.md.patch(`/api/admin/users/${user.data.id}`, { overrides: [{ permission: 'inventory.lots.view', effect: 'deny', scope: 'org' }] })).status, 200);
  assert.equal((await session.get('/api/r/lots')).status, 401, 'session ends when access changes');
  session = await app.signIn('auditor', 'Permanent-12345');
  assert.equal((await session.get('/api/r/lots')).status, 403);
});

test('approvals: no self-approval, order and scope are enforced', async () => {
  const site = idOf('sites', "code = 'KIN'");
  const claim = await as.plant.post('/api/r/expenses', { account_id: idOf('accounts', "code = '5200'"), amount: 900000, description: 'Chiller', site_id: site });
  assert.equal(claim.status, 201);
  assert.equal((await as.plant.act('expenses', claim.data.id, 'submit')).status, 200);
  const approval = idOf('approvals', "entity = 'expenses' AND entity_id = ?", claim.data.id);
  const decide = (who, decision) => as[who].post(`/api/approvals/${approval}`, { decision });
  assert.equal((await decide('plant', 'approved')).status, 403, 'own request');
  assert.equal((await decide('buyer', 'approved')).status, 403, 'no permission');
  assert.equal((await decide('finance', 'approved')).status, 403, 'the MD decides first');
  assert.equal((await decide('md', 'rejected')).status, 200);
  assert.equal(app.db.val('SELECT status FROM expenses WHERE id = ?', claim.data.id), 'rejected');
  assert.equal((await decide('md', 'approved')).status, 409);
});

test('files: validation, permission by parent record, history and safe headers', async () => {
  const invoice = idOf('invoices', '1=1');
  const pdf = Buffer.from('%PDF-1.4\n% test\n');
  const url = `/api/documents/invoices/${invoice}`;
  const up = await as.md.post(`${url}?name=${encodeURIComponent('../../proof.pdf')}`, pdf);
  assert.equal(up.status, 200, up.error?.message);
  assert.equal((await as.md.post(`${url}?name=proof.pdf`, pdf)).data.duplicate, true);
  assert.equal((await as.md.post(`${url}?name=proof.pdf`, Buffer.from('%PDF-1.4\nsecond'))).status, 200);
  assert.equal((await as.md.post(`${url}?name=run.exe`, pdf)).status, 400);
  assert.equal((await as.md.post(`${url}?name=fake.png`, pdf)).status, 400);
  const list = await as.finance.get(url);
  assert.deepEqual(list.data.map(d => [d.name, d.revision]), [['proof.pdf', 2], ['proof.pdf', 1]]);
  const file = await as.finance.get(`/api/files/${up.data.id}`);
  assert.equal(file.status, 200);
  assert.match(file.headers.get('content-disposition'), /^attachment/);
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(file.buffer.equals(pdf));
  assert.equal((await as.worker.get(`/api/files/${up.data.id}`)).status, 403);
  assert.equal((await as.worker.post(`${url}?name=a.pdf`, pdf)).status, 403);
});

test('input is validated and static paths cannot be traversed', async () => {
  assert.equal((await as.md.post('/api/r/customers', {})).status, 400);
  assert.equal((await as.md.post('/api/r/customers', { name: 'a', credit_limit: -1 })).status, 400);
  assert.equal((await as.md.get('/api/r/customers?f_password=1')).status, 400);
  assert.equal((await as.md.get("/api/r/customers?sort=name;DROP TABLE users&q=' OR 1=1--")).status, 200);
  assert.equal((await as.md.get('/api/r/__proto__')).status, 404);
  for (const p of ['/demo/%2e%2e/server/db.js', '/demo/server/db.js', '/js/..%2f..%2fpackage.json', '/var/erp.db', '/config/roles.json']) {
    assert.equal((await as.md.get(p)).status, 404, p);
  }
  assert.equal((await as.md.get('/demo/core/clock.js')).status, 404);
});

test('each browser tab keeps its own sign-in', async () => {
  const jar = {};
  const call = async (path, { tab, fresh, body, csrf } = {}) => {
    const headers = { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    if (tab) headers['x-erp-tab'] = tab;
    if (fresh) headers['x-erp-new-tab'] = '1';
    if (body) headers['content-type'] = 'application/json';
    if (csrf) headers['x-csrf-token'] = csrf;
    const res = await fetch(app.base + '/api' + path, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const [name, value] = pair.split('=');
      if (value) jar[name] = value; else delete jar[name];
    }
    return { status: res.status, data: (await res.json()).data };
  };
  const signIn = (tab, who) => call('/auth/login', { tab, body: { email: `${who}@brimworks.internal`, password: PASSWORD } });
  const who = async (tab, fresh) => (await call('/me', { tab, fresh })).data?.user.email;

  await signIn('aaaaaaaaaaaa', 'plant');
  await signIn('bbbbbbbbbbbb', 'md');
  assert.equal(await who('aaaaaaaaaaaa'), 'plant@brimworks.internal', 'a later sign-in elsewhere does not take over');
  assert.equal(await who('bbbbbbbbbbbb'), 'md@brimworks.internal');
  assert.equal(await who('cccccccccccc', true), 'md@brimworks.internal', 'a new tab takes the latest sign-in');

  const me = (await call('/me', { tab: 'aaaaaaaaaaaa' })).data;
  await call('/auth/logout', { tab: 'aaaaaaaaaaaa', csrf: me.csrf, body: {} });
  assert.equal((await call('/me', { tab: 'aaaaaaaaaaaa' })).status, 401, 'an ended tab does not become another user');
  assert.equal(await who('bbbbbbbbbbbb'), 'md@brimworks.internal');
});

test('payslip amounts stay private while plant managers retain site-wide rows', async () => {
  const ownEmployee = idOf('employees', 'user_id = ?', idOf('users', "email = 'plant@brimworks.internal'"));
  const list = await as.plant.get('/api/r/payslips?size=100');
  assert.equal(list.status, 200);
  const own = list.data.rows.find(r => r.employee_id === ownEmployee);
  const others = list.data.rows.filter(r => r.employee_id !== ownEmployee);
  assert.ok(own && own.gross > 0 && own.deductions >= 0 && own.net > 0, 'own payslip has full amounts');
  assert.ok(others.length > 0, 'plant manager retains site-wide payslip rows');
  assert.ok(others.every(r => !('gross' in r) && !('deductions' in r) && !('net' in r)), 'other payslip amounts are omitted');

  const other = others[0];
  const detail = await as.plant.get(`/api/r/payslips/${other.id}`);
  assert.equal(detail.status, 200);
  assert.ok(!('gross' in detail.data.record) && !('deductions' in detail.data.record) && !('net' in detail.data.record));
});

test('material plan only exposes standard cost to cost viewers', async () => {
  for (const who of ['plant', 'quality', 'supervisor']) {
    const report = await as[who].get('/api/reports/material_plan');
    assert.equal(report.status, 200);
    assert.ok(report.data.rows.length > 0);
    assert.ok(report.data.rows.every(r => !('std_cost' in r)));
    const csv = await as[who].get('/api/reports/material_plan?format=csv');
    if (csv.status === 200) assert.ok(!csv.buffer.toString().includes('Standard cost'));
    else assert.equal(csv.status, 403);
  }
  for (const who of ['buyer', 'md']) {
    const report = await as[who].get('/api/reports/material_plan');
    assert.equal(report.status, 200);
    assert.ok(report.data.rows.some(r => 'std_cost' in r));
  }
  const csv = await as.md.get('/api/reports/material_plan?format=csv');
  assert.equal(csv.status, 200);
  assert.match(csv.buffer.toString(), /Standard cost/);
} );

test('payslip print refuses masked colleagues but prints own amounts', async () => {
  const plantId = idOf('users', "email = 'plant@brimworks.internal'");
  const grant = await as.md.patch(`/api/admin/users/${plantId}`, { overrides: [{ permission: 'hr.payslips.export', effect: 'allow', scope: 'site' }] });
  assert.equal(grant.status, 200);
  const plant = await app.signIn('plant');
  const list = await plant.get('/api/r/payslips?size=100');
  const own = list.data.rows.find(r => r.employee_id === idOf('employees', 'user_id = ?', plantId));
  const other = list.data.rows.find(r => r.employee_id !== own.employee_id);
  const ownPrint = await plant.get(`/api/print/payslips/${own.id}`);
  assert.equal(ownPrint.status, 200);
  const amount = own.gross.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  assert.ok(ownPrint.buffer.toString('latin1').includes(amount));
  const otherPrint = await plant.get(`/api/print/payslips/${other.id}`);
  assert.equal(otherPrint.status, 403);
  assert.equal(otherPrint.error?.message, 'Payslip amounts are restricted');
}
);
