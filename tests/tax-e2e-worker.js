'use strict';

const assert = require('node:assert/strict');
const { start, PASSWORD } = require('./helpers');

// Exercise the print reader against the additive schema before Core's migration lands.
function checkCongoPrint(db, user, site, customer, item, invoice) {
  const fx = require('../server/fx');
  const core = require('../server/core');
  const reports = require('../server/reports');
  const { pdf, csv } = require('../server/exports');
  db.run('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT)');
  assert.equal(fx.base(), 'INR');
  const ctx = { user };
  const settings = { base_currency: 'CDF', usd_rate: 2500 };
  assert.throws(() => fx.saveSettings({ user: { grants: [], overrides: [] } }, settings), /permission/);
  assert.throws(() => fx.saveSettings(ctx, settings), { status: 409 });
  assert.equal(fx.base(), 'INR');
  db.run("INSERT OR REPLACE INTO settings(key,value) VALUES('base_currency','CDF')");
  fx.saveSettings(ctx, { usd_rate: 2500 });
  fx.saveSettings(ctx, settings);
  assert.deepEqual(fx.settingsView(ctx), settings);
  assert.equal(db.val("SELECT COUNT(*) FROM audit_log WHERE entity = 'settings' AND action = 'update'"), 1);
  assert.throws(() => fx.saveSettings(ctx, { usd_rate: -1 }), /positive/);
  assert.equal(fx.rate('USD'), 2500);
  assert.equal(fx.rate('CDF'), 1);
  const { threshold } = require('../server/visio');
  assert.equal(threshold('above USD 2'), 5000);
  assert.equal(threshold('above 1.25 M FC'), 1250000);
  assert.throws(() => fx.rate('XXX'), /No exchange rate is set for XXX/);

  for (const [table, fields] of Object.entries({
    invoices: { fiscal_device: 'TEXT', fiscal_code: 'TEXT', usd_rate: 'REAL', excise: 'INTEGER' },
    items: { excise_rate: 'REAL' }, so_lines: { excise_rate: 'REAL', excise: 'INTEGER' },
    sites: { address: 'TEXT', rccm: 'TEXT' }, customers: { address: 'TEXT' }
  })) {
    for (const [name, type] of Object.entries(fields)) {
      if (!db.val(`SELECT 1 FROM pragma_table_info(?) WHERE name = ?`, table, name)) db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }
  db.run('CREATE TABLE IF NOT EXISTS invoice_lines(id INTEGER PRIMARY KEY, invoice_id, so_line_id, item_id, qty, unit_price, amount, excise_rate, excise, gst_rate, tax)');
  const soLine = db.val('SELECT id FROM so_lines WHERE parent_id = ?', invoice.sales_order_id);
  db.run('DELETE FROM invoice_lines WHERE invoice_id = ?', invoice.id);
  db.insert('invoice_lines', { invoice_id: invoice.id, so_line_id: soLine, item_id: item.id, qty: 2, unit_price: 1250000, amount: 2500000, excise_rate: 10, excise: 250000, gst_rate: 16, tax: 440000 });
  db.update('sites', site.id, { country: 'CD', currency: 'CDF', address: 'Plant address', rccm: 'RCCM-1', tax_id: 'Seller-1' });
  db.update('customers', customer.id, { address: 'Buyer address', gstin: 'Buyer-1' });
  const integrations = require('../server/integrations');
  const secret = 'order-signing-key';
  const partner = db.insert('integrations', { name: 'Order intake', category: 'sales', active: 1, signing_secret_enc: integrations.seal(secret) });
  db.update('customers', customer.id, { external_ref: partner + ':buyer', country: 'CD' });
  db.update('items', item.id, { excise_rate: 10, price: 10000 });
  const raw = JSON.stringify({ event: 'sales_order.create', data: { customer_external_id: 'buyer', site_code: site.code, lines: [{ item_code: item.code, qty: 2 }] } });
  const ts = String(Math.floor(Date.now() / 1000));
  const inbound = integrations.receive(partner, { 'x-erp-timestamp': ts, 'x-erp-signature': integrations.sign(secret, ts, raw), 'idempotency-key': 'order-1' }, raw);
  assert.equal(db.val('SELECT total FROM sales_orders WHERE id = ?', inbound.id), 25520);
  const line = db.get('SELECT * FROM so_lines WHERE parent_id = ?', inbound.id);
  assert.deepEqual([line.excise_rate, line.excise, line.gst_rate, line.tax], [10, 2000, 16, 3520]);
  const number = core.nextInvoiceNumber({ country: 'CD', code: 'KIN' }, '2026-01-01');
  assert.match(number, /^INV\/KIN\/2026\//);
  db.update('invoices', invoice.id, { number, currency: 'CDF', fx_rate: 1, usd_rate: 2000, subtotal: 2500000, excise: 250000, total: 3190000, paid: 0 });
  db.run('CREATE TABLE IF NOT EXISTS dispatches(id INTEGER PRIMARY KEY, number, site_id, date, sales_order_id, status, invoice_id, created_by)');
  db.run('CREATE TABLE IF NOT EXISTS dispatch_lines(id INTEGER PRIMARY KEY, dispatch_id, lot_id, so_line_id, qty, unit_cost, cost)');
  const dispatch = db.insert('dispatches', { number: 'DN-PRINT', site_id: site.id, date: invoice.date,
    sales_order_id: invoice.sales_order_id, status: 'dispatched', created_by: user.id });
  const lot = db.get('SELECT id, code FROM lots WHERE site_id = ? AND item_id = ? LIMIT 1', site.id, item.id);
  db.insert('dispatch_lines', { dispatch_id: dispatch, lot_id: lot.id, so_line_id: soLine, qty: 2, unit_cost: 100, cost: 200 });
  const resources = require('../server/resources');
  resources.dispatches ??= { key: 'dispatches', table: 'dispatches', pdf: true, perm: 'sales.sales_orders', shape: { site: 't.site_id' } };
  const note = reports.documentTable(ctx, 'dispatches', dispatch);
  assert.ok(note.meta.some(([k, v]) => k === 'Billing' && v === 'Unbilled'));
  assert.deepEqual(Object.keys(note.rows[0]), ['item', 'batch', 'qty', 'uom']);
  db.update('dispatches', dispatch, { invoice_id: invoice.id });
  const print = reports.documentTable(ctx, 'invoices', invoice.id);
  assert.ok(print.notes.some(n => n.includes('DN-PRINT') && n.includes(lot.code)));
  assert.deepEqual(print.rows[0], { item: item.name, qty: 2, price: 12500, net: 25000, excise: 2500, vat_rate: 16, vat: 4400 });
  const page = pdf(print).toString('latin1');
  for (const value of [site.name, customer.name, 'Plant address', 'Buyer address', 'Seller-1', 'Buyer-1', 'RCCM-1',
    number, invoice.date, 'Fiscal certification: pending', 'CDF 31,900.00', 'USD 15.95', '2000']) assert.ok(page.includes(value), value);
  assert.doesNotMatch(page, /QR|Fiscal code/i);
  db.update('invoices', invoice.id, { fiscal_code: 'CERT-1' });
  assert.deepEqual(reports.documentTable(ctx, 'invoices', invoice.id).notes.slice(-1), ['Fiscal certification: pending']);
  const query = { from: '2020-01-01', to: '2099-12-31' };
  const rev = reports.runReport(user, 'revenue_by_product', query);
  assert.equal(rev.currency, 'CDF');
  const expected = db.val('SELECT SUM(l.amount * v.fx_rate) FROM invoice_lines l JOIN invoices v ON v.id = l.invoice_id WHERE l.item_id = ?', item.id);
  assert.equal(rev.rows.find(r => r.product === item.name).revenue, Math.round(expected) / 100);
  assert.match(csv(rev).toString(), /CDF /);
  db.update('invoices', invoice.id, { total: 3190100 });
  const due = reports.runReport(user, 'receivables', query);
  assert.equal(due.rows.find(r => r.number === number).balance, 31901);
}

(async () => {
  const app = await start();
  try {
    const md = await app.signIn('md', PASSWORD);
    const finance = await app.signIn('finance', PASSWORD);
    // Exercise AED postings in a legacy INR book before the CDF print checks.
    app.db.run("UPDATE settings SET value = 'INR' WHERE key = 'base_currency'");
    const siteId = app.db.insert('sites', { code: 'DXB', name: 'Dubai', city: 'Dubai', state: 'Dubai', country: 'AE', currency: 'AED', tax_id: 'TRN-1' });
    const site = app.db.get('SELECT * FROM sites WHERE id = ?', siteId);
    const item = app.db.get("SELECT * FROM items WHERE code = 'RFN500'");
    const rbac = require('../server/rbac');
    const mdRow = app.db.get("SELECT * FROM users WHERE email = 'md@visio.internal'");
    const user = rbac.load(mdRow);
    const domain = require('../server/domain');
    const crud = require('../server/crud');
    const formUser = rbac.load({ ...mdRow, site_id: site.id });
    const formCustomer = crud.create({ user: formUser }, 'customers', { name: 'Dubai Form Default Customer' });
    const customer = app.db.get('SELECT * FROM customers WHERE id = ?', formCustomer.id);
    assert.equal(customer.country, 'AE');
    app.db.tx(() => domain.createLot({ user }, { code: 'DXB-TAX-1', itemId: item.id, siteId: site.id, qty: 10, status: 'available', unitCost: 100, reason: 'tax test' }));
    const order = await md.post('/api/r/sales_orders', { customer_id: customer.id, site_id: site.id, lines: [{ item_id: item.id, qty: 1 }] });
    assert.ok(order.status < 300, order.error?.message);
    for (const action of ['confirm', 'allocate', 'dispatch']) {
      if (action === 'allocate') require('./helpers').clearOrder(order.data.id);
      if (action === 'dispatch') {
        app.db.update('sites', site.id, { lat: 25.2, lon: 55.27 });
        app.db.insert('locations', { customer_id: customer.id, name: 'Jebel Ali store', lat: 24.99, lon: 55.06 });
        app.db.insert('vehicles', { plate: 'DXB 1', name: 'Van', type: 'van', capacity_kg: 1000, fuel_l_per_100km: 10, condition_pct: 90, home_site_id: site.id });
        await require('./helpers').approveFreight(md, finance, order.data.id);
      }
      const response = await md.act('sales_orders', order.data.id, action);
      assert.ok(response.status < 300, `${action}: ${response.error?.message}`);
    }
    const invoice = app.db.get('SELECT * FROM invoices WHERE sales_order_id = ?', order.data.id);
    assert.equal(invoice.currency, 'AED');
    assert.equal(invoice.fx_rate, 22.7);
    assert.match(invoice.number, /^INV\/DXB\/\d{4}\/\d{5}$/);
    assert.equal(JSON.parse(invoice.tax_breakdown)[0].label, 'VAT 5%');
    const invoiceJournal = app.db.all('SELECT a.code, l.debit, l.credit FROM journal_lines l JOIN journals j ON j.id = l.journal_id JOIN accounts a ON a.id = l.account_id WHERE j.ref_type = \'invoices\' AND j.ref_id = ?', invoice.id);
    assert.equal(invoiceJournal.find(x => x.code === '1100').debit, Math.round(invoice.total * 22.7));
    assert.equal(invoiceJournal.reduce((sum, row) => sum + row.debit - row.credit, 0), 0);
    const receipt = await finance.act('invoices', invoice.id, 'receipt', { amount: invoice.total / 100, method: 'bank' });
    assert.ok(receipt.status < 300, receipt.error?.message);
    const print = require('../server/reports').documentTable({ user }, 'invoices', invoice.id);
    assert.match(print.title, /^Tax Invoice/);
    assert.equal(print.currency, 'AED');
    assert.ok(print.meta.some(([label, value]) => label === 'TRN' && value === site.tax_id));
    const reports = require('../server/reports');
    const trial = reports.runReport(user, 'trial_balance', { from: '2020-01-01', to: '2099-12-31' });
    assert.equal(Math.round(trial.totals.debit * 100), Math.round(trial.totals.credit * 100));
    const dashboard = reports.dashboard(user);
    const revenue = dashboard.kpis.find(k => k.label === 'Revenue this month').value;
    const expectedRevenue = app.db.val("SELECT COALESCE(SUM(subtotal * COALESCE(fx_rate, 1)), 0) / 100 FROM invoices WHERE substr(date, 1, 7) = substr(date('now', 'localtime'), 1, 7)");
    assert.equal(revenue, expectedRevenue);
    checkCongoPrint(app.db, user, site, customer, item, invoice);
    const paymentJournal = app.db.get("SELECT l.debit FROM payments p JOIN journals j ON j.ref_type = 'payments' AND j.ref_id = p.id JOIN journal_lines l ON l.journal_id = j.id WHERE p.invoice_id = ? AND l.debit > 0", invoice.id);
    assert.equal(paymentJournal?.debit, Math.round(invoice.total * 22.7), 'Receipt journal must reference the payment id');
    console.log('AE and CD checks passed');
  } finally {
    app.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
