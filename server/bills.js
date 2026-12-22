'use strict';
const db = require('./db');
const domain = require('./domain');
const { bad } = require('./core');

const marker = 'Bill matching: ';

// CRUD calls this inside the bill's audited create/edit transaction. The bill header
// supplies a total; PO lines supply the price, received quantity and booked tax.
function compute(data, lines, before) {
  const bill = { ...before, ...data };
  const po = db.get('SELECT * FROM purchase_orders WHERE id=?', bill.purchase_order_id);
  if (!po) throw bad('Purchase order not found');
  const prior = db.val(`SELECT COALESCE(SUM(amount),0) FROM supplier_bills
    WHERE purchase_order_id=? AND status='matched' AND id<>?`, po.id, before?.id || 0);
  const reasons = [];
  let expected = 0, count = 0;
  for (const l of db.all('SELECT * FROM po_lines WHERE parent_id=? ORDER BY id', po.id)) {
    if (!l.received_qty) continue;
    count++;
    if (l.received_qty > l.qty + 0.0005 || Math.abs(l.amount - Math.round(l.qty * l.unit_price)) > 1) {
      reasons.push('Check purchase order quantity and price on line ' + l.id + '.');
    }
    expected += Math.round(l.received_qty * l.unit_price) + Math.round((l.tax + l.excise) * l.received_qty / l.qty);
  }
  const due = po.received_value - prior;
  if (!count || due <= 0) reasons.push('No unbilled receipt is available.');
  if (Math.abs(po.received_value - expected) > count) reasons.push('Received value differs from the purchase order lines including tax.');
  if (Math.abs(bill.amount - due) > count) reasons.push('Bill amount differs from the unbilled received value including tax.');
  const note = (bill.note || '').split('\n').filter(line => !line.startsWith(marker)).join('\n');
  data.note = [note, reasons.length ? marker + reasons.join(' ') : ''].filter(Boolean).join('\n') || null;
  Object.assign(data, { site_id: po.site_id, supplier_id: po.supplier_id, status: reasons.length ? 'mismatch' : 'matched' });
}

function paymentWarning(id) {
  return db.val("SELECT 1 FROM supplier_bills WHERE purchase_order_id=? AND status='matched' LIMIT 1", id)
    ? null : 'This purchase order has no matched supplier bill.';
}

function paySupplier(ctx, po, input) {
  const warning = paymentWarning(po.id);
  const payment_id = domain.pay(ctx, { ...input, direction: 'out', doc: po });
  return warning ? { id: po.id, payment_id, warning } : { id: po.id, payment_id };
}

module.exports = { compute, paymentWarning, paySupplier };
