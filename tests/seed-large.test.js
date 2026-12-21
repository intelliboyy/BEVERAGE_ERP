'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-large-'));
process.env.ERP_DATA_DIR = dir;
const db = require('../server/db');
test.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('the larger set has 120 customers and 120 orders including two open, with balanced books', () => {
  require('../server/records').seed({ password: 'Test-Password-123', large: true });
  assert.equal(db.val('SELECT COUNT(*) FROM customers'), 120);
  assert.equal(db.val('SELECT COUNT(*) FROM sales_orders'), 120);
  const states = db.all('SELECT DISTINCT status FROM sales_orders ORDER BY status').map(r => r.status);
  assert.deepEqual(states, ['allocated', 'confirmed', 'dispatched']);
  assert.equal(db.val("SELECT COUNT(*) FROM sales_orders WHERE status='dispatched' AND settled_at IS NOT NULL"), 118);
  assert.equal(db.val("SELECT COUNT(*) FROM sales_orders WHERE settled_at IS NULL"), 2);
  assert.equal(db.val("SELECT COUNT(*) FROM dispatches WHERE status!='delivered' OR invoice_id IS NULL"), 0);
  assert.equal(db.val("SELECT COUNT(*) FROM invoices WHERE status='paid'"), 118);
  assert.equal(db.val("SELECT COUNT(*) FROM freight_estimates WHERE dispatch_id IS NULL"), 1);
  assert.equal(db.val("SELECT COUNT(*) FROM freight_estimates f JOIN sales_orders s ON s.id=f.sales_order_id WHERE f.status='pending_approval' AND s.status='allocated'"), 1);
  assert.equal(db.val('SELECT COUNT(*) FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING SUM(debit)<>SUM(credit))'), 0);
  assert.equal(db.val('SELECT COUNT(*) FROM lots l WHERE ABS(l.qty-(SELECT COALESCE(SUM(qty),0) FROM stock_moves m WHERE m.lot_id=l.id))>0.01'), 0);
  assert.equal(db.val('SELECT COUNT(*) FROM (SELECT sales_order_id FROM invoices GROUP BY sales_order_id HAVING COUNT(*)>1)'), 0);
});
