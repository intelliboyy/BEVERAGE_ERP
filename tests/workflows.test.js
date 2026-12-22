'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const { start, clearOrder, approveFreight } = require('./helpers');

let app;
const as = {};
test.before(async () => {
  app = await start();
  for (const n of ['md', 'finance', 'plant', 'lubumbashi', 'supervisor', 'quality', 'buyer', 'hr', 'technician', 'worker']) as[n] = await app.signIn(n);
  as.sales = as.md; // head office handles sales
});
test.after(() => app.stop());

const val = (sql, ...p) => app.db.val(sql, ...p);
const id = (table, where, ...p) => val(`SELECT id FROM ${table} WHERE ${where}`, ...p);
const ok = (r, what) => assert.ok(r.status < 300, `${what}: ${r.status} ${r.error?.message || ''}`);

/** The books must balance and stock must equal the sum of its movements. */
function assertIntegrity() {
  assert.equal(val('SELECT COALESCE(SUM(debit) - SUM(credit), 0) FROM journal_lines'), 0, 'ledger balances');
  assert.equal(val('SELECT COUNT(*) FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING SUM(debit) <> SUM(credit))'), 0);
  assert.equal(val('SELECT COUNT(*) FROM lots l WHERE ABS(l.qty - (SELECT COALESCE(SUM(qty),0) FROM stock_moves m WHERE m.lot_id = l.id)) > 0.01'), 0, 'stock matches movements');
}

test('seeded data is consistent', assertIntegrity);

test('procure: order, approve, receive, pay', async () => {
  const sugar = id('items', "code = 'SUG'");
  const site = id('sites', "code = 'KIN'");
  const before = val('SELECT SUM(qty) FROM lots WHERE item_id = ? AND site_id = ?', sugar, site);
  const po = await as.md.post('/api/r/purchase_orders', { supplier_id: id('suppliers', "name = 'Sucrerie Mbali SARL'"), site_id: site, lines: [{ item_id: sugar, qty: 1000 }] });
  ok(po, 'create');
  assert.equal(val('SELECT total FROM purchase_orders WHERE id = ?', po.data.id), 1000 * 175266 * 1.16);
  assert.equal((await as.plant.act('purchase_orders', po.data.id, 'receive')).status, 409, 'not before approval');
  ok(await as.md.act('purchase_orders', po.data.id, 'submit'), 'submit');
  const approval = id('approvals', "entity = 'purchase_orders' AND entity_id = ? AND status = 'pending'", po.data.id);
  ok(await as.finance.post('/api/approvals/' + approval, { decision: 'approved' }), 'Finance approves');
  assert.equal((await as.buyer.act('purchase_orders', po.data.id, 'receive')).status, 403, 'the plant receives, not procurement');
  // Receipt no longer takes a quality answer: everything waits in quarantine until Quality inspects it.
  ok(await as.plant.act('purchase_orders', po.data.id, 'receive', { lot_code: 'SUG-TEST' }), 'receive');
  assert.equal(val('SELECT SUM(qty) FROM lots WHERE item_id = ? AND site_id = ?', sugar, site), before + 1000);
  const received = id('lots', "code = 'SUG-TEST' AND item_id = ?", sugar);
  assert.equal(val('SELECT status FROM lots WHERE id = ?', received), 'quarantine');
  assert.equal((await as.finance.act('purchase_orders', po.data.id, 'pay', { amount: 100 })).status, 409, 'no payment while the delivery is uninspected');
  const inspection = await as.quality.post('/api/r/inspections', { lot_id: received, site_id: site, appearance: 'pass', quantity_ok: 'pass', certificate_ok: 'pass' });
  ok(inspection, 'inspect delivery');
  ok(await as.quality.act('inspections', inspection.data.id, 'release'), 'release delivery');
  assert.equal((await as.finance.act('purchase_orders', po.data.id, 'pay', { amount: 1e9 })).status, 400, 'no overpayment');

  const payment = await as.finance.act('purchase_orders', po.data.id, 'pay', { amount: 100 });
  ok(payment, 'pay before a bill');
  assert.match(payment.data.warning, /no matched supplier bill/i);
  assert.equal(val('SELECT paid FROM purchase_orders WHERE id = ?', po.data.id), 10000);

  const journals = val('SELECT COUNT(*) FROM journals');
  const bill = async (bill_no, amount) => {
    const result = await as.finance.post('/api/r/supplier_bills', { bill_no, purchase_order_id: po.data.id, amount });
    ok(result, bill_no);
    const detail = await as.finance.get('/api/r/supplier_bills/' + result.data.id);
    ok(detail, bill_no);
    return detail.data.record;
  };
  const mismatch = await bill('MBALI-LOW', 100);
  assert.equal(mismatch.status, 'mismatch');
  assert.match(mismatch.note, /Bill amount differs from the unbilled received value including tax/);
  assert.equal((await bill('MBALI-1000', 2033085.60)).status, 'matched');
  const duplicate = await bill('MBALI-REPEAT', 2033085.60);
  assert.equal(duplicate.status, 'mismatch');
  assert.match(duplicate.note, /No unbilled receipt is available/);
  assert.equal(val('SELECT COUNT(*) FROM journals'), journals);

  const balance = await as.finance.act('purchase_orders', po.data.id, 'pay', { amount: 2032985.60 });
  ok(balance, 'pay remaining balance');
  assert.equal(balance.data.warning, undefined);
  assert.equal(val('SELECT paid FROM purchase_orders WHERE id = ?', po.data.id), 203308560);
  assertIntegrity();
});

