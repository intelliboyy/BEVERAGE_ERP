'use strict';
// One new order, walked through the HTTP API by the role that owns each step.
// Usage: BASE_URL=http://127.0.0.1:3110 ERP_PASSWORD=<shared password> node tests/ui/walkthrough.js
// Prints one JSON line per step: {step, ok, expected, observed}. Exit 1 if any step fails.
// Not part of `npm test`.

const BASE = (process.env.BASE_URL || '').replace(/\/$/, '');
const PASSWORD = process.env.ERP_PASSWORD;
if (!BASE || !PASSWORD) {
  console.error('Set BASE_URL and ERP_PASSWORD');
  process.exit(2);
}

const ORDER_REF = 'FD-2026-1042-CHECK';
const CUSTOMER = 'FreshDrop Distributor';
const PRODUCT = 'MGJ500';
const QTY = 50000;
const PLANT = 'KIN';
const TODAY = new Date().toISOString().slice(0, 10);
const DUE = new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10);

// Each role signs in as its own account; the tab id keeps the sessions apart.
const ROLE_LOGIN = { md: 'md', plant: 'plant', quality: 'quality', finance: 'finance', sales: 'sales', other_plant: 'lubumbashi' };
const sessions = new Map();

async function login(role) {
  const tab = ('walk' + ROLE_LOGIN[role].replace(/[^a-z]/g, '') + Date.now().toString(36)).slice(0, 32);
  const res = await fetch(BASE + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-erp-tab': tab },
    body: JSON.stringify({ email: `${ROLE_LOGIN[role]}@brimworks.internal`, password: PASSWORD })
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`login ${role} failed: ${res.status} ${json.error?.message || ''}`);
  const cookie = res.headers.getSetCookie().find(c => c.startsWith(`erp_session_${tab}=`));
  const session = { tab, cookie: cookie.split(';')[0], csrf: json.data.csrf };
  sessions.set(role, session);
  return session;
}

