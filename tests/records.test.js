'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');

let app;
test.before(async () => { app = await start(); });
test.after(() => app?.stop());

test('DRC records balance and use independent approval and payment references', () => {
  const { db } = app;
  assert.equal(db.val("SELECT value FROM settings WHERE key='base_currency'"), 'CDF');
  assert.deepEqual(db.all('SELECT code FROM sites ORDER BY code').map(r => r.code), ['KIN', 'LUB']);
  assert.equal(db.val('SELECT COUNT(*) FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING SUM(debit) <> SUM(credit))'), 0);
  assert.equal(db.val('SELECT COUNT(*) FROM lots l WHERE ABS(l.qty - (SELECT COALESCE(SUM(qty),0) FROM stock_moves WHERE lot_id=l.id)) > 0.0005'), 0);
  assert.equal(db.val("SELECT COUNT(*) FROM payments p WHERE (SELECT COUNT(*) FROM journals j WHERE j.ref_type='payments' AND j.ref_id=p.id) <> 1"), 0);
  assert.equal(db.val("SELECT COUNT(*) FROM approvals WHERE status='approved' AND (requested_by=decided_by OR submitted_by=decided_by)"), 0);
  assert.equal(db.val("SELECT COUNT(*) FROM approvals a JOIN users u ON u.id=a.requested_by JOIN users d ON d.id=a.decided_by WHERE a.entity='purchase_orders' AND a.status='approved' AND u.email='md@brimworks.internal' AND d.email<>'finance@brimworks.internal'"), 0);
  assert.ok(db.val("SELECT COUNT(*) FROM approvals WHERE entity='purchase_orders' AND role='finance_head' AND status='approved'") > 0);
});

test('Mango Juice has dedicated stock and FreshDrop has no orders', () => {
  const { db } = app;
  for (const [code, qty] of Object.entries({ RFN500: 10000, FNC: 600, FNS: 500, FNB: 32000, FNK: 45000, FNL: 38000 })) {
    assert.equal(db.val("SELECT SUM(l.qty) FROM lots l JOIN sites s ON s.id=l.site_id JOIN items i ON i.id=l.item_id WHERE s.code='KIN' AND i.code=? AND l.status='available'", code), qty, code);
  }
  const recipe = db.all("SELECT i.code, b.qty_per_unit qty FROM bom_lines b JOIN items i ON i.id=b.component_id WHERE b.product_id=(SELECT id FROM items WHERE code='RFN500') ORDER BY i.code");
  assert.deepEqual(Object.fromEntries(recipe.map(r => [r.code, r.qty])), { FNC: 0.02, FNS: 0.01, FNB: 1, FNK: 1, FNL: 1 });
  assert.equal(db.val("SELECT COUNT(*) FROM bom_lines b JOIN items i ON i.id=b.component_id WHERE i.code IN('FNC','FNS','FNB','FNK','FNL') AND b.product_id<>(SELECT id FROM items WHERE code='RFN500')"), 0);
  assert.ok(db.val("SELECT credit_limit FROM customers WHERE name='FreshDrop Distributor'") > 0);
  assert.equal(db.val("SELECT COUNT(*) FROM sales_orders WHERE customer_id=(SELECT id FROM customers WHERE name='FreshDrop Distributor')"), 0);
});