test('make: release checks material, completion consumes lots, quality gates sale', async () => {
  const site = id('sites', "code = 'KIN'");
  const product = id('items', "code = 'OR330C'");
  const line = id('production_lines', "code = 'L2'");
  const huge = await as.plant.post('/api/r/work_orders', { product_id: product, line_id: line, qty_planned: 1e6 });
  ok(huge, 'plan');
  assert.equal((await as.plant.act('work_orders', huge.data.id, 'release')).status, 409);

  const wo = await as.plant.post('/api/r/work_orders', { product_id: product, line_id: line, qty_planned: 1000 });
  ok(wo, 'plan');
  ok(await as.plant.act('work_orders', wo.data.id, 'release'), 'release');
  ok(await as.plant.act('work_orders', wo.data.id, 'start'), 'start');
  ok(await as.plant.act('work_orders', wo.data.id, 'complete', { qty_good: 990 }), 'complete');
  const lot = val('SELECT lot_id FROM work_orders WHERE id = ?', wo.data.id);
  assert.equal(val('SELECT status FROM lots WHERE id = ?', lot), 'quarantine');

  const customer = id('customers', '1=1');
  const order = async () => {
    const so = await as.sales.post('/api/r/sales_orders', { customer_id: customer, site_id: site, lines: [{ item_id: product, qty: 100 }] });
    ok(so, 'order');
    ok(await as.sales.act('sales_orders', so.data.id, 'confirm'), 'confirm');
    clearOrder(so.data.id);
    return so.data.id;
  };
  const so = await order();
  assert.equal((await as.sales.act('sales_orders', so, 'allocate')).status, 409, 'quarantined stock cannot be sold');

  const bad = await as.quality.post('/api/r/inspections', { lot_id: lot, site_id: site, brix: 20, co2: 2.8, ph: 3.1, fill_ml: 332, micro: 'pass' });
  ok(bad, 'inspect');
  assert.equal((await as.quality.act('inspections', bad.data.id, 'release')).status, 409, 'out of spec');
  ok(await as.quality.patch(`/api/r/inspections/${bad.data.id}`, { version: 1, brix: 11.5 }), 'retest');
  ok(await as.quality.act('inspections', bad.data.id, 'release'), 'release');
  clearOrder(so);
  ok(await as.sales.act('sales_orders', so, 'allocate'), 'allocate');
  await approveFreight(as.plant, as.finance, so);
  ok(await as.sales.act('sales_orders', so, 'dispatch'), 'dispatch');

  const inv = app.db.get('SELECT * FROM invoices WHERE sales_order_id = ?', so);
  assert.equal(inv.total, Math.round(100 * 3619000 * 1.1 * 1.16));
  assert.equal(val('SELECT SUM(tax) FROM invoice_lines WHERE invoice_id=?', inv.id), inv.total - inv.subtotal - inv.excise);
  assert.equal(inv.excise, inv.subtotal * 0.1);
  assert.equal(inv.igst, 0);
  ok(await as.finance.act('invoices', inv.id, 'receipt', { amount: inv.total / 100 }), 'receipt');
  assert.equal(val('SELECT status FROM invoices WHERE id = ?', inv.id), 'paid');

  const t = await as.quality.get(`/api/trace/${lot}`);
  ok(t, 'trace');
  assert.ok(t.data.inputs.some(i => i.lot.startsWith('ORC')), 'consumed lots are recorded');
  assert.equal(t.data.shipments[0].qty, 100);

  // A recalled lot cannot be shipped even if already allocated.
  const so2 = await order();
  ok(await as.sales.act('sales_orders', so2, 'allocate'), 'allocate');
  ok(await as.plant.act('dispatches', val('SELECT id FROM dispatches WHERE sales_order_id = ?', so), 'deliver', { delivered_on: '2026-12-20', received_by: 'Desk' }), 'deliver');
  await approveFreight(as.plant, as.finance, so2);
  ok(await as.quality.act('lots', lot, 'block'), 'block');
  const refused = await as.sales.act('sales_orders', so2, 'dispatch');
  assert.equal(refused.status, 409);
  assert.doesNotMatch(refused.error.message, /freight/i);
  ok(await as.sales.act('sales_orders', so2, 'cancel'), 'cancel');
  assertIntegrity();
});

