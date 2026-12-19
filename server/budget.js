'use strict';
// Order endpoints for the money steps: send the budget to Finance, decide it, and turn approved requests into purchase orders.
const db = require('./db');
const crud = require('./crud');
const domain = require('./domain');
const rbac = require('./rbac');
const stages = require('./stages');
const { bad, forbidden, conflict, nextNumber, today, addDays, audit } = require('./core');

function orderFor(ctx, id) {
  rbac.require(ctx.user, 'sales.sales_orders.view');
  return crud.find(ctx, crud.resource('sales_orders'), id);
}

const requestsOf = (so, status) => db.all(`SELECT * FROM requests r WHERE r.type = 'material' AND r.status = ? AND (r.sales_order_id = ? OR r.id IN
  (SELECT entity_id FROM order_links WHERE entity = 'requests' AND sales_order_id = ?)) ORDER BY r.id`, status, so.id, so.id);

/** All draft requests of the order go to Finance together. Sending twice sends nothing new. */
function submit(ctx, id, body = {}) {
  const so = orderFor(ctx, id);
  rbac.require(ctx.user, 'operations.requests.material');
  if (!domain.covers(ctx.user, 'operations.requests.material', so)) throw forbidden();
  return db.tx(() => {
    stages.assertStage(so.id, 'materials');
    const submitted = [];
    for (const row of requestsOf(so, 'draft')) {
      domain.submitRequest(ctx, row, `Material ${row.number}: ${row.description}`);
      audit(ctx, 'submit', 'requests', row.id, body.note ? { note: String(body.note).slice(0, 300) } : undefined);
      submitted.push(row.id);
    }
    return { submitted };
  });
}

/** Finance, or the Managing Director when someone else prepared it, decides every waiting request of the order together. */
function decide(ctx, id, body = {}) {
  const so = orderFor(ctx, id);
  const decision = body.decision;
  const note = String(body.note || '').trim().slice(0, 500);
  if (!['approved', 'rejected'].includes(decision)) throw bad('Decision must be approved or rejected');
  if (decision === 'rejected' && !note) throw bad('Say why the budget is rejected');
  return db.tx(() => {
    stages.assertStage(so.id, 'materials');
    const waiting = db.all(`SELECT a.* FROM approvals a WHERE a.entity = 'requests' AND a.status = 'pending' AND a.entity_id IN
      (SELECT r.id FROM requests r WHERE r.sales_order_id = ? OR r.id IN (SELECT entity_id FROM order_links WHERE entity = 'requests' AND sales_order_id = ?)) ORDER BY a.id`, so.id, so.id);
    if (!waiting.length) throw conflict('No budget is waiting for a decision on this order');
    for (const a of waiting) {
      const why = domain.whyNotDecide(ctx.user, a);
      if (why) throw forbidden(why);
    }
    for (const a of waiting) domain.decide(ctx, a.id, decision, note);
    return { decided: waiting.length, decision };
  });
}

/** One purchase order per approved request, from its chosen quote. Within the approved budget it is approved at once; anything else goes to Finance. */
function purchaseOrders(ctx, id) {
  const so = orderFor(ctx, id);
  rbac.require(ctx.user, 'procurement.purchase_orders.order');
  if (!domain.covers(ctx.user, 'procurement.purchase_orders.order', so)) throw forbidden();
  return db.tx(() => {
    stages.assertStage(so.id, 'budget');
    const resource = require('./resources').purchase_orders;
    const created = [];
    for (const row of requestsOf(so, 'approved').filter(r => !r.po_id)) {
      const quote = db.get('SELECT * FROM request_quotes WHERE id = ?', row.quote_id);
      if (!quote) throw conflict('Choose a supplier quote for ' + db.val('SELECT name FROM items WHERE id = ?', row.item_id) + ' first');
      const budget = JSON.parse(db.val("SELECT detail FROM audit_log WHERE entity = 'requests' AND entity_id = ? AND action = 'budget_submit' ORDER BY id DESC LIMIT 1", row.id) || '{}');
      const approved = db.val("SELECT amount FROM approvals WHERE entity = 'requests' AND entity_id = ? AND status = 'approved' ORDER BY id DESC LIMIT 1", row.id) ?? budget.amount ?? row.amount;
      const item = db.get('SELECT lead_days FROM items WHERE id = ?', row.item_id);
      const data = { supplier_id: quote.supplier_id, site_id: so.site_id, date: today(), expected_date: addDays(today(), quote.lead_days ?? item.lead_days ?? 0) };
      const lines = [{ item_id: row.item_id, qty: row.qty, unit_price: quote.unit_price }];
      resource.compute(data, lines);
      const covered = quote.supplier_id === (budget.supplier_id ?? quote.supplier_id) && data.subtotal <= approved;
      const number = nextNumber('PO');
      const poId = db.insert('purchase_orders', { number, ...data, status: covered ? 'approved' : 'draft', notes: 'Raised from the budget of ' + so.number, created_by: ctx.user.id });
      for (const l of lines) db.insert('po_lines', { ...l, parent_id: poId });
      domain.linkOrder(so.id, 'purchase_orders', poId, row.qty);
      db.update('requests', row.id, { status: 'ordered', po_id: poId, version: row.version + 1 });
      audit(ctx, 'create', 'purchase_orders', poId, { request: row.id });
      if (covered) audit(ctx, 'covered_by_budget', 'purchase_orders', poId, { request: row.id, approved_amount: approved });
      else {
        const po = db.get('SELECT * FROM purchase_orders WHERE id = ?', poId);
        domain.openApproval(ctx, 'purchase_orders', po, 'Purchase order ' + number, po.total, { kind: 'purchase', role: 'finance_head', next: null, requestedBy: ctx.user.id, submittedBy: ctx.user.id });
        db.update('purchase_orders', poId, { status: 'pending_approval', version: po.version + 1 });
      }
      created.push({ request_id: row.id, purchase_order_id: poId, status: covered ? 'approved' : 'pending_approval' });
    }
    return { created };
  });
}

module.exports = { submit, decide, purchaseOrders };