/** Calls the API as a role. Returns {status, data, error}. */
async function as(role, method, url, body) {
  const s = sessions.get(role) || await login(role);
  const res = await fetch(BASE + url, {
    method,
    redirect: 'manual',
    headers: { cookie: s.cookie, 'x-csrf-token': s.csrf, 'x-erp-tab': s.tab, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, data: json?.data, error: json?.error };
}

const must = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: HTTP ${r.status} ${r.error?.message || ''}`);
  return r.data;
};

/** Runs a workflow action on a record as a role, using its current version. */
async function act(role, entity, id, action, input = {}) {
  const current = must(await as(role, 'GET', `/api/r/${entity}/${id}`), `read ${entity} ${id}`);
  return as(role, 'POST', `/api/r/${entity}/${id}/actions/${action}`, { version: current.record.version, input });
}

const read = async (role, entity, id) => must(await as(role, 'GET', `/api/r/${entity}/${id}`), `read ${entity} ${id}`).record;
const rows = async (role, entity, query = '') => (must(await as(role, 'GET', `/api/r/${entity}?size=500${query}`), `list ${entity}`)).rows;
const lifecycle = async (role, id) => must(await as(role, 'GET', `/api/orders/${id}/lifecycle`), 'lifecycle');
const invoicesOf = view => view.stations.find(s => s.key === 'billing').records.filter(r => r.entity === 'invoices');

// Routes each pending approval to the role it is addressed to. Only the Managing Director
// reaches roles without a login here (procurement), which the contract allows for any step not raised by the MD.
const APPROVER = { site_manager: 'plant', finance_head: 'finance', quality_manager: 'quality', managing_director: 'md', procurement_manager: 'md' };
async function approvePending(entityId, entity) {
  const decided = [];
  for (let round = 0; round < 6; round++) {
    // Each approver sees only what they may decide; the Managing Director sees the rest.
    const queue = [];
    for (const role of ['md', 'finance', 'plant', 'quality']) queue.push(...must(await as(role, 'GET', '/api/approvals'), 'approvals').toDecide);
    const next = queue.find(a => a.entity === entity && a.entity_id === entityId && a.status === 'pending');
    if (!next) break;
    const who = APPROVER[next.role] || 'md';
    const r = await as(who, 'POST', `/api/approvals/${next.id}`, { decision: 'approved', note: 'Checked in walkthrough' });
    decided.push({ role: next.role, by: who, status: r.status });
    if (r.status >= 300) throw new Error(`approval ${next.id} by ${who}: HTTP ${r.status} ${r.error?.message || ''}`);
  }
  return decided;
}

const results = [];
let failed = 0;
function report(step, expected, observed) {
  const ok = Object.keys(expected).every(k => JSON.stringify(expected[k]) === JSON.stringify(observed[k]));
  if (!ok) failed++;
  results.push({ step, ok });
  console.log(JSON.stringify({ step, ok, expected, observed }));
}

async function main() {
  // Reference data
  const site = (await rows('md', 'sites')).find(s => s.code === PLANT);
  const customer = (await rows('md', 'customers')).find(c => c.name === CUSTOMER);
  const item = (await rows('md', 'items')).find(i => i.code === PRODUCT);
  const line = (await rows('plant', 'production_lines')).find(l => l.code === 'KMJ');
  if (!site || !customer || !item || !line) throw new Error('Seed data missing: plant, customer, product or line');

  // 1. Create the order (sales manager, draft)
  const created = must(await as('sales', 'POST', '/api/r/sales_orders', {
    customer_id: customer.id, site_id: site.id, date: TODAY, due_date: DUE, external_ref: ORDER_REF,
    lines: [{ item_id: item.id, qty: QTY }]
  }), 'create order');
  const orderId = created.id;
  let so = await read('md', 'sales_orders', orderId);
  report('create', { status: 'draft', external_ref: ORDER_REF, qty: QTY }, { status: so.status, external_ref: so.external_ref, qty: so.lines?.[0]?.qty });

  // 2. Confirm
  must(await act('sales', 'sales_orders', orderId, 'confirm'), 'confirm');
  so = await read('md', 'sales_orders', orderId);
  report('confirm', { status: 'confirmed' }, { status: so.status });

  // 3. Requirements at the plant
  const req = must(await as('md', 'GET', `/api/orders/${orderId}/requirements`), 'requirements');
  const product = req.products.find(p => p.item_id === item.id);
  report('requirements', { ordered: QTY }, { ordered: product?.ordered });
  const toProduce = product?.to_produce ?? 0;
  report('requirements_plan', { to_produce_positive: true }, { to_produce_positive: toProduce > 0 });

  // 4. Material requisitions for the short materials, then approval
  const reqCount = req.materials.filter(m => m.short > 0).length;
  const requisitions = must(await as('md', 'POST', `/api/orders/${orderId}/requisitions`, {}), 'requisitions');
  const requestIds = requisitions.created;
  report('requisitions', { created: reqCount }, { created: requestIds.length });
  for (const id of requestIds) await approvePending(id, 'requests');
  const approvedRequests = [];
  for (const id of requestIds) approvedRequests.push((await read('md', 'requests', id)).status);
  report('requisitions_approved', { statuses: requestIds.map(() => 'approved') }, { statuses: approvedRequests });

  // 5. One purchase order per approved requisition, raised by the MD and approved by Finance
  const poIds = [];
  for (const id of requestIds) {
    const request = await read('md', 'requests', id);
    const supplierId = (await rows('md', 'items')).find(i => i.id === request.item_id)?.supplier_id;
    const r = await act('md', 'requests', id, 'order', { supplier_id: supplierId, expected_date: DUE });
    must(r, 'order from request');
    // The action's returned id is the request; the purchase order is the request's po_id.
    poIds.push((await read('md', 'requests', id)).po_id);
  }
  let selfApproval = null;
  const poStatuses = [];
  const financeBy = new Set();
  for (const [index, po] of poIds.entries()) {
    must(await act('md', 'purchase_orders', po, 'submit'), 'submit PO');
    if (index === 0) {
      const own = must(await as('md', 'GET', '/api/approvals'), 'approvals').mine.find(a => a.entity === 'purchase_orders' && a.entity_id === po && a.status === 'pending');
      selfApproval = await as('md', 'POST', `/api/approvals/${own?.id}`, { decision: 'approved' });
    }
    const decided = await approvePending(po, 'purchase_orders');
    decided.filter(d => d.role === 'finance_head').forEach(d => financeBy.add(d.by));
    poStatuses.push((await read('md', 'purchase_orders', po)).status);
  }
  report('po_md_self_approval_refused', { status: 403 }, { status: selfApproval?.status });
  report('purchase_orders_approved_by_finance', { statuses: poIds.map(() => 'approved'), finance: ['finance'] }, { statuses: poStatuses, finance: [...financeBy] });

  // 6. Goods receipt at the plant, then the supplier bill, for each purchase order
  const receivedStatuses = [];
  const billStatuses = [];
  for (const po of poIds) {
    const poRecord = await read('md', 'purchase_orders', po);
    const receipt = Object.fromEntries((poRecord.lines || []).map(l => [l.id, l.qty]));
    const lots = Object.fromEntries((poRecord.lines || []).map((l, i) => [l.id, `FD-RAW-${po}-${i + 1}`]));
    must(await act('plant', 'purchase_orders', po, 'receive', { quality: 'pass', quantities: receipt, lots }), 'receive');
    const received = await read('md', 'purchase_orders', po);
    receivedStatuses.push(received.status);
    const bill = must(await as('finance', 'POST', '/api/r/supplier_bills', {
      bill_no: `FD-SUP-${ORDER_REF}-${po}`, purchase_order_id: po, date: TODAY, due_date: DUE, amount: received.total
    }), 'supplier bill');
    billStatuses.push((await read('finance', 'supplier_bills', bill.id)).status);
  }
  report('receipt', { statuses: poIds.map(() => 'received') }, { statuses: receivedStatuses });
  report('supplier_bill', { statuses: poIds.map(() => 'matched') }, { statuses: billStatuses });

  // 7. Work order: create, release, start, complete (plant)
  const wo = must(await as('plant', 'POST', '/api/r/work_orders', {
    product_id: item.id, line_id: line.id, site_id: site.id, planned_date: TODAY, planned_end: DUE,
    qty_planned: toProduce, sales_order_id: orderId
  }), 'work order');
  report('work_order_create', { status: 'planned' }, { status: (await read('plant', 'work_orders', wo.id)).status });
  must(await act('plant', 'work_orders', wo.id, 'release'), 'release WO');
  report('work_order_release', { status: 'released' }, { status: (await read('plant', 'work_orders', wo.id)).status });
  must(await act('plant', 'work_orders', wo.id, 'start'), 'start WO');
  report('work_order_start', { status: 'in_progress' }, { status: (await read('plant', 'work_orders', wo.id)).status });
  must(await act('plant', 'work_orders', wo.id, 'complete', { qty_good: toProduce, qty_rejected: 0, qty_rework: 0, downtime_min: 0 }), 'complete WO');
  const woDone = await read('plant', 'work_orders', wo.id);
  const batch = woDone.lot_id;
  report('work_order_complete', { status: 'completed', good: toProduce }, { status: woDone.status, good: woDone.qty_good });

  // 8. Inspection and release by Quality. The batch is in quarantine until then.
  const insp = must(await as('quality', 'POST', '/api/r/inspections', {
    lot_id: batch, site_id: site.id, date: TODAY, brix: 12, ph: 3.45, fill_ml: 505, micro: 'pass'
  }), 'inspection');
  const inspRecord = await read('quality', 'inspections', insp.id);
  report('inspection_pass', { result: 'pass' }, { result: inspRecord.result });
  must(await act('quality', 'inspections', insp.id, 'release', { reason: '' }), 'release lot');
  const lotNow = await read('quality', 'lots', batch);
  report('lot_released', { status: 'available' }, { status: lotNow.status });

  // 9. Partial allocation, then partial dispatch (no invoice yet)
  must(await act('sales', 'sales_orders', orderId, 'allocate', { partial: true }), 'allocate partial');
  let view = await lifecycle('md', orderId);
  report('allocate_partial', { invoices_before_final: 0 }, { invoices_before_final: invoicesOf(view).length });

  const dispatchKey = ORDER_REF + '-1';
  // Shipping by reservation needs allocation ids. The order's cost entries expose them as source_type 'allocations'.
  const costsBefore = must(await as('finance', 'GET', `/api/orders/${orderId}/costs`), 'costs before dispatch');
  const allocationIds = [...new Set(costsBefore.entries.filter(e => e.source_type === 'allocations').map(e => e.source_id))];
  const quantities = Object.fromEntries(allocationIds.map(id => [id, 1000]));
  const first = must(await act('sales', 'sales_orders', orderId, 'dispatch', {
    quantities, transporter: 'Kin Transit', vehicle: 'KIN-4471', driver: 'Jules Makita', expected_on: DUE, client_key: dispatchKey
  }), 'dispatch partial');
  const firstId = first.dispatch_id;
  so = await read('md', 'sales_orders', orderId);
  view = await lifecycle('md', orderId);
  report('dispatch_partial', { status: 'part_dispatched', invoices: 0 }, { status: so.status, invoices: invoicesOf(view).length });

  // Repeat of the same client_key must create nothing
  const beforeRepeat = (await rows('md', 'dispatches')).length;
  const repeat = await act('sales', 'sales_orders', orderId, 'dispatch', { transporter: 'Kin Transit', client_key: dispatchKey });
  const afterRepeat = (await rows('md', 'dispatches')).length;
  report('dispatch_repeat_key', { dispatch_id: firstId, created: 0 }, { dispatch_id: repeat.data?.dispatch_id, created: afterRepeat - beforeRepeat });

  // 10. Proof of delivery (sales)
  must(await act('sales', 'dispatches', firstId, 'deliver', { delivered_on: TODAY, received_by: 'Warehouse, FreshDrop' }), 'deliver');
  report('proof_of_delivery', { status: 'delivered' }, { status: (await read('md', 'dispatches', firstId)).status });

  // 11. Freight recorded by the plant; the expense goes through approval
  const freight = must(await act('plant', 'dispatches', firstId, 'freight', { amount: 350, note: 'Kin Transit' }), 'freight');
  const expenseId = freight.id;
  const freightBefore = await read('md', 'expenses', expenseId);
  report('freight_submitted', { status: 'pending_approval' }, { status: freightBefore.status });
  // The freight action opens the expense approval itself.
  await approvePending(expenseId, 'expenses');
  const freightApproved = await read('md', 'expenses', expenseId);
  report('freight_approved', { status: 'approved' }, { status: freightApproved.status });

  // 12. Final dispatch of the rest. Only this one creates the invoice.
  const finalKey = ORDER_REF + '-2';
  const last = must(await act('sales', 'sales_orders', orderId, 'dispatch', {
    transporter: 'Kin Transit', vehicle: 'KIN-4471', driver: 'Jules Makita', expected_on: DUE, client_key: finalKey
  }), 'final dispatch');
  view = await lifecycle('md', orderId);
  const invoices = invoicesOf(view);
  so = await read('md', 'sales_orders', orderId);
  report('final_dispatch', { status: 'dispatched', invoices: 1 }, { status: so.status, invoices: invoices.length });

  const replayCount = (await rows('md', 'dispatches')).length;
  const replayFinal = await act('sales', 'sales_orders', orderId, 'dispatch', { client_key: finalKey });
  const afterReplay = await lifecycle('md', orderId);
  report('final_dispatch_repeat_key', { created: 0, invoices: 1, dispatch_id: last.dispatch_id }, {
    created: (await rows('md', 'dispatches')).length - replayCount, invoices: invoicesOf(afterReplay).length, dispatch_id: replayFinal.data?.dispatch_id
  });

  // 13. Invoice: exactly one, with the order's total
  const invoiceId = invoices[0]?.id;
  const invoice = invoiceId ? await read('finance', 'invoices', invoiceId) : null;
  report('invoice', { count: 1 }, { count: invoices.length });
  report('invoice_total', { equals_order_total: true }, { equals_order_total: Boolean(invoice && Math.abs(invoice.total - so.total) < 0.005) });

  // 14. Part payment, then full payment (finance)
  const half = Math.round(invoice.total * 50) / 100;
  must(await act('finance', 'invoices', invoiceId, 'receipt', { amount: half, method: 'bank', reference: ORDER_REF + '-P1' }), 'part payment');
  const afterPart = await read('finance', 'invoices', invoiceId);
  report('part_payment', { status: 'partial' }, { status: afterPart.status });
  const rest = Math.round((afterPart.total - afterPart.paid) * 100) / 100;
  must(await act('finance', 'invoices', invoiceId, 'receipt', { amount: rest, method: 'bank', reference: ORDER_REF + '-P2' }), 'full payment');
  const paid = await read('finance', 'invoices', invoiceId);
  report('full_payment', { status: 'paid' }, { status: paid.status });

  // 15. Cross-plant and role checks
  const otherPlant = await as('other_plant', 'GET', `/api/orders/${orderId}/lifecycle`);
  report('other_plant_404', { status: 404 }, { status: otherPlant.status });
  const otherPlantNetwork = await as('other_plant', 'GET', `/api/r/sales_orders/${orderId}`);
  report('other_plant_record_404', { status: 404 }, { status: otherPlantNetwork.status });

  // 16. Closure: outstanding 0, reconciliation 0, station done
  const costs = must(await as('finance', 'GET', `/api/orders/${orderId}/costs`), 'costs');
  report('outstanding_zero', { outstanding: 0 }, { outstanding: costs.revenue.outstanding });
  report('reconciliation_difference_zero', { difference: 0 }, { difference: costs.reconciliation.difference });
  const closed = await lifecycle('md', orderId);
  report('closure_done', { state: 'done' }, { state: closed.stations.find(s => s.key === 'closure').state });
}

main().then(() => {
  const failedSteps = results.filter(r => !r.ok).map(r => r.step);
  console.log(JSON.stringify({ summary: { steps: results.length, passed: results.length - failedSteps.length, failed: failedSteps } }));
  process.exit(failed ? 1 : 0);
}, err => {
  console.log(JSON.stringify({ step: 'aborted', ok: false, expected: 'walkthrough completes', observed: { error: err.message } }));
  process.exit(1);
});