test('credit limit stops an order', async () => {
  const c = await as.sales.post('/api/r/customers', { name: 'Small Trader', credit_limit: 100 });
  ok(c, 'customer');
  const so = await as.sales.post('/api/r/sales_orders', { customer_id: c.data.id, site_id: id('sites', "code = 'KIN'"), lines: [{ item_id: id('items', "code = 'CL300P'"), qty: 10 }] });
  assert.equal((await as.sales.act('sales_orders', so.data.id, 'confirm')).status, 409);
});

test('quotation converts once into a priced sales order', async () => {
  const q = await as.sales.post('/api/r/quotations', { customer_id: id('customers', '1=1'), site_id: id('sites', "code = 'KIN'"), lines: [{ item_id: id('items', "code = 'MG200T'"), qty: 10 }] });
  ok(q, 'quote');
  for (const a of ['send', 'accept', 'convert']) ok(await as.sales.act('quotations', q.data.id, a), a);
  assert.equal(val('SELECT total FROM sales_orders WHERE quotation_id = ?', q.data.id), Math.round(10 * 3276000 * 1.1 * 1.16));
  assert.equal((await as.sales.act('quotations', q.data.id, 'convert')).status, 409);
});

test('stale edits are rejected', async () => {
  const c = id('customers', '1=1');
  const version = val('SELECT version FROM customers WHERE id = ?', c);
  ok(await as.sales.patch(`/api/r/customers/${c}`, { version, phone: '1' }), 'first');
  assert.equal((await as.sales.patch(`/api/r/customers/${c}`, { version, phone: '2' })).status, 409);
});

test('manual journals must balance', async () => {
  const bank = id('accounts', "code = '1000'");
  const equity = id('accounts', "code = '3000'");
  assert.equal((await as.finance.post('/api/r/journals', { memo: 'x', lines: [{ account_id: bank, debit: 10 }, { account_id: equity, credit: 9 }] })).status, 400);
  ok(await as.finance.post('/api/r/journals', { memo: 'capital', lines: [{ account_id: bank, debit: 10 }, { account_id: equity, credit: 10 }] }), 'journal');
  const bs = (await as.finance.get('/api/reports/balance_sheet')).data.rows;
  const total = type => bs.filter(r => r.type === type).reduce((s, r) => s + r.amount, 0);
  assert.ok(Math.abs(total('asset') - total('liability') - total('equity')) < 0.01, 'balance sheet balances');
});