test('Open orders cover procurement, production, quality, shipment and payment', async () => {
  const { db } = app;
  const exists = (label, sql) => assert.ok(db.val(sql) > 0, label);
  assert.ok(db.val("SELECT COUNT(*) FROM sales_orders WHERE status IN('draft','confirmed','allocated','part_dispatched')") >= 12);
  for (const code of ['KIN', 'LUB']) {
    assert.ok(db.val("SELECT COUNT(*) FROM sales_orders o JOIN sites s ON s.id=o.site_id WHERE s.code=? AND o.status IN('draft','confirmed','allocated','part_dispatched')", code) > 0);
  }
  exists('draft', "SELECT COUNT(*) FROM sales_orders WHERE status='draft'");
  const shortage = db.val("SELECT o.id FROM sales_orders o JOIN so_lines l ON l.parent_id=o.id JOIN items i ON i.id=l.item_id JOIN sites s ON s.id=o.site_id WHERE o.status='confirmed' AND i.code='RFN500' AND s.code='LUB'");
  const md = await app.signIn('md');
  const requirements = await md.get('/api/orders/' + shortage + '/requirements');
  assert.equal(requirements.status, 200);
  assert.ok(requirements.data.materials.some(m => m.short > 0));
  for (const status of ['pending_approval', 'approved']) {
    exists('linked purchase ' + status, "SELECT COUNT(*) FROM order_links l JOIN purchase_orders p ON p.id=l.entity_id WHERE l.entity='purchase_orders' AND p.status='" + status + "' AND p.received_value=0");
  }
  exists('in production', "SELECT COUNT(*) FROM order_links l JOIN work_orders w ON w.id=l.entity_id WHERE l.entity='work_orders' AND w.status='in_progress'");
  for (const [label, condition] of [['awaiting lab', 'i.id IS NULL'], ['failed lab', "i.result='fail'"]]) {
    exists(label, "SELECT COUNT(*) FROM order_links l JOIN work_orders w ON w.id=l.entity_id JOIN lots b ON b.id=w.lot_id LEFT JOIN inspections i ON i.lot_id=b.id WHERE l.entity='work_orders' AND b.status='quarantine' AND " + condition);
  }
  exists('ready to ship', "SELECT COUNT(*) FROM sales_orders WHERE status='allocated'");
  exists('part shipped and unbilled', "SELECT COUNT(*) FROM dispatches d JOIN sales_orders o ON o.id=d.sales_order_id WHERE o.status='part_dispatched' AND d.invoice_id IS NULL");
  exists('freight waiting approval', "SELECT COUNT(*) FROM dispatches d JOIN approvals a ON a.entity_id=d.freight_expense_id WHERE a.entity='expenses' AND a.status='pending'");
  exists('invoiced', 'SELECT COUNT(*) FROM invoices WHERE paid=0');
  exists('part paid', 'SELECT COUNT(*) FROM invoices WHERE paid>0 AND paid<total');
  exists('overdue', "SELECT COUNT(*) FROM invoices WHERE due_date<date('now') AND paid<total");
  exists('closed', "SELECT COUNT(*) FROM dispatches d JOIN invoices i ON i.id=d.invoice_id WHERE d.status='delivered' AND i.status='paid'");
});

test('Each finished product has 18 paid sales months with a dry-season peak', () => {
  const { db } = app;
  const products = db.all("SELECT id, code FROM items WHERE kind='finished'");
  for (const { id, code } of products) {
    const months = db.all(`SELECT substr(d.date,1,7) month, SUM(l.qty) qty FROM dispatch_lines l
      JOIN so_lines s ON s.id=l.so_line_id JOIN dispatches d ON d.id=l.dispatch_id JOIN invoices i ON i.id=d.invoice_id
      WHERE s.item_id=? AND i.status='paid' AND d.status='delivered' AND d.date<date('now','start of month') GROUP BY month`, id);
    assert.ok(months.length >= 18, code);
    const peak = months.reduce((largest, row) => row.qty > largest.qty ? row : largest);
    assert.match(peak.month, /-(07|08|09)$/, code);
  }
});

test('history is sized like the live orders, so the forecast is usable and the buying plan has rows', () => {
  const forecast = require('../server/forecast');
  const { today } = require('../server/core');
  const r = forecast.demand({ user: { id: 1, site_id: 1, overrides: [], grants: [{ permission: '*.*.*', scope: 'org' }] } }, {});
  const d = new Date(today() + 'T00:00:00Z');
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 7);
  const rows = r.forecast.filter(f => f.month === next);
  assert.ok(rows.length >= 7);
  for (const f of rows) {
    assert.ok(f.low > 0, f.product + ' low');
    assert.ok(f.high < 2 * f.qty, f.product + ' high');
  }
  assert.ok(r.error.mape < 25, 'mape ' + r.error.mape);
  assert.ok(r.plan.length > 0);
  const buy = r.buy.filter(b => b.supplier && b.order_by);
  assert.ok(buy.length >= 3, 'buy rows ' + buy.length);
});