test('leave approval writes attendance; payroll deducts unpaid days', async () => {
  const emp = id('employees', 'user_id = ?', id('users', "email = 'worker@visio.internal'"));
  const leave = await as.worker.post('/api/r/leave', { employee_id: emp, from_date: '2027-02-01', to_date: '2027-02-02', type: 'unpaid' });
  ok(leave, 'leave');
  ok(await as.worker.act('leave', leave.data.id, 'submit'), 'submit');
  const approval = id('approvals', "entity = 'leave_requests' AND entity_id = ?", leave.data.id);
  assert.equal((await as.plant.post(`/api/approvals/${approval}`, { decision: 'approved' })).status, 403, "operator leave is the supervisor's");
  ok(await as.supervisor.post(`/api/approvals/${approval}`, { decision: 'approved' }), 'approve');
  assert.equal(val("SELECT COUNT(*) FROM attendance WHERE employee_id = ? AND status = 'unpaid_leave'", emp), 2);

  const run = await as.finance.post('/api/r/payroll_runs', { period: '2027-02', site_id: id('sites', "code = 'KIN'") });
  ok(run, 'run');
  ok(await as.finance.act('payroll_runs', run.data.id, 'build'), 'build');
  const slip = app.db.get('SELECT * FROM payslips WHERE run_id = ? AND employee_id = ?', run.data.id, emp);
  assert.equal(slip.deductions, Math.round(43200000 * 2 / 28));
  assert.ok((await as.worker.get('/api/r/payslips')).data.rows.every(p => p.run_id !== run.data.id), 'hidden until approved');
  ok(await as.finance.act('payroll_runs', run.data.id, 'submit'), 'submit');
  const a2 = id('approvals', "entity = 'payroll_runs' AND entity_id = ?", run.data.id);
  assert.equal((await as.finance.post(`/api/approvals/${a2}`, { decision: 'approved' })).status, 403, 'finance prepared it');
  ok(await as.md.post(`/api/approvals/${a2}`, { decision: 'approved' }), 'approve payroll');
  assert.ok((await as.worker.get('/api/r/payslips')).data.rows.some(p => p.run_id === run.data.id), 'visible once approved');
  ok(await as.finance.act('payroll_runs', run.data.id, 'pay'), 'pay');
  assertIntegrity();
});

test('material plan creates draft purchase orders', async () => {
  const site = id('sites', "code = 'KIN'");
  const r = await as.md.post('/api/mrp/orders', { site_id: site });
  ok(r, 'mrp');
  assert.ok(r.data.created.length > 0);
  assert.equal((await as.md.post('/api/mrp/orders', { site_id: site })).data.created.length, 0, 'open drafts count as supply');
});

/** Entries of a ZIP file, inflated. */
function unzip(buffer) {
  const out = {};
  for (let at = 0; buffer.readUInt32LE(at) === 0x04034b50;) {
    const size = buffer.readUInt32LE(at + 18);
    const nameLength = buffer.readUInt16LE(at + 26);
    const name = buffer.toString('utf8', at + 30, at + 30 + nameLength);
    const data = zlib.inflateRawSync(buffer.subarray(at + 30 + nameLength, at + 30 + nameLength + size));
    assert.equal(zlib.crc32(data), buffer.readUInt32LE(at + 14), 'crc ' + name);
    out[name] = data.toString('utf8');
    at += 30 + nameLength + size;
  }
  return out;
}

test('order profitability rows include a link to the order', async () => {
  const result = await as.md.get('/api/reports/order_profitability?from=2020-01-01&to=2099-12-31');
  ok(result, 'order profitability');
  assert.ok(result.data.rows.length);
  for (const row of result.data.rows) {
    assert.equal(row.href, '#/r/sales_orders/' + id('sales_orders', 'number = ?', row.number));
  }
});

test('every report and list exports in CSV, XLSX and PDF', async () => {
  const catalog = (await as.md.get('/api/me')).data;
  assert.equal(catalog.reports.length, 28);
  for (const r of catalog.reports) {
    ok(await as.md.get(`/api/reports/${r.key}`), r.key);
    for (const format of ['csv', 'xlsx', 'pdf']) {
      const out = await as.md.get(`/api/reports/${r.key}?format=${format}`);
      assert.equal(out.status, 200, `${r.key} ${format}`);
      if (format === 'pdf') assert.ok(out.buffer.toString('latin1').startsWith('%PDF') && out.buffer.toString('latin1').endsWith('%%EOF'));
      if (format === 'xlsx') assert.ok(unzip(out.buffer)['xl/worksheets/sheet1.xml'].includes('<sheetData>'));
    }
  }
  for (const r of catalog.resources) {
    ok(await as.md.get(`/api/r/${r.key}`), r.key);
    assert.equal((await as.md.get(`/api/export/${r.key}?format=xlsx`)).status, 200, r.key);
    const rows = (await as.md.get(`/api/r/${r.key}?size=1`)).data.rows;
    if (rows.length) ok(await as.md.get(`/api/r/${r.key}/${rows[0].id}`), `detail ${r.key}`);
    if (rows.length && r.pdf) assert.equal((await as.md.get(`/api/print/${r.key}/${rows[0].id}`)).status, 200, `print ${r.key}`);
  }
});

test('spreadsheet formulas in data are neutralised', async () => {
  await as.sales.post('/api/r/customers', { name: '=HYPERLINK("x")' });
  const csv = (await as.sales.get('/api/export/customers?format=csv')).buffer.toString();
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`));
});

test('dashboards differ by role', async () => {
  const labels = async who => (await as[who].get('/api/dashboard')).data.kpis.map(k => k.label);
  assert.ok((await labels('md')).includes('Profit this month'));
  const plant = await labels('plant');
  assert.ok(plant.includes('Work orders open') && !plant.includes('Profit this month'));
  const worker = await labels('worker');
  assert.ok(!worker.some(l => /Revenue|Profit|receivables/.test(l)));
});

test('every seeded role keeps a reachable path for each visible resource', async () => {
  const navSource = fs.readFileSync(path.join(__dirname, '..', 'web/js/nav.js'), 'utf8');
  const paletteSource = fs.readFileSync(path.join(__dirname, '..', 'web/js/ui.js'), 'utf8');
  for (const role of ['md', 'finance', 'plant', 'lubumbashi', 'supervisor', 'quality', 'buyer', 'hr', 'technician', 'worker']) {
    const me = (await as[role].get('/api/me')).data;
    for (const resource of me.resources.filter(r => r.can.view || r.can.create)) {
      const paletteFallback = /state\.me\?\.resources[\s\S]*path: `#\/r\/\$\{r\.key\}`/s.test(paletteSource);
      const reachable = new RegExp(`records\\('${resource.key}'`).test(navSource) || paletteFallback;
      assert.ok(reachable, `${role} resource ${resource.key} is not represented in navigation or the command palette`);
    }
    if (me.can.quality) assert.match(navSource, /screen\('\/charts'/, `${role} lost Control charts`);
    if (me.can.plant) assert.match(navSource, /screen\('\/plant'/, `${role} lost Live plant`);
    if (me.can.equipment) assert.match(navSource, /screen\('\/equipment'/, `${role} lost Equipment health`);
    if (me.can.users) assert.match(navSource, /screen\('\/users'/, `${role} lost Users`);
    if (me.can.roles) assert.match(navSource, /screen\('\/roles'/, `${role} lost Roles`);
    if (me.can.rules) assert.match(navSource, /screen\('\/rules'/, `${role} lost Approval rules`);
    if (me.can.integrations) assert.match(navSource, /screen\('\/integrations'/, `${role} lost Integrations`);
    if (me.reports.length) assert.match(navSource, /screen\('\/reports'/, `${role} lost Reports`);
    if (role === 'md') assert.match(navSource, /area\('Reports & Admin'.*reportsAdmin/s, 'md lost the Reports & Admin area');
  }
});

test('integrations: signed inbound, idempotency, outbound delivery, retry and SSRF block', async () => {
  const hub = require('../server/integrations');
  const received = [];
  let fail = true;
  const remote = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      if (req.method === 'GET') return res.end(JSON.stringify([{ id: 'C1', company: 'Pulled Co' }]));
      received.push({ headers: req.headers, body });
      res.statusCode = fail ? 500 : 200;
      res.end();
    });
  });
  await new Promise(r => remote.listen(0, '127.0.0.1', r));
  const secret = 'a-long-signing-secret-123';
  const created = await as.md.post('/api/integrations', {
    name: 'CRM', category: 'crm', base_url: `http://127.0.0.1:${remote.address().port}/hook`, auth_type: 'bearer', secret: 'token-abc', signing_secret: secret,
    events: ['customers.created'], pull_path: '/customers', active: true,
    mapping: { 'customer.upsert': { external_id: 'id', name: 'company' }, customer: { external_id: 'id', name: 'company' }, 'customers.created': { customerName: 'name' } }
  });
  ok(created, 'connector');
  const stored = app.db.get('SELECT * FROM integrations WHERE id = ?', created.data.id);
  assert.ok(!stored.secret_enc.includes('token-abc'), 'credential encrypted at rest');
  const view = (await as.md.get('/api/integrations')).data.items[0];
  assert.ok(!('secret_enc' in view) && view.has_secret);

  // inbound
  const raw = JSON.stringify({ event: 'customer.upsert', data: { id: 'X9', company: 'Inbound Ltd' } });
  const post = (key, signature) => {
    const ts = String(Math.floor(Date.now() / 1000));
    return fetch(`${app.base}/api/hooks/${created.data.id}`, { method: 'POST', body: raw, headers: { 'x-erp-timestamp': ts, 'x-erp-signature': signature || hub.sign(secret, ts, raw), 'idempotency-key': key } });
  };
  assert.equal((await post('k1', 'sha256=bad')).status, 401);
  assert.equal((await post('k1')).status, 200);
  assert.equal((await (await post('k1')).json()).data.duplicate, true);
  assert.equal(val("SELECT COUNT(*) FROM customers WHERE name = 'Inbound Ltd'"), 1);

  // outbound is blocked for private addresses unless explicitly allowed
  ok(await as.sales.post('/api/r/customers', { name: 'Outbound Co' }), 'customer');
  await hub.work();
  assert.equal(received.length, 0);
  assert.match(val('SELECT last_error FROM jobs ORDER BY id DESC LIMIT 1'), /Private network/);

  process.env.ERP_ALLOW_PRIVATE_INTEGRATIONS = '1';
  app.db.run("UPDATE jobs SET run_at = 0 WHERE status = 'queued'");
  await hub.work();
  assert.equal(val('SELECT status FROM jobs ORDER BY id DESC LIMIT 1'), 'queued', 'retried after HTTP 500');
  fail = false;
  app.db.run("UPDATE jobs SET run_at = 0 WHERE status = 'queued'");
  await hub.work();
  assert.equal(val('SELECT status FROM jobs ORDER BY id DESC LIMIT 1'), 'done');
  const last = received.at(-1);
  assert.equal(JSON.parse(last.body).data.customerName, 'Outbound Co', 'field mapping applied');
  assert.equal(last.headers.authorization, 'Bearer token-abc');
  assert.equal(last.headers['idempotency-key'], received[0].headers['idempotency-key'], 'same key on retry');
  assert.equal(last.headers['x-erp-signature'], hub.sign(secret, last.headers['x-erp-timestamp'], last.body));

  app.db.run("UPDATE integrations SET pull_path = 'http://elsewhere.invalid/steal' WHERE id = ?", created.data.id);
  ok(await as.md.post(`/api/integrations/${created.data.id}/sync`), 'sync elsewhere');
  await new Promise(r => setTimeout(r, 300));
  await hub.work();
  assert.match(val("SELECT message FROM integration_logs WHERE direction = 'pull' ORDER BY id DESC LIMIT 1"), /stay on the endpoint host/);
  app.db.run("UPDATE integrations SET pull_path = '/customers' WHERE id = ?", created.data.id);
  app.db.run("DELETE FROM jobs WHERE status = 'queued'");

  ok(await as.md.post(`/api/integrations/${created.data.id}/sync`), 'sync');
  await new Promise(r => setTimeout(r, 300));
  await hub.work();
  assert.equal(val("SELECT COUNT(*) FROM customers WHERE name = 'Pulled Co'"), 1);
  delete process.env.ERP_ALLOW_PRIVATE_INTEGRATIONS;
  remote.close();
  remote.closeAllConnections();
});

test('head office allocates a purchase order to a plant and that plant sees it', async () => {
  const nsk = id('sites', "code = 'LUB'");
  const po = id('purchase_orders', "status = 'draft' AND site_id <> ?", nsk);
  const before = (await as.lubumbashi.get('/api/pulse')).data.rev;
  const version = val('SELECT version FROM purchase_orders WHERE id = ?', po);
  assert.equal((await as.plant.act('purchase_orders', po, 'allocate', { site_id: nsk })).status, 403, 'plant managers cannot allocate');
  assert.equal((await as.lubumbashi.get(`/api/r/purchase_orders/${po}`)).status, 404);
  const res = await as.md.post(`/api/r/purchase_orders/${po}/actions/allocate`, { version, input: { site_id: nsk } });
  assert.equal(res.status, 200);
  assert.equal((await as.lubumbashi.get(`/api/r/purchase_orders/${po}`)).status, 200);
  assert.ok((await as.lubumbashi.get('/api/pulse')).data.rev > before);
  assert.ok((await as.lubumbashi.get('/api/plant')).data.incoming.some(o => o.id === po));
});

test('a line can be stopped and started from the plant screen', async () => {
  const line = id('production_lines', "code = 'L1'");
  const state = async () => (await as.md.get('/api/plant')).data.lines.find(l => l.id === line);
  assert.equal((await state()).status, 'running');
  assert.equal((await as.worker.post(`/api/lines/${line}/stop`, { reason: 'x' })).status, 403);
  assert.equal((await as.lubumbashi.post(`/api/lines/${line}/stop`, { reason: 'x' })).status, 403, 'other plant');
  assert.equal((await as.md.post(`/api/lines/${line}/stop`, { reason: '' })).status, 400);
  assert.equal((await as.md.post(`/api/lines/${line}/stop`, { reason: 'Changeover' })).status, 200);
  assert.equal((await state()).status, 'down');
  assert.equal((await as.md.post(`/api/lines/${line}/start`, {})).status, 200);
  assert.equal((await state()).status, 'running');
  const broken = id('production_lines', "code = 'L4'");
  assert.equal((await as.md.post(`/api/lines/${broken}/start`, {})).status, 400, 'needs what was fixed');
  assert.equal((await as.md.post(`/api/lines/${broken}/start`, { resolution: 'Cleared the jam' })).status, 200);
});

test('only the MD raises a purchase order; the plant accepts and receives it', async () => {
  const pune = id('sites', "code = 'KIN'");
  const nsk = id('sites', "code = 'LUB'");
  const body = { supplier_id: id('suppliers', "name = 'Sucrerie Mbali SARL'"), site_id: pune, lines: [{ item_id: id('items', "code = 'SUG'"), qty: 2000 }] };
  for (const who of ['plant', 'buyer', 'finance']) assert.equal((await as[who].post('/api/r/purchase_orders', body)).status, 403, who);
  const create = await as.md.post('/api/r/purchase_orders', body);
  ok(create, 'create');
  const po = create.data.id;
  const read = () => app.db.get('SELECT * FROM purchase_orders WHERE id = ?', po);
  ok(await as.md.act('purchase_orders', po, 'submit'), 'approve and raise');
  const approval = id('approvals', "entity = 'purchase_orders' AND entity_id = ? AND status = 'pending'", po);
  ok(await as.finance.post('/api/approvals/' + approval, { decision: 'approved' }), 'Finance approves');
  assert.equal(read().status, 'approved');

  assert.equal((await as.buyer.act('purchase_orders', po, 'allocate', { site_id: nsk })).status, 403, 'only the MD allocates');
  ok(await as.md.act('purchase_orders', po, 'allocate', { site_id: nsk }), 'allocate');
  assert.equal((await as.md.act('purchase_orders', po, 'accept')).status, 403, 'head office cannot answer for the plant');
  assert.equal((await as.plant.act('purchase_orders', po, 'accept')).status, 404, 'no longer at Kinshasa');
  assert.equal((await as.lubumbashi.act('purchase_orders', po, 'receive')).status, 409, 'accept first');
  assert.equal((await as.lubumbashi.act('purchase_orders', po, 'decline', {})).status, 400, 'needs a reason');
  ok(await as.lubumbashi.act('purchase_orders', po, 'decline', { reason: 'Silo full' }), 'reject');
  assert.equal(read().allocation, 'rejected');
  ok(await as.md.act('purchase_orders', po, 'allocate', { site_id: pune }), 'reallocate');
  ok(await as.plant.act('purchase_orders', po, 'accept'), 'accept');
  ok(await as.plant.act('purchase_orders', po, 'receive', { lot_code: 'SUG-ALLOC' }), 'receive');
  assertIntegrity();
});

test('a plant expense goes straight to Finance', async () => {
  const pune = id('sites', "code = 'KIN'");
  const wo = await as.plant.post('/api/r/work_orders', { product_id: id('items', "code = 'CL300P'"), line_id: id('production_lines', "code = 'L1'"), qty_planned: 50 });
  ok(wo, 'plan');
  assert.equal((await as.supervisor.act('work_orders', wo.data.id, 'release')).status, 403, 'the plant manager releases');
  ok(await as.plant.act('work_orders', wo.data.id, 'release'), 'release');
  ok(await as.supervisor.act('work_orders', wo.data.id, 'start'), 'accept and start');

  const body = { account_id: id('accounts', "code = '5200'"), amount: 90000, description: 'Spares', site_id: pune };
  for (const who of ['supervisor', 'buyer', 'finance']) assert.equal((await as[who].post('/api/r/expenses', body)).status, 403, who);
  const expense = await as.plant.post('/api/r/expenses', body);
  ok(expense, 'raise');
  ok(await as.plant.act('expenses', expense.data.id, 'submit'), 'submit');
  const status = () => val('SELECT status FROM expenses WHERE id = ?', expense.data.id);
  const pending = () => id('approvals', "entity = 'expenses' AND entity_id = ? AND status = 'pending'", expense.data.id);
  const decide = (who, approval) => as[who].post(`/api/approvals/${approval}`, { decision: 'approved' });

  // Replaced rule: the Managing Director used to go first; the client wants Finance alone to review expenses.
  const waiting = pending();
  assert.equal(val('SELECT role FROM approvals WHERE id = ?', waiting), 'finance_head');
  assert.equal((await decide('plant', waiting)).status, 403, 'own request');
  assert.equal(status(), 'pending_finance');
  assert.equal((await as.finance.act('expenses', expense.data.id, 'pay')).status, 409, 'not payable yet');
  ok(await decide('finance', waiting), 'Finance approves');
  assert.equal(status(), 'approved');
  ok(await as.finance.act('expenses', expense.data.id, 'pay'), 'pay');
  assertIntegrity();
});

test('finance forecasts and spend reports: shape and access', async () => {
  const shapes = {
    cash_forecast: ['week', 'inflow', 'outflow', 'net', 'closing_balance', 'basis'],
    spend_forecast: ['month', 'category', 'forecast', 'basis'],
    // Shows the budgets Finance entered, so one is entered first.
    budget_vs_actual: ['category', 'budget', 'actual', 'variance', 'variance_pct'],
    supplier_spend: ['supplier', 'spend_12m', 'open_po_value', 'on_time_pct']
  };
  ok(await as.md.post('/api/r/budgets', { period: new Date().toISOString().slice(0, 7), account_id: id('accounts', "code = '5200'"), amount: 500000 }), 'budget');
  for (const [key, cols] of Object.entries(shapes)) {
    for (const who of ['md', 'finance']) {
      const r = await as[who].get(`/api/reports/${key}`);
      assert.equal(r.status, 200, `${who} ${key}`);
      assert.ok(r.data.rows.length, `${key} has rows`);
      for (const c of cols) assert.ok(c in r.data.rows[0], `${key}.${c}`);
    }
    assert.equal((await as.worker.get(`/api/reports/${key}`)).status, 403, `worker ${key}`);
  }
  const cash = (await as.finance.get('/api/reports/cash_forecast')).data.rows;
  assert.equal(cash.length, 13);
  assert.ok(cash.every(r => r.basis === 'estimate' && Math.abs(r.net - (r.inflow - r.outflow)) < 0.02));
  const spend = (await as.finance.get('/api/reports/spend_forecast')).data.rows;
  assert.equal(new Set(spend.map(r => r.month)).size, 3, 'three forecast months');
  const suppliers = (await as.buyer.get('/api/reports/supplier_spend')).data.rows;
  assert.ok(suppliers.some(r => r.supplier === 'Cartonnerie Lukaya SARL' && r.spend_12m > 0 && r.on_time_pct != null));
});

test('sample data looks real: paid invoices, bank references, varied limits, HSN, supplier cities, spread due dates', () => {
  assert.ok(val("SELECT COUNT(*) FROM invoices WHERE paid = total AND julianday(date('now')) - julianday(due_date) BETWEEN 10 AND 60") >= 2, 'settled receivables');
  assert.equal(val("SELECT COUNT(*) FROM payments WHERE reference LIKE '%sample%'"), 0, 'no placeholder references');
  assert.ok(val("SELECT COUNT(*) FROM payments WHERE reference GLOB 'VIR *'") >= 50, 'seeded payments carry bank transfer references');
  assert.ok(val('SELECT COUNT(DISTINCT credit_limit) FROM customers') >= 5, 'credit limits vary');
  for (const [code, hsn] of [['SUG', '1701'], ['PF3', '3923'], ['CAP', '8309'], ['CO2', '2811'], ['LBC', '4821'], ['SHP', '4819']]) assert.equal(val('SELECT hsn FROM items WHERE code = ?', code), hsn, code);
  assert.equal(val("SELECT COUNT(*) FROM suppliers WHERE city IS NULL OR gstin IS NULL OR city LIKE '%,%'"), 0, 'every supplier has a geo city and tax identifier');
  assert.ok(val('SELECT COUNT(DISTINCT julianday(due_date) - julianday(date)) FROM sales_orders') >= 5, 'due dates spread');
});
