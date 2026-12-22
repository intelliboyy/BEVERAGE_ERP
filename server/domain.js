'use strict';
// Business rules: stock ledger, accounting, approvals and the order, production and HR workflows.
// Every function here is expected to run inside db.tx().
const db = require('./db');
const rbac = require('./rbac');
const events = require('./events');
const rules = require('./rules');
const taxEngine = require('./tax');
const fx = require('./fx');
const { bad, conflict, forbidden, notFound, locked, unitFor, nowIso, today, addDays, round3, nextNumber, nextInvoiceNumber, audit, notify } = require('./core');
const stages = require('./stages');


function expectStatus(row, ...allowed) {
  if (!allowed.includes(row.status)) throw conflict(`Not possible while the record is "${row.status.replace('_', ' ')}"`);
}

/* ---------- accounting ---------- */

const CHART = [
  ['1000', 'Bank', 'asset'], ['1100', 'Accounts receivable', 'asset'], ['1200', 'Raw and packing material', 'asset'], ['1210', 'Finished goods', 'asset'], ['1300', 'GST input credit', 'asset'], ['1310', 'VAT input', 'asset'],
  ['2000', 'Accounts payable', 'liability'], ['2100', 'GST payable', 'liability'], ['2110', 'VAT payable', 'liability'], ['2200', 'Salaries payable', 'liability'], ['2300', 'Expense claims payable', 'liability'],
  ['1220', 'Dispatched, unbilled', 'asset'], ['1320', 'DRC VAT input', 'asset'], ['2120', 'DRC VAT payable', 'liability'],
  ['2130', 'Excise payable', 'liability'], ['5600', 'Freight outward', 'expense'],
  ['4300', 'Service income', 'income'], ['4400', 'Other income', 'income'], ['5150', 'Employee bonuses', 'expense'], ['5650', 'Freight inward', 'expense'], ['5700', 'Rent and subscriptions', 'expense'], ['5800', 'Transport and fuel', 'expense'], ['5850', 'Materials handling', 'expense'],
  ['3000', 'Owner equity', 'equity'],
  ['4000', 'Product sales', 'income'], ['4100', 'Conversion cost absorbed', 'income'], ['4200', 'Stock adjustment gain', 'income'],
  ['5000', 'Cost of goods sold', 'expense'], ['5100', 'Salaries and wages', 'expense'], ['5200', 'Repairs and maintenance', 'expense'], ['5300', 'Utilities', 'expense'], ['5500', 'Lab and testing', 'expense'], ['5400', 'Travel and office', 'expense'], ['5900', 'Stock adjustment loss', 'expense']
];

function ensureChart() {
  for (const [code, name, type] of CHART) db.run('INSERT OR IGNORE INTO accounts(code, name, type) VALUES(?, ?, ?)', code, name, type);
  rules.ensure();
}

const account = code => db.val('SELECT id FROM accounts WHERE code = ?', code);

/** Posts a balanced journal. lines: [[accountCodeOrId, debitPaise, creditPaise]] */
function post(ctx, { memo, lines, refType, refId, siteId, date = today() }) {
  const rows = lines.filter(([, d, c]) => d || c);
  if (!rows.length) return null;
  const debit = rows.reduce((s, r) => s + r[1], 0);
  const credit = rows.reduce((s, r) => s + r[2], 0);
  if (debit !== credit || rows.some(r => r[1] < 0 || r[2] < 0 || !Number.isInteger(r[1]) || !Number.isInteger(r[2]))) {
    throw bad('Journal does not balance');
  }
  const id = db.insert('journals', { date, memo, ref_type: refType, ref_id: refId, site_id: siteId, created_by: ctx.user?.id });
  for (const [acc, d, c] of rows) {
    db.insert('journal_lines', { journal_id: id, account_id: typeof acc === 'string' ? account(acc) : acc, debit: d, credit: c });
  }
  return id;
}

/* ---------- stock ---------- */

function move(ctx, lotId, qty, reason, refType, refId) {
  const lot = db.get('SELECT * FROM lots WHERE id = ?', lotId);
  const next = round3(lot.qty + qty);
  if (next < 0) throw conflict(`Lot ${lot.code} does not have enough stock`);
  db.run('UPDATE lots SET qty = ? WHERE id = ?', next, lotId);
  db.insert('stock_moves', { at: nowIso(), lot_id: lotId, item_id: lot.item_id, site_id: lot.site_id, qty: round3(qty), reason, ref_type: refType, ref_id: refId, user_id: ctx.user?.id });
}

function createLot(ctx, { code, itemId, siteId, qty, status, unitCost, reason, refType, refId, madeOn = today() }) {
  const item = db.get('SELECT shelf_life_days FROM items WHERE id = ?', itemId);
  const existing = db.get('SELECT id FROM lots WHERE code = ? AND item_id = ? AND site_id = ?', code, itemId, siteId);
  const id = existing?.id ?? db.insert('lots', {
    code, item_id: itemId, site_id: siteId, qty: 0, status, made_on: madeOn, unit_cost: unitCost,
    expires_on: item.shelf_life_days ? addDays(madeOn, item.shelf_life_days) : null
  });
  move(ctx, id, qty, reason, refType, refId);
  return id;
}

/** Counted stock for one lot: moves the difference and posts it to the stock adjustment accounts. Returns the difference. */
function adjustLot(ctx, lot, counted, reason) {
  const qty = Number(counted);
  if (!(qty >= 0) || !reason) throw bad('Enter the counted quantity and a reason');
  const diff = round3(qty - lot.qty);
  if (!diff) return 0;
  move(ctx, lot.id, diff, `adjustment: ${String(reason).slice(0, 200)}`, 'lots', lot.id);
  const value = Math.round(Math.abs(diff) * lot.unit_cost);
  const stockAcc = db.val('SELECT kind FROM items WHERE id = ?', lot.item_id) === 'finished' ? '1210' : '1200';
  post(ctx, { memo: `Stock count ${lot.code}`, refType: 'lots', refId: lot.id, siteId: lot.site_id, lines: diff > 0 ? [[stockAcc, value, 0], ['4200', 0, value]] : [['5900', value, 0], [stockAcc, 0, value]] });
  return diff;
}

const onHand = (itemId, siteId) =>
  round3(db.val("SELECT COALESCE(SUM(qty), 0) FROM lots WHERE item_id = ? AND site_id = ? AND status = 'available' AND (expires_on IS NULL OR expires_on >= ?)", itemId, siteId, today()));

const reservedFg = lotId =>
  db.val("SELECT COALESCE(SUM(a.qty), 0) FROM allocations a JOIN sales_orders s ON s.id = a.sales_order_id WHERE a.lot_id = ? AND s.status IN('confirmed','allocated','part_dispatched')", lotId);

/** Usable lots, earliest expiry first. */
const fefo = (itemId, siteId) =>
  db.all("SELECT * FROM lots WHERE item_id = ? AND site_id = ? AND status = 'available' AND qty > 0 AND (expires_on IS NULL OR expires_on >= ?) ORDER BY COALESCE(expires_on, '9999'), made_on, id", itemId, siteId, today());

function reorderAlert(itemId, siteId) {
  const item = db.get('SELECT name, reorder_point FROM items WHERE id = ?', itemId);
  if (!item.reorder_point || onHand(itemId, siteId) > item.reorder_point) return;
  const title = `Below reorder point: ${item.name}`;
  if (db.get('SELECT 1 FROM notifications WHERE title = ? AND read_at IS NULL', title)) return;
  notify(usersWith('procurement.purchase_orders.create', { site_id: siteId }), title, '#/r/items');
}

/* ---------- approvals ---------- */

/** Active users holding a permission whose scope covers the record. */
function usersWith(permission, record) {
  return db.all('SELECT id, site_id, department_id FROM users WHERE active = 1').filter(u => covers(rbac.load(u), permission, record)).map(u => u.id);
}

function covers(user, permission, record) {
  const s = rbac.scopes(user, permission);
  if (s.has('org')) return true;
  if (s.has('site') && record.site_id && record.site_id === user.site_id) return true;
  if (s.has('department') && record.department_id && record.department_id === user.department_id) return true;
  if ((s.has('team') || s.has('self')) && record.owner_id) {
    return s.has('team') && db.val('SELECT manager_id FROM users WHERE id = ?', record.owner_id) === user.id;
  }
  return false;
}

/* `rule` names the approval rule in rules.js. `permission` is recorded for reference. */
const APPROVABLE = {
  purchase_orders: { table: 'purchase_orders', rule: () => 'purchase', permission: 'procurement.purchase_orders.approve', approved: 'approved', rejected: 'rejected' },
  // Spending anyone adds: by default Finance alone. It counts on the day it was spent, not the day it was approved.
  expenses: {
    table: 'expenses', rule: () => 'expense', permission: 'finance.expenses.approve', approved: 'approved', rejected: 'rejected',
    onApprove(ctx, row) {
      post(ctx, { memo: `Expense ${row.number}`, lines: [[row.account_id, row.amount, 0], ['2300', 0, row.amount]], refType: 'expenses', refId: row.id, siteId: row.site_id, date: row.date });
    }
  },
  leave_requests: {
    table: 'leave_requests', rule: () => 'leave', permission: 'hr.leave.approve', approved: 'approved', rejected: 'rejected',
    onApprove(ctx, row) {
      for (let d = row.from_date; d <= row.to_date; d = addDays(d, 1)) {
        db.run('INSERT INTO attendance(employee_id, site_id, department_id, date, status) VALUES(?, ?, ?, ?, ?) ON CONFLICT(employee_id, date) DO UPDATE SET status = excluded.status',
          row.employee_id, row.site_id, row.department_id, d, row.type === 'unpaid' ? 'unpaid_leave' : 'leave');
      }
    }
  },
  payroll_runs: {
    table: 'payroll_runs', rule: () => 'payroll', permission: 'hr.payroll.approve', approved: 'approved', rejected: 'draft',
    onApprove(ctx, row) {
      post(ctx, { memo: `Payroll ${row.period}`, lines: [['5100', row.total, 0], ['2200', 0, row.total]], refType: 'payroll_runs', refId: row.id, siteId: row.site_id });
    }
  },
  requests: {
    table: 'requests', permission: 'operations.requests.approve', approved: 'approved', rejected: 'rejected',
    rule(row) {
      if (row.type !== 'material') return row.type;
      // Money for an order's materials is a budget: Finance decides it, whoever prepared it.
      return row.sales_order_id || holdsRole(row.created_by, 'site_manager') ? 'material_plant' : 'material_supervisor';
    },
    check(ctx, approval, row) {
      if (approval.role === 'procurement_manager' && !db.get('SELECT 1 FROM request_quotes WHERE request_id = ?', row.id)) {
        throw conflict('Add at least one supplier quote before passing this on');
      }
      if (row.type === 'material' && row.sales_order_id && !row.quote_id) throw conflict('Choose a supplier quote before approving this');
    },
    onApprove(ctx, row) {
      if (row.type === 'lab') return labExpense(ctx, row);
      if (row.type === 'material') {
        const buyers = [...new Set([...usersWith('procurement.purchase_orders.order', row), ...usersWith('procurement.purchase_orders.raise', row)])];
        notify(buyers.filter(id => id !== ctx.user.id), `${row.number} approved: create the purchase order`, row.sales_order_id ? `#/order/${row.sales_order_id}` : `#/r/requests/${row.id}`);
      }
    }
  }
};

/* An approved lab request turns into a plant expense, which follows the expense rule. */
function labExpense(ctx, row) {
  const number = nextNumber('EX');
  const id = db.insert('expenses', {
    number, date: today(), account_id: account('5500'), amount: row.amount, description: `${row.number}: ${row.description}`,
    site_id: row.site_id, created_by: ctx.user.id
  });
  requestApproval(ctx, 'expenses', db.get('SELECT * FROM expenses WHERE id = ?', id), `Expense ${number}: ${row.description}`, row.amount);
  db.run("UPDATE requests SET status = 'converted', expense_id = ? WHERE id = ?", id, row.id);
}

/** Sends a request for approval. A request of an order needs its stock check first and a chosen supplier quote. */
function submitRequest(ctx, row, title) {
  expectStatus(row, 'draft');
  const orders = stages.linkedOrders('requests', row);
  for (const id of orders) stages.assertStage(id, 'materials');
  if (row.type === 'material' && orders.length) {
    if (!row.quote_id) throw conflict(`Choose a supplier quote for ${db.val('SELECT name FROM items WHERE id = ?', row.item_id)} first`);
    audit(ctx, 'budget_submit', 'requests', row.id, { supplier_id: row.supplier_id, quote_id: row.quote_id, amount: row.amount });
  }
  requestApproval(ctx, 'requests', row, title, row.amount);
}

const quoteTotal = (row, quote) => Math.round(row.qty * quote.unit_price);

function chooseQuoteFor(row, quote) {
  const draft = row.status === 'draft' || row.status === 'approved';
  db.update('requests', row.id, { supplier_id: quote.supplier_id, quote_id: quote.id, ...(draft ? { amount: quoteTotal(row, quote) } : {}), version: row.version + 1 });
}

function addQuote(ctx, row, input) {
  if (!(Number(input.unit_price) > 0)) throw bad('Enter the quoted price');
  const supplier = Number(input.supplier_id);
  if (!db.get('SELECT 1 FROM suppliers WHERE id = ?', supplier)) throw bad('Choose a supplier');
  const unit = Math.round(input.unit_price * 100);
  const id = db.insert('request_quotes', { request_id: row.id, supplier_id: supplier, unit_price: unit, lead_days: Number(input.lead_days) || null, note: String(input.note || '').slice(0, 250) || null, created_by: ctx.user.id, at: nowIso() });
  // The first quote is the chosen one until someone picks another.
  if (!row.quote_id) chooseQuoteFor(row, { id, supplier_id: supplier, unit_price: unit });
  else db.update('requests', row.id, { version: row.version + 1 });
}

function chooseQuote(ctx, row, input) {
  const quote = db.get('SELECT * FROM request_quotes WHERE id = ? AND request_id = ?', Number(input.quote_id), row.id);
  if (!quote) throw bad('Choose one of this request\'s quotes');
  chooseQuoteFor(row, quote);
}

/* The Managing Director chooses the plant; that plant's manager accepts or sends it back. */
const PO_LINK = id => `#/r/purchase_orders/${id}`;
const plantManagers = (ctx, siteId) => usersWith('procurement.purchase_orders.accept', { site_id: siteId }).filter(id => id !== ctx.user.id);

function allocatePurchaseOrder(ctx, po, input) {
  const site = db.get('SELECT * FROM sites WHERE id = ?', Number(input.site_id));
  if (!site) throw bad('Choose a plant');
  if (site.id === po.site_id && ['pending', 'accepted'].includes(po.allocation)) throw conflict(`${po.number} is already allocated to ${site.name}`);
  db.update('purchase_orders', po.id, { site_id: site.id, allocation: 'pending', allocation_note: null, allocated_by: ctx.user.id, version: po.version + 1 });
  notify(plantManagers(ctx, site.id), `${po.number} allocated to ${site.name}: accept or reject`, PO_LINK(po.id));
  if (site.id !== po.site_id) notify(plantManagers(ctx, po.site_id), `${po.number} moved to ${site.name}`, '#/plant');
}

function answerAllocation(ctx, po, allocation, note) {
  db.update('purchase_orders', po.id, { allocation, allocation_note: note, version: po.version + 1 });
  const plant = db.val('SELECT name FROM sites WHERE id = ?', po.site_id);
  notify([po.allocated_by], `${po.number} ${allocation} by ${plant}${note ? `: ${note}` : ''}`, PO_LINK(po.id));
}

const acceptAllocation = (ctx, po) => answerAllocation(ctx, po, 'accepted', null);

function rejectAllocation(ctx, po, input) {
  const reason = String(input.reason || '').trim().slice(0, 300);
  if (!reason) throw bad('Say why the plant cannot take this order');
  answerAllocation(ctx, po, 'rejected', reason);
}

/** Who the approval concerns, for scope checks. */
function approvalRecord(entity, row) {
  const owner = entity === 'leave_requests' ? db.val('SELECT user_id FROM employees WHERE id = ?', row.employee_id) : row.created_by;
  return { site_id: row.site_id, department_id: row.department_id, owner_id: owner };
}

const managerOf = userId => db.val('SELECT manager_id FROM users WHERE id = ?', userId);
const holdsRole = (userId, role) => Boolean(db.get('SELECT 1 FROM user_roles u JOIN roles r ON r.id = u.role_id WHERE u.user_id = ? AND r.key = ?', userId, role));
/* A role with any organisation-wide grant approves for every plant; a plant role only for its own. */
const orgWide = role => Boolean(db.get("SELECT 1 FROM role_permissions p JOIN roles r ON r.id = p.role_id WHERE r.key = ? AND p.scope = 'org'", role));

/** Whether this user is the kind of approver a step asks for. */
function eligible(user, role, record) {
  if (role === 'manager') {
    const manager = record.owner_id && managerOf(record.owner_id);
    return manager ? user.id === manager || user.level === 1 : covers(user, 'hr.leave.approve', record);
  }
  return user.roles.some(r => r.key === role) && (orgWide(role) || rbac.atSite(user, record.site_id));
}

const approvers = (role, record) => db.all('SELECT id, site_id, department_id FROM users WHERE active = 1').filter(u => eligible(rbac.load(u), role, record));

const statusFor = (entity, role) => (entity === 'expenses' && role === 'finance_head' ? 'pending_finance' : 'pending_approval');

function openApproval(ctx, entity, row, title, amount, { kind, role, next, requestedBy, submittedBy }) {
  const record = approvalRecord(entity, row);
  const directorRaised = [requestedBy, submittedBy].some(id => holdsRole(id, 'managing_director'));
  if (directorRaised && role === 'manager' && !managerOf(record.owner_id)) role = next || 'finance_head';
  if (directorRaised && (role === next || next === 'managing_director')) next = null;
  const candidates = key => approvers(key, record).filter(u => ![requestedBy, submittedBy, record.owner_id, ctx.user.id].includes(u.id)).map(u => u.id);
  let able = candidates(role);
  if (!able.length || (directorRaised && role === 'managing_director')) {
    role = next || (directorRaised ? 'finance_head' : 'managing_director');
    next = null;
    able = candidates(role);
    if (!able.length && role !== 'finance_head') {
      role = 'finance_head';
      able = candidates(role);
    }
  }
  if (!able.length) throw conflict('No independent approver is available');
  const salesOrder = row.sales_order_id || db.val('SELECT sales_order_id FROM dispatches WHERE freight_expense_id=? AND ?=\'expenses\'', row.id, entity) || db.val('SELECT sales_order_id FROM order_links WHERE entity=? AND entity_id=?', entity, row.id);
  db.insert('approvals', { entity, entity_id: row.id, sales_order_id: salesOrder, title, amount, permission: APPROVABLE[entity].permission, role, next_role: next, kind, requested_by: requestedBy, submitted_by: submittedBy, at: nowIso() });
  // The requester's own manager hears first, when they can decide it.
  const manager = role === 'manager' && managerOf(record.owner_id);
  notify(able.includes(manager) ? [manager] : able, `Approval needed: ${title}`, '#/approvals');
  return role;
}

function requestApproval(ctx, entity, row, title, amount = 0) {
  const def = APPROVABLE[entity];
  const kind = def.rule(row);
  const rule = rules.get(kind);
  let [role, next] = [rule.first_role, rule.second_role];
  const requestedBy = row.created_by || ctx.user.id;
  if (next && (holdsRole(requestedBy, role) || (amount > 0 && amount < rule.skip_below))) [role, next] = [next, null];
  role = openApproval(ctx, entity, row, title, amount, { kind, role, next, requestedBy, submittedBy: ctx.user.id });
  db.update(def.table, row.id, { status: statusFor(entity, role), version: row.version + 1 });
}

function whyNotDecide(user, approval) {
  if (approval.status !== 'pending') return 'Already decided';
  const row = db.get(`SELECT * FROM ${APPROVABLE[approval.entity].table} WHERE id = ?`, approval.entity_id);
  const record = approvalRecord(approval.entity, row);
  if ([approval.requested_by, approval.submitted_by, record.owner_id].includes(user.id)) return 'You cannot approve your own request';
  const director = user.roles.some(r => r.key === 'managing_director');
  if (!director && !eligible(user, approval.role, record)) return 'This is not yours to approve';
  if (!director && db.get("SELECT 1 FROM approvals WHERE entity = ? AND entity_id = ? AND status = 'approved' AND decided_by = ?", approval.entity, approval.entity_id, user.id)) {
    return 'The second approval needs a different person';
  }
  // Money is only released within the approving role's limit.
  if (!director && rules.DEFAULTS[approval.kind]?.money && !approval.next_role && approval.role !== 'manager'
    && approval.amount > db.val('SELECT approval_limit FROM roles WHERE key = ?', approval.role)) return 'Amount is above your approval limit';
  return null;
}

function decide(ctx, approvalId, decision, note) {
  if (!['approved', 'rejected'].includes(decision)) throw bad('Decision must be approved or rejected');
  const a = db.get('SELECT * FROM approvals WHERE id = ?', approvalId);
  if (!a) throw bad('Unknown approval');
  const why = whyNotDecide(ctx.user, a);
  if (why) throw why === 'Already decided' ? conflict(why) : forbidden(why);
  const def = APPROVABLE[a.entity];
  const row = db.get(`SELECT * FROM ${def.table} WHERE id = ?`, a.entity_id);
  if (decision === 'approved') def.check?.(ctx, a, row);
  db.update('approvals', a.id, { status: decision, decided_by: ctx.user.id, decided_at: nowIso(), note: note || null });
  const link = `#/r/${a.entity === 'leave_requests' ? 'leave' : a.entity}/${a.entity_id}`;
  audit(ctx, decision, a.entity, a.entity_id, { note });
  if (decision === 'approved' && a.next_role && !(a.next_role === 'managing_director' && holdsRole(ctx.user.id, 'managing_director'))) {
    const role = openApproval(ctx, a.entity, row, a.title, a.amount, { kind: a.kind, role: a.next_role, next: null, requestedBy: a.requested_by, submittedBy: a.submitted_by ?? a.requested_by });
    db.update(def.table, row.id, { status: statusFor(a.entity, role), version: row.version + 1 });
    notify([a.requested_by], `${a.title}: approved, now with ${rules.roleName(role)}`, link);
    return;
  }
  db.update(def.table, row.id, { status: def[decision], version: row.version + 1 });
  if (decision === 'approved') def.onApprove?.(ctx, row);
  notify([a.requested_by], `${a.title}: ${decision}`, link);
  events.emit(`${a.entity}.${decision}`, { id: row.id });
}

/** The steps a record has been through, and the one it is waiting on. */
function track(entity, id) {
  if (!APPROVABLE[entity]) return undefined;
  const steps = db.all('SELECT a.*, u.name requester, d.name decider FROM approvals a JOIN users u ON u.id = a.requested_by LEFT JOIN users d ON d.id = a.decided_by WHERE a.entity = ? AND a.entity_id = ? ORDER BY a.id', entity, id);
  if (!steps.length) return undefined;
  const out = [{ label: 'Raised', who: steps[0].requester, state: 'done' }];
  for (const a of steps) {
    out.push({ label: rules.roleName(a.role), who: a.decider, note: a.note, state: a.status === 'approved' ? 'done' : a.status === 'rejected' ? 'bad' : 'on' });
  }
  const last = steps[steps.length - 1];
  if (last.status === 'pending' && last.next_role) out.push({ label: rules.roleName(last.next_role), state: '' });
  return out;
}

/* ---------- procurement ---------- */

function submitPurchaseOrder(ctx, po) {
  expectStatus(po, 'draft');
  requestApproval(ctx, 'purchase_orders', po, 'Purchase order ' + po.number, po.total);
}

/** A lot code that no earlier receipt used, so a replacement never lands in a blocked or released lot. */
function freshLotCode(code, itemId, siteId) {
  let next = code;
  for (let n = 2; db.get('SELECT 1 FROM lots WHERE code = ? AND item_id = ? AND site_id = ?', next, itemId, siteId); n++) next = `${code}-R${n}`;
  return next;
}

/** Goods receipt. quantities: {lineId: qty}; omitted lines are not received. Everything arrives in quarantine until Quality releases it. */
function receivePurchaseOrder(ctx, po, { quantities, lots, lot_code }) {
  expectStatus(po, 'approved', 'part_received');
  if (['pending', 'rejected'].includes(po.allocation)) throw conflict('The plant has not accepted this order yet');
  const lines = db.all('SELECT * FROM po_lines WHERE parent_id = ?', po.id);
  quantitiesFor(quantities, lines);
  let value = 0;
  const arrived = [];
  lines.forEach((l, i) => {
    const left = round3(l.qty - l.received_qty);
    const qty = quantities ? Number(quantities[l.id] ?? 0) : left;
    if (!qty) return;
    if (!(qty > 0) || qty > left) throw bad(`Received quantity must be between 0 and ${left}`);
    arrived.push(createLot(ctx, {
      code: freshLotCode(String(lots?.[l.id] || lot_code || '').trim() || `${po.number}-${i + 1}`, l.item_id, po.site_id), itemId: l.item_id, siteId: po.site_id, qty, status: 'quarantine',
      unitCost: l.unit_price, reason: 'receipt', refType: 'purchase_orders', refId: po.id
    }));
    db.run('UPDATE po_lines SET received_qty = received_qty + ? WHERE id = ?', qty, l.id);
    const amount = Math.round(qty * l.unit_price);
    value += amount;
  });
  if (!value) throw bad('Nothing to receive');
  const site = db.get('SELECT * FROM sites WHERE id = ?', po.site_id);
  const supplier = db.get('SELECT * FROM suppliers WHERE id = ?', po.supplier_id);
  const receivedLines = lines.map(l => ({ ...l, amount: Math.round((quantities ? Number(quantities[l.id] ?? 0) : l.qty - l.received_qty) * l.unit_price) })).filter(l => l.amount);
  const taxResult = taxEngine.compute({ seller: supplier, buyer: site, lines: receivedLines, direction: 'input', date: today() });
  const tax = taxResult.tax + (taxResult.excise || 0);
  const open = db.val('SELECT COUNT(*) FROM po_lines WHERE parent_id = ? AND received_qty < qty - 0.0005', po.id);
  db.update('purchase_orders', po.id, { status: open ? 'part_received' : 'received', received_value: po.received_value + value + tax, version: po.version + 1 });
  const siteRate = fx.rate(site.currency);
  const baseValue = fx.toBase(value, siteRate);
  const debits = [['1200', baseValue, 0], ...taxResult.breakdown.map(t => [t.account, fx.toBase(t.amount, siteRate), 0])];
  post(ctx, { memo: 'Goods receipt ' + po.number, lines: [...debits, ['2000', 0, debits.reduce((sum, line) => sum + line[1], 0)]], refType: 'purchase_orders', refId: po.id, siteId: po.site_id });
  notify(usersWith('quality.inspections.approve', { site_id: po.site_id }).filter(id => id !== ctx.user.id), `Delivery for ${po.number} is waiting for inspection`, `#/r/lots/${arrived[0]}`);
  events.emit('purchase_orders.received', { id: po.id });
}

function pay(ctx, { direction, doc, amount, method, reference, note = null, date = today() }) {
  if (direction === 'out' && db.get(`SELECT 1 FROM lots l WHERE l.status = 'quarantine' AND EXISTS
    (SELECT 1 FROM stock_moves m WHERE m.lot_id = l.id AND m.ref_type = 'purchase_orders' AND m.ref_id = ? AND m.reason = 'receipt')`, doc.id)) {
    throw conflict('Quality has not inspected this delivery yet, so the supplier cannot be paid');
  }
  const paise = Math.round(Number(amount) * 100);
  const due = direction === 'in' ? doc.total - doc.paid : doc.received_value - doc.paid;
  if (!(paise > 0) || paise > due) throw bad(`Amount must be between 0.01 and ${(due / 100).toFixed(2)}`);
  const number = nextNumber(direction === 'in' ? 'RCT' : 'PAY');
  const paymentId = db.insert('payments', {
    number, direction, invoice_id: direction === 'in' ? doc.id : null, purchase_order_id: direction === 'out' ? doc.id : null,
    site_id: doc.site_id, date, amount: paise, method: method || 'bank', reference: reference ?? null, note, created_by: ctx.user.id
  });
  const paid = doc.paid + paise;
  if (direction === 'in') db.update('invoices', doc.id, { paid, status: paid >= doc.total ? 'paid' : 'partial', version: doc.version + 1 });
  else db.update('purchase_orders', doc.id, { paid, version: doc.version + 1 });
  const invoiceRate = direction === 'in' ? Number(doc.fx_rate || 1) : fx.rate(db.val('SELECT currency FROM sites WHERE id = ?', doc.site_id) || 'INR');
  const basePayment = fx.toBase(paise, invoiceRate);
  post(ctx, {
    memo: `${number} against ${doc.number}`, date, refType: 'payments', refId: paymentId, siteId: doc.site_id,
    lines: direction === 'in' ? [['1000', basePayment, 0], ['1100', 0, basePayment]] : [['2000', basePayment, 0], ['1000', 0, basePayment]]
  });
  events.emit('payments.recorded', { number, amount: paise / 100 });
  return paymentId;
}

/* ---------- sales ---------- */

/** Unit price after a discount, in whole minor units: every document that follows multiplies this same price. */
const discounted = (price, pct) => Math.round(price * (1 - (pct || 0) / 100));

function convertQuotation(ctx, q) {
  expectStatus(q, 'accepted');
  const soId = db.insert('sales_orders', {
    number: nextNumber('SO'), customer_id: q.customer_id, site_id: q.site_id, date: today(), due_date: addDays(today(), 3),
    subtotal: q.subtotal, tax: q.tax, total: q.total, source: 'quotation', quotation_id: q.id, created_by: ctx.user.id
  });
  for (const l of db.all('SELECT * FROM quotation_lines WHERE parent_id = ?', q.id)) {
    const { id, parent_id, ...rest } = l;
    // The order carries the discounted price, so it totals the same as the estimate.
    db.insert('so_lines', { ...rest, unit_price: discounted(l.unit_price, q.discount_pct), parent_id: soId });
  }
  db.update('quotations', q.id, { status: 'converted', version: q.version + 1 });
  return { goto: `#/r/sales_orders/${soId}` };
}

function confirmOrder(ctx, so) {
  expectStatus(so, 'draft');
  const c = db.get('SELECT credit_limit FROM customers WHERE id = ?', so.customer_id);
  if (c.credit_limit > 0) {
    const invoiceExposure = db.val('SELECT COALESCE(SUM((total - paid) * COALESCE(fx_rate, 1)), 0) FROM invoices WHERE customer_id = ?', so.customer_id);
    const orderExposure = db.all("SELECT o.total, s.currency FROM sales_orders o JOIN sites s ON s.id = o.site_id WHERE o.customer_id = ? AND o.status IN('confirmed','allocated','part_dispatched')", so.customer_id)
      .reduce((sum, row) => sum + fx.toBase(row.total, fx.rate(row.currency)), 0);
    const siteCurrency = db.val('SELECT currency FROM sites WHERE id = ?', so.site_id) || 'INR';
    if (invoiceExposure + orderExposure + fx.toBase(so.total, fx.rate(siteCurrency)) > c.credit_limit) throw conflict('This order takes the customer over their credit limit');
  }
  db.update('sales_orders', so.id, { status: 'confirmed', version: so.version + 1 });
  notifyPlant(ctx, so, so.site_id);
  events.emit('sales_orders.confirmed', { id: so.id });
}

/** The plant's managers hear about an order that is theirs to prepare. */
function notifyPlant(ctx, so, siteId) {
  const managers = db.all(`SELECT DISTINCT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
    WHERE r.key = 'site_manager' AND (u.site_id = ? OR u.all_sites = 1) AND u.active = 1`, siteId).map(u => u.id).filter(id => id !== ctx.user.id);
  const site = db.val('SELECT name FROM sites WHERE id = ?', siteId);
  notify(managers, `Order ${so.number} was assigned to ${String(site).split(' - ').at(-1)}: check the stock`, `#/order/${so.id}`);
}

/** From draft: choose the plant and confirm in one step, so the plant is told once with the final figures. */
function assignOrder(ctx, so, input) {
  expectStatus(so, 'draft');
  setPlant(ctx, so, input);
  confirmOrder(ctx, db.get('SELECT * FROM sales_orders WHERE id = ?', so.id));
}

function setPlant(ctx, so, { site_id }) {
  expectStatus(so, 'draft', 'confirmed');
  const site = db.get('SELECT * FROM sites WHERE id=?', Number(site_id));
  if (!site || !covers(ctx.user, 'sales.sales_orders.edit', { site_id: site.id })) throw forbidden();
  if (db.get('SELECT 1 FROM allocations WHERE sales_order_id=?', so.id) ||
      db.get("SELECT 1 FROM order_links WHERE sales_order_id=? AND entity='work_orders'", so.id)) throw conflict('This order already has reservations or production');
  const buyer = db.get('SELECT * FROM customers WHERE id=?', so.customer_id);
  const lines = db.all('SELECT l.*, i.kind, i.excise_rate FROM so_lines l JOIN items i ON i.id=l.item_id WHERE parent_id=?', so.id);
  const result = taxEngine.compute({ seller: site, buyer, lines, date: so.date });
  for (const l of result.lines) db.update('so_lines', l.id, { gst_rate: l.gst_rate, tax: l.tax, excise: l.excise || 0, excise_rate: l.excise_rate || 0 });
  db.update('sales_orders', so.id, { site_id: site.id, subtotal: result.subtotal, tax: result.tax, total: result.total, version: so.version + 1 });
  if (so.status === 'confirmed' && site.id !== so.site_id) notifyPlant(ctx, so, site.id);
}

function allocateOrder(ctx, so, { partial = false } = {}) {
  expectStatus(so, 'confirmed', 'part_dispatched');
  const products = db.all(`SELECT l.item_id,i.name,SUM(l.qty-l.shipped_qty) remaining FROM so_lines l
    JOIN items i ON i.id=l.item_id WHERE parent_id=? GROUP BY l.item_id`, so.id);
  let added = 0;
  let complete = true;
  for (const p of products) {
    const reserved = db.val('SELECT COALESCE(SUM(a.qty),0) FROM allocations a JOIN lots l ON l.id=a.lot_id WHERE sales_order_id=? AND item_id=?', so.id, p.item_id);
    let need = round3(p.remaining - reserved);
    for (const lot of fefo(p.item_id, so.site_id)) {
      const qty = Math.min(need, round3(lot.qty - reservedFg(lot.id)));
      if (qty <= 0) continue;
      db.insert('allocations', { sales_order_id: so.id, lot_id: lot.id, qty });
      added += qty;
      need = round3(need - qty);
      if (!need) break;
    }
    if (need > 0 && !partial) throw conflict('Not enough released stock of ' + p.name + ': short by ' + need);
    if (need > 0) complete = false;
  }
  if (!added) throw conflict('No additional stock is available to reserve');
  db.update('sales_orders', so.id, { status: complete && so.status === 'confirmed' ? 'allocated' : so.status, version: so.version + 1 });
}

function dispatchResult(id, invoice) {
  return invoice ? { dispatch_id: id, invoice_id: invoice, goto: '#/r/invoices/' + invoice } : { dispatch_id: id, goto: '#/r/dispatches/' + id };
}

// Return the original response, including when a later shipment or close short billed the note.
function replayDispatch(so, key) {
  if (!key) return;
  const d = db.get('SELECT * FROM dispatches WHERE client_key=?', key);
  if (!d) return;
  if (d.sales_order_id !== so.id) throw conflict('Dispatch reference is already in use');
  const final = d.invoice_id && !db.get('SELECT 1 FROM dispatches WHERE sales_order_id=? AND id>?', so.id, d.id) &&
    !db.get('SELECT 1 FROM so_lines WHERE parent_id=? AND shipped_qty<qty', so.id);
  return dispatchResult(d.id, final && d.invoice_id);
}

function quantitiesFor(quantities, rows) {
  if (quantities === undefined) return;
  if (!quantities || typeof quantities !== 'object' || Array.isArray(quantities)) throw bad('Enter quantities by line');
  const ids = new Set(rows.map(row => String(row.id)));
  for (const [id, qty] of Object.entries(quantities)) {
    if (!ids.has(id) || typeof qty === 'boolean' || !Number.isFinite(Number(qty)) || qty < 0 || round3(Number(qty)) !== Number(qty)) throw bad('Invalid line or quantity');
  }
}

function dispatchOrder(ctx, so, input = {}) {
  const replay = replayDispatch(so, input.client_key);
  if (replay) return replay;
  expectStatus(so, 'confirmed', 'allocated', 'part_dispatched');
  const allocations = db.all(`SELECT a.*,l.item_id,l.status,l.code,l.unit_cost,l.expires_on FROM allocations a JOIN lots l ON l.id=a.lot_id
    WHERE sales_order_id=? ORDER BY a.id`, so.id);
  quantitiesFor(input.quantities, allocations);
  const lines = db.all('SELECT * FROM so_lines WHERE parent_id=? ORDER BY id', so.id);
  const quantity = allocations.reduce((sum,a) => sum + (input.quantities ? Number(input.quantities[a.id] || 0) : a.qty),0);
  const estimate = ctx.historyImport === true ? null : require('./freight').approved(so,input,quantity);
  const number = nextNumber('DN');
  const id = db.insert('dispatches', { number, sales_order_id: so.id, site_id: so.site_id, date: today(), created_by: ctx.user.id,
    started_at: nowIso(), freight_estimate_id: estimate?.id, location_id: estimate?.location_id, vehicle_id: estimate?.vehicle_id,
    transporter: input.transporter, vehicle: estimate?.plate || input.vehicle, driver: estimate?.driver || input.driver, expected_on: input.expected_on, client_key: input.client_key || null });
  let cost = 0;
  let shipped = 0;
  for (const a of allocations) {
    const qty = input.quantities ? Number(input.quantities[a.id] || 0) : a.qty;
    if (!qty) continue;
    if (qty > a.qty) throw bad('Quantity exceeds the reservation');
    if (a.status !== 'available' || (a.expires_on && a.expires_on < today())) throw conflict('Lot ' + a.code + ' is unavailable');
    move(ctx, a.lot_id, -qty, 'dispatch', 'sales_orders', so.id);
    let remaining = qty;
    for (const l of lines) {
      if (l.item_id !== a.item_id || l.shipped_qty >= l.qty) continue;
      const part = Math.min(remaining, round3(l.qty - l.shipped_qty));
      const value = Math.round(part * a.unit_cost);
      db.insert('dispatch_lines', { dispatch_id: id, so_line_id: l.id, lot_id: a.lot_id, qty: part, unit_cost: a.unit_cost, cost: value });
      cost += value;
      l.shipped_qty = round3(l.shipped_qty + part);
      db.update('so_lines', l.id, { shipped_qty: l.shipped_qty });
      remaining = round3(remaining - part);
      if (!remaining) break;
    }
    if (remaining) throw conflict('Reservation exceeds the outstanding order quantity');
    shipped += qty;
    if (qty === a.qty) db.run('DELETE FROM allocations WHERE id=?', a.id);
    else db.update('allocations', a.id, { qty: round3(a.qty - qty) });
  }
  if (!shipped) throw conflict('Choose a reserved quantity to dispatch');
  post(ctx, { memo: 'Dispatch ' + number, lines: [['1220', cost, 0], ['1210', 0, cost]], refType: 'dispatches', refId: id, siteId: so.site_id });
  if (estimate) {
    const expense = db.insert('expenses', {number: nextNumber('EX'),date: today(),account_id: account('5600'),amount: estimate.amount,
      site_id: so.site_id,description: 'Freight ' + number,status: 'approved',created_by: ctx.user.id});
    APPROVABLE.expenses.onApprove(ctx,db.get('SELECT * FROM expenses WHERE id=?',expense));
    db.update('dispatches',id,{freight_expense_id:expense});
    db.update('freight_estimates',estimate.id,{status:'used',dispatch_id:id,version:estimate.version+1});
    db.run("UPDATE vehicles SET status='in_transit',version=version+1 WHERE id=?",estimate.vehicle_id);
  }
  if (lines.every(l => l.qty === l.shipped_qty)) return dispatchResult(id, invoiceOrder(ctx, so, input.legacyNumber));
  db.update('sales_orders', so.id, { status: 'part_dispatched', version: so.version + 1 });
  return dispatchResult(id);
}

function invoiceOrder(ctx, so, legacyNumber = false) {
  const site = db.get('SELECT * FROM sites WHERE id = ?', so.site_id);
  const customer = db.get('SELECT * FROM customers WHERE id = ?', so.customer_id);
  const lines = db.all(`SELECT l.id,l.item_id,i.kind,l.shipped_qty qty,l.unit_price,l.gst_rate,l.excise_rate FROM so_lines l JOIN items i ON i.id=l.item_id
    WHERE parent_id=? AND shipped_qty>0 ORDER BY l.id`, so.id).map(l => ({ ...l, amount: Math.round(l.qty * l.unit_price) }));
  const taxResult = taxEngine.compute({ seller: site, buyer: customer, lines, date: today() });
  const cgst = taxResult.breakdown.filter(x => x.code === 'CGST').reduce((s, x) => s + x.amount, 0);
  const sgst = taxResult.breakdown.filter(x => x.code === 'SGST').reduce((s, x) => s + x.amount, 0);
  const igst = taxResult.breakdown.filter(x => x.code === 'IGST').reduce((s, x) => s + x.amount, 0);
  const number = legacyNumber ? nextNumber('INV') : nextInvoiceNumber(site, today(), site.country);
  const invoiceRate = fx.rate(taxResult.currency);
  const id = db.insert('invoices', {
    number, sales_order_id: so.id, customer_id: so.customer_id, site_id: so.site_id, date: today(), due_date: addDays(today(), 30),
    currency: taxResult.currency, fx_rate: invoiceRate, tax_breakdown: JSON.stringify(taxResult.breakdown),
    excise: taxResult.excise || 0, usd_rate: site.country === 'CD' ? fx.usdRate?.() : null,
    subtotal: taxResult.subtotal, cgst, sgst, igst, total: taxResult.total
  });
  db.update('sales_orders', so.id, { status: 'dispatched', version: so.version + 1 });
  for (const l of taxResult.lines) db.insert('invoice_lines', { invoice_id: id, so_line_id: l.id, item_id: l.item_id, qty: l.qty, unit_price: l.unit_price,
    gst_rate: l.gst_rate, amount: l.amount, excise_rate: l.excise_rate || 0, excise: l.excise || 0, tax: l.tax });
  db.run('UPDATE dispatches SET invoice_id=?,version=version+1 WHERE sales_order_id=?', id, so.id);
  const credits = [['4000', 0, fx.toBase(taxResult.subtotal, invoiceRate)], ...taxResult.breakdown.map(t => [t.account, 0, fx.toBase(t.amount, invoiceRate)])];
  post(ctx, { memo: 'Invoice ' + number, lines: [['1100', credits.reduce((sum, line) => sum + line[2], 0), 0], ...credits], refType: 'invoices', refId: id, siteId: so.site_id });
  const cost = db.val('SELECT SUM(l.cost) FROM dispatch_lines l JOIN dispatches d ON d.id=l.dispatch_id WHERE d.sales_order_id=?', so.id);
  post(ctx, { memo: 'Cost of goods ' + number, lines: [['5000', cost, 0], ['1220', 0, cost]], refType: 'invoices', refId: id, siteId: so.site_id });
  events.emit('invoices.created', { id });
  return id;
}

function closeShort(ctx, so, { reason }) {
  expectStatus(so, 'part_dispatched');
  if (!String(reason || '').trim()) throw bad('Enter the reason for closing short');
  db.run('DELETE FROM allocations WHERE sales_order_id=?', so.id);
  const invoice = invoiceOrder(ctx, so);
  audit(ctx, 'closed_short', 'sales_orders', so.id, { reason });
  return { invoice_id: invoice, goto: '#/r/invoices/' + invoice };
}

function freight(ctx, dispatch, input) {
  const amount = Math.round(Number(input.amount) * 100);
  if (!(amount > 0) || !Number.isSafeInteger(amount)) throw bad('Enter a positive freight amount');
  if (dispatch.freight_expense_id) throw conflict('Freight is already recorded');
  const number = nextNumber('EX');
  const id = db.insert('expenses', { number, date: today(), account_id: account('5600'), amount, site_id: dispatch.site_id,
    description: [dispatch.number, input.note || input.supplier].filter(Boolean).join(' - '), created_by: ctx.user.id });
  db.update('dispatches', dispatch.id, { freight_expense_id: id, version: dispatch.version + 1 });
  audit(ctx, 'create', 'expenses', id, { dispatch: dispatch.id });
  requestApproval(ctx, 'expenses', { ...db.get('SELECT * FROM expenses WHERE id=?', id), sales_order_id: dispatch.sales_order_id }, 'Freight ' + number, amount);
  return { id, goto: '#/r/expenses/' + id };
}

/** A new order may ask Quality for a recipe of its own. The stock count waits until Quality has finished it. */
function recipeRequest(ctx, id, body = {}) {
  const ask = body.recipe_request;
  if (!ask) return;
  const note = String(ask.note || '').trim().slice(0, 300);
  if (!note) throw bad('Say what the new recipe must be');
  const so = db.get('SELECT * FROM sales_orders WHERE id = ?', id);
  const lines = db.all('SELECT * FROM so_lines WHERE parent_id = ? ORDER BY id', id);
  const line = ask.item_id ? lines.find(l => l.item_id === Number(ask.item_id)) : lines[0];
  if (!line) throw bad('The recipe request must be for a product on the order');
  const rid = db.insert('requests', { number: nextNumber('RQ'), type: 'recipe', site_id: so.site_id, item_id: line.item_id, qty: line.qty, status: 'open', created_by: ctx.user.id,
    sales_order_id: id, description: `New recipe for ${so.number}: ${note}` });
  audit(ctx, 'create', 'requests', rid, { for_order: id });
  const quality = db.all("SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id WHERE (r.key IN ('quality_manager','managing_director') OR (r.key='site_manager' AND (u.site_id=? OR u.all_sites=1))) AND u.active=1", so.site_id).map(r => r.id);
  notify(quality.filter(u => u !== ctx.user.id), `${so.number} needs a new recipe: ${note}`, `#/order/${id}`);
}

/** The Managing Director can drop the recipe request and use the standard recipe. */
function withdrawRecipeRequest(ctx, id, body = {}) {
  if (!ctx.user.roles.some(r => r.key === 'managing_director')) throw forbidden('Only the Managing Director can withdraw a recipe request');
  return db.tx(() => {
    const so = db.get('SELECT * FROM sales_orders WHERE id = ?', Number(id));
    if (!so) throw notFound();
    const ask = db.get("SELECT * FROM requests WHERE type = 'recipe' AND status = 'open' AND sales_order_id = ?", so.id);
    if (!ask) throw conflict('This order has no open recipe request');
    db.update('requests', ask.id, { status: 'withdrawn', version: ask.version + 1 });
    audit(ctx, 'recipe_request_withdrawn', 'sales_orders', so.id, { note: String(body.note || '').slice(0, 300) || undefined });
    notify(usersWith('inventory.lots.edit', so).filter(u => u !== ctx.user.id), `${so.number}: the standard recipe is used, count the stock`, `#/order/${so.id}`);
    return { id: ask.id, status: 'withdrawn' };
  });
}

/** Finance closes the order's books once it is shipped, paid and the costs agree with the ledger. */
function settleOrder(ctx, so, input = {}) {
  stages.assertStage(so.id, 'billing');
  const costs = require('./costs').order(ctx, so.id);
  if (costs.entries.some(e => e.component === 'freight' && e.state === 'reserved')) throw conflict('Freight for this order is still waiting for approval');
  if (costs.entries.some(e => e.component === 'other' && e.state === 'reserved')) throw conflict('An expense on this order is still waiting for Finance');
  if (Math.abs(costs.reconciliation.difference) >= 0.005) throw conflict('The cost records do not agree with the ledger yet');
  db.update('sales_orders', so.id, { settled_at: nowIso(), settled_by: ctx.user.id, version: so.version + 1 });
  if (input.note) audit(ctx, 'settle_note', 'sales_orders', so.id, { note: String(input.note).slice(0, 300) });
}

function cancelOrder(ctx, so) {
  expectStatus(so, 'draft', 'confirmed', 'allocated');
  db.run('DELETE FROM allocations WHERE sales_order_id = ?', so.id);
  db.update('sales_orders', so.id, { status: 'cancelled', version: so.version + 1 });
}

/* ---------- production and quality ---------- */

function linkOrder(orderId, entity, id, qty) {
  db.run('INSERT INTO order_links(sales_order_id,entity,entity_id,qty,created_at) VALUES(?,?,?,?,?) ON CONFLICT(sales_order_id,entity,entity_id) DO UPDATE SET qty=excluded.qty',
    orderId, entity, id, qty, nowIso());
}

function defaultItemExcise(item) {
  if (item.excise_rate != null || item.kind !== 'finished') return;
  const company = db.get('SELECT country FROM sites ORDER BY id LIMIT 1');
  if (company?.country !== 'CD' || !taxEngine.regimes.has('drc_tva')) return;
  const result = taxEngine.compute({ regime: 'drc_tva', seller: company, buyer: company, direction: 'output', lines: [item] });
  item.excise_rate = result.lines[0].excise_rate;
}

/** The recipe a piece of work follows: the one recorded on it, else the custom one its order chose, else the approved standard. */
function workRecipe(wo) {
  if (wo.recipe_version_id) return wo.recipe_version_id;
  const custom = wo.id && db.val(`SELECT l.recipe_version_id FROM order_links k JOIN so_lines l ON l.parent_id = k.sales_order_id
    WHERE k.entity = 'work_orders' AND k.entity_id = ? AND l.item_id = ? AND l.recipe_version_id IS NOT NULL ORDER BY l.id LIMIT 1`, wo.id, wo.product_id);
  return custom || db.val("SELECT id FROM recipe_versions WHERE product_id=? AND kind='standard' AND status='approved'", wo.product_id);
}

function materialCheck(wo) {
  const id = workRecipe(wo);
  const version = id ? db.get('SELECT * FROM recipe_versions WHERE id=?', id) : null;
  if (!version) return [];
  return db.all(`SELECT b.component_id,b.qty_per_unit,i.name,i.uom,i.kind FROM recipe_version_lines b JOIN items i ON i.id=b.component_id
    WHERE recipe_version_id=? ORDER BY b.id`, version.id)
    .map(b => {
      const need = round3(b.qty_per_unit * wo.qty_planned * 100 / version.yield_pct);
      const have = b.kind === 'utility' ? need : onHand(b.component_id, wo.site_id);
      return { ...b, need, have, short: Math.max(0, round3(need - have)) };
    });
}

function releaseWorkOrder(ctx, wo) {
  expectStatus(wo, 'planned');
  let version = workRecipe(wo);
  if (!version) {
    db.importRecipes();
    version = workRecipe(wo);
  }
  const check = materialCheck({ ...wo, recipe_version_id: version });
  if (!check.length) throw bad('This product has no bill of materials');
  const short = check.filter(c => c.short > 0);
  if (short.length) throw conflict('Material short: ' + short.map(c => `${c.name} ${c.short} ${unitFor(c.uom, c.short)}`).join(', '));
  db.update('work_orders', wo.id, { status: 'released', recipe_version_id: version, recipe_basis: 'recorded', version: wo.version + 1 });
  const link = `#/r/work_orders/${wo.id}`;
  // Shift supervisors at this plant accept and start it.
  const supervisors = usersWith('production.lines.control', { site_id: wo.site_id }).filter(id => id !== ctx.user.id && id !== wo.assignee_id);
  notify(supervisors, `Work order ${wo.number} released: accept and start`, link);
  if (wo.assignee_id) notify([wo.assignee_id], `Work order ${wo.number} released to you`, link);
}

/** Consumes components by lot (the basis of traceability) and puts output into quarantine. */
function completeWorkOrder(ctx, wo, { qty_good, qty_rejected = 0, qty_rework = 0, downtime_min = 0, deviation_note, used }) {
  expectStatus(wo, 'in_progress');
  const good = Number(qty_good);
  if (!(good > 0) || good > wo.qty_planned * 1.1) throw bad('Good quantity must be above 0 and no more than 110% of plan');
  const rejected = Number(qty_rejected), rework = Number(qty_rework), downtime = Number(downtime_min);
  if (![good,rejected,rework].every(n => Number.isFinite(n) && n >= 0 && round3(n) === n) ||
      !Number.isSafeInteger(downtime) || downtime < 0) throw bad('Enter valid production quantities and downtime');
  const components = materialCheck({ ...wo, qty_planned: round3(good + rejected) });
  quantitiesFor(used, components.map(c => ({ id: c.component_id })));
  const planned = new Map(materialCheck(wo).map(c => [c.component_id,c.need]));
  let material = 0;
  for (const c of components) {
    let need = Number(used?.[c.component_id] ?? c.need);
    db.insert('production_actuals', { work_order_id: wo.id, component_id: c.component_id, qty_planned: planned.get(c.component_id), qty_used: need });
    if (c.kind === 'utility' || !need) continue;
    for (const lot of fefo(c.component_id, wo.site_id)) {
      const qty = Math.min(round3(lot.qty - reservedFg(lot.id)), need);
      if (qty <= 0) continue;
      move(ctx, lot.id, -qty, 'consumption', 'work_orders', wo.id);
      material += Math.round(qty * lot.unit_cost);
      need = round3(need - qty);
      if (!need) break;
    }
    if (need > 0) throw conflict(`Material short: ${c.name} ${need} ${unitFor(c.uom, need)}`);
    reorderAlert(c.component_id, wo.site_id);
  }
  const line = db.get('SELECT code, conversion_cost FROM production_lines WHERE id = ?', wo.line_id);
  const conversion = Math.round(good * line.conversion_cost);
  const lotId = createLot(ctx, {
    code: `${line.code}-${today().slice(2).replaceAll('-', '')}-${wo.number.slice(-4)}`, itemId: wo.product_id, siteId: wo.site_id, qty: good,
    status: 'quarantine', unitCost: Math.round((material + conversion) / good), reason: 'production', refType: 'work_orders', refId: wo.id
  });
  db.update('work_orders', wo.id, { status: 'completed', qty_good: good, qty_rejected: rejected, qty_rework: rework, downtime_min: downtime, deviation_note, lot_id: lotId, completed_on: today(), version: wo.version + 1 });
  post(ctx, { memo: `Production ${wo.number}`, lines: [['1210', material + conversion, 0], ['1200', 0, material], ['4100', 0, conversion]], refType: 'work_orders', refId: wo.id, siteId: wo.site_id });
  notify(usersWith('quality.inspections.approve', { site_id: wo.site_id }), `Lot from ${wo.number} is waiting for quality release`, '#/r/lots');
  events.emit('work_orders.completed', { id: wo.id });
}

/** Evaluates readings against the product specification. */
function evaluate(inspection) {
  const lot = db.get('SELECT item_id FROM lots WHERE id = ?', inspection.lot_id);
  const spec = db.get('SELECT * FROM specs WHERE product_id = ?', lot.item_id);
  const failures = [];
  let missing = false;
  for (const [field, key] of [['brix', 'brix'], ['co2', 'co2'], ['ph', 'ph'], ['fill_ml', 'fill']]) {
    const lo = spec?.[key + '_min'];
    const hi = spec?.[key + '_max'];
    if (lo == null && hi == null) continue;
    const v = inspection[field];
    if (v == null) missing = true;
    else if ((lo != null && v < lo) || (hi != null && v > hi)) failures.push(field);
  }
  if (inspection.micro === 'fail') failures.push('micro');
  const result = failures.length ? 'fail' : missing || inspection.micro !== 'pass' ? 'pending' : 'pass';
  return { result, failures };
}

function releaseLot(ctx, ins, input = {}) {
  const director = ctx.user.roles.some(r => r.key === 'managing_director');
  if (!director && !ctx.user.roles.some(r => r.key === 'quality_manager')) throw forbidden();
  const latest = db.val('SELECT id FROM inspections WHERE lot_id=? ORDER BY id DESC LIMIT 1', ins.lot_id);
  if (latest !== ins.id) throw conflict('Release requires the latest inspection');
  const note = String(input.reason || input.release_note || '').trim();
  if (director) {
    const edited = db.get(`SELECT 1 FROM audit_log a,json_each(a.detail,'$.changed') field WHERE a.entity='inspections' AND a.entity_id=? AND
      a.user_id=? AND a.action='edit' AND field.value IN('brix','ph','co2','fill_ml','micro')`, ins.id, ctx.user.id);
    if (ctx.user.id === ins.inspector_id || edited) throw forbidden('An independent release is required for these readings');
    if (!note) throw bad('Enter a reason for releasing the batch');
  }
  if (ins.result !== 'pass') throw conflict('Only an inspection with every check in specification can release a lot');
  const lot = db.get('SELECT * FROM lots WHERE id = ?', ins.lot_id);
  if (lot.status !== 'quarantine') throw conflict('Only a quarantined lot can be released');
  db.update('inspections', ins.id, { released_by: ctx.user.id, release_note: note || null, version: ins.version + 1 });
  db.run("UPDATE lots SET status = 'available' WHERE id = ?", lot.id);
  audit(ctx, 'lot_released', 'lots', lot.id, { inspection: ins.id });
  events.emit('lots.released', { id: lot.id });
}

/** A rejected delivery leaves stock, VAT and the supplier's account as if it had never arrived, and the supplier may replace it on the same order. */
function reverseReceipt(ctx, lot, reason) {
  const received = db.all("SELECT ref_id FROM stock_moves WHERE lot_id = ? AND ref_type = 'purchase_orders' AND reason = 'receipt'", lot.id);
  if (!received.length || !(lot.qty > 0)) return;
  const po = db.get('SELECT * FROM purchase_orders WHERE id = ?', received[0].ref_id);
  const reversed = [];
  let left = lot.qty;
  for (const l of db.all('SELECT * FROM po_lines WHERE parent_id = ? AND item_id = ? AND received_qty > 0 ORDER BY id', po.id, lot.item_id)) {
    const take = Math.min(left, l.received_qty);
    reversed.push({ ...l, take });
    left = round3(left - take);
    if (!left) break;
  }
  if (left > 0) throw conflict('More was returned than was received');
  let value = 0;
  const lines = reversed.map(({ take, ...l }) => {
    const amount = Math.round(take * l.unit_price);
    value += amount;
    db.run('UPDATE po_lines SET received_qty = received_qty - ? WHERE id = ?', take, l.id);
    return { ...l, amount };
  });
  const site = db.get('SELECT * FROM sites WHERE id = ?', po.site_id);
  const supplier = db.get('SELECT * FROM suppliers WHERE id = ?', po.supplier_id);
  const taxResult = taxEngine.compute({ seller: supplier, buyer: site, lines, direction: 'input', date: today() });
  const rate = fx.rate(site.currency);
  const credits = [['1200', 0, fx.toBase(value, rate)], ...taxResult.breakdown.map(t => [t.account, 0, fx.toBase(t.amount, rate)])];
  post(ctx, { memo: 'Rejected delivery ' + po.number, lines: [['2000', credits.reduce((sum, line) => sum + line[2], 0), 0], ...credits], refType: 'purchase_orders', refId: po.id, siteId: po.site_id });
  move(ctx, lot.id, -lot.qty, 'rejection', 'purchase_orders', po.id);
  const stillIn = db.val('SELECT COALESCE(SUM(received_qty), 0) FROM po_lines WHERE parent_id = ?', po.id);
  db.update('purchase_orders', po.id, { received_value: po.received_value - value - taxResult.tax - (taxResult.excise || 0), status: stillIn > 0 ? 'part_received' : 'approved', version: po.version + 1 });
  db.run(`UPDATE supplier_bills SET status = 'mismatch', version = version + 1,
    note = COALESCE(note || char(10), '') || 'Bill matching: a rejected delivery reduced what was received.' WHERE purchase_order_id = ? AND status = 'matched'`, po.id);
  audit(ctx, 'receipt_rejected', 'purchase_orders', po.id, { lot: lot.id, reason });
  const name = db.val('SELECT name FROM items WHERE id = ?', lot.item_id);
  notify([...new Set([...usersWith('procurement.purchase_orders.order', po), po.created_by].filter(id => id && id !== ctx.user.id))],
    `${name} from ${supplier.name} was rejected: ask for a replacement on ${po.number}`, `#/r/purchase_orders/${po.id}`);
}

function rejectLot(ctx, ins, input = {}) {
  if (ins.result !== 'fail') throw conflict('Only a failed inspection can block a lot');
  const lot = db.get('SELECT l.*, i.kind item_kind FROM lots l JOIN items i ON i.id = l.item_id WHERE l.id = ?', ins.lot_id);
  if (lot.status === 'blocked') throw conflict('This lot is already blocked');
  const incoming = ins.kind === 'incoming';
  const reason = String(input.reason || '').trim().slice(0, 300);
  if (incoming && !reason) throw bad('Say why the delivery is rejected');
  if (incoming) reverseReceipt(ctx, lot, reason);
  db.run("UPDATE lots SET status = 'blocked' WHERE id = ?", ins.lot_id);
  const id = db.insert('deviations', { number: nextNumber('DV'), lot_id: ins.lot_id, site_id: ins.site_id, title: incoming ? 'Rejected incoming material' : 'Out-of-specification result', due_date: addDays(today(), 7), owner_id: ctx.user.id });
  audit(ctx, 'lot_blocked', 'lots', ins.lot_id, { inspection: ins.id });
  return { goto: `#/r/deviations/${id}` };
}

/** Backward to consumed material lots, forward to customers who received the lot. */
function trace(lotId) {
  const lot = db.get('SELECT l.*, i.name item, i.uom FROM lots l JOIN items i ON i.id = l.item_id WHERE l.id = ?', lotId);
  const wo = db.get('SELECT * FROM work_orders WHERE lot_id = ?', lotId);
  const inputs = wo
    ? db.all(`SELECT i.name item, i.uom, l.code lot, -SUM(m.qty) qty, s.name supplier FROM stock_moves m
        JOIN lots l ON l.id = m.lot_id JOIN items i ON i.id = m.item_id LEFT JOIN suppliers s ON s.id = i.supplier_id
        WHERE m.ref_type = 'work_orders' AND m.ref_id = ? AND m.qty < 0 GROUP BY m.lot_id ORDER BY i.name`, wo.id)
    : [];
  const shipments = db.all(`SELECT c.name customer, c.city, s.number sales_order, -SUM(m.qty) qty, substr(MIN(m.at), 1, 10) date FROM stock_moves m
      JOIN sales_orders s ON s.id = m.ref_id JOIN customers c ON c.id = s.customer_id
      WHERE m.ref_type = 'sales_orders' AND m.lot_id = ? AND m.qty < 0 GROUP BY s.id ORDER BY date`, lotId);
  return { lot, work_order: wo?.number || null, inputs, shipments };
}

/* ---------- HR ---------- */

function buildPayroll(ctx, run) {
  expectStatus(run, 'draft');
  db.run('DELETE FROM payslips WHERE run_id = ?', run.id);
  let total = 0;
  for (const e of db.all('SELECT * FROM employees WHERE site_id = ? AND active = 1', run.site_id)) {
    const unpaid = db.val("SELECT COALESCE(SUM(CASE status WHEN 'half_day' THEN 0.5 ELSE 1 END), 0) FROM attendance WHERE employee_id = ? AND substr(date, 1, 7) = ? AND status IN('absent','unpaid_leave','half_day')", e.id, run.period);
    const [y, m] = run.period.split('-').map(Number);
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const deductions = Math.round(e.monthly_salary * unpaid / days);
    const net = e.monthly_salary - deductions;
    total += net;
    db.insert('payslips', { run_id: run.id, employee_id: e.id, site_id: e.site_id, department_id: e.department_id, gross: e.monthly_salary, unpaid_days: unpaid, deductions, net });
  }
  db.update('payroll_runs', run.id, { total, version: run.version + 1 });
}

function payPayroll(ctx, run) {
  expectStatus(run, 'approved');
  db.update('payroll_runs', run.id, { status: 'paid', version: run.version + 1 });
  post(ctx, { memo: `Salaries paid ${run.period}`, lines: [['2200', run.total, 0], ['1000', 0, run.total]], refType: 'payroll_runs', refId: run.id, siteId: run.site_id });
}

/* ---------- material planning ---------- */

/** Open demand against stock and inbound supply, per site. */
function mrp(siteId) {
  const demand = {};
  for (const wo of db.all("SELECT * FROM work_orders WHERE site_id = ? AND status IN('planned','released','in_progress')", siteId)) {
    for (const c of materialCheck(wo)) demand[c.component_id] = (demand[c.component_id] || 0) + c.need;
  }
  return db.all("SELECT * FROM items WHERE kind IN('raw','pack','spare') ORDER BY name").map(i => {
    const have = onHand(i.id, siteId);
    const inbound = db.val(`SELECT COALESCE(SUM(l.qty - l.received_qty), 0) FROM po_lines l JOIN purchase_orders p ON p.id = l.parent_id
      WHERE l.item_id = ? AND p.site_id = ? AND p.status IN('draft','pending_approval','approved','part_received')`, i.id, siteId);
    const need = round3(demand[i.id] || 0);
    const gap = need + i.reorder_point - have - inbound;
    const suggest = gap > 0 ? Math.ceil(gap / (i.moq || 1)) * (i.moq || 1) : 0;
    return { item_id: i.id, item: i.name, uom: i.uom, on_hand: have, inbound: round3(inbound), demand: need, reorder_point: i.reorder_point, suggest, supplier_id: i.supplier_id, std_cost: i.std_cost, gst_rate: i.gst_rate, lead_days: i.lead_days };
  });
}

/** One draft purchase order per supplier for every suggested quantity. */
function createSuggestedOrders(ctx, siteId) {
  const bySupplier = new Map();
  for (const r of mrp(siteId).filter(r => r.suggest > 0 && r.supplier_id)) {
    if (!bySupplier.has(r.supplier_id)) bySupplier.set(r.supplier_id, []);
    bySupplier.get(r.supplier_id).push(r);
  }
  const made = [];
  for (const [supplierId, rows] of bySupplier) {
    const site = db.get('SELECT * FROM sites WHERE id = ?', siteId);
    const lines = rows.map(r => {
      const amount = Math.round(r.suggest * r.std_cost);
      return { item_id: r.item_id, qty: r.suggest, unit_price: r.std_cost, gst_rate: r.gst_rate, amount };
    });
    const supplierRow = db.get('SELECT * FROM suppliers WHERE id = ?', supplierId);
    const taxResult = taxEngine.compute({ seller: supplierRow, buyer: site, lines, direction: 'input', date: today() });
    const subtotal = taxResult.subtotal;
    const tax = taxResult.tax;
    const number = nextNumber('PO');
    const id = db.insert('purchase_orders', {
      number, supplier_id: supplierId, site_id: siteId, date: today(), expected_date: addDays(today(), Math.max(...rows.map(r => r.lead_days))),
      subtotal, tax, total: subtotal + tax, notes: 'Created from material plan', created_by: ctx.user.id
    });
    for (const l of taxResult.lines) db.insert('po_lines', { ...l, parent_id: id });
    audit(ctx, 'create', 'purchase_orders', id, { source: 'mrp' });
    made.push(number);
  }
  return made;
}

module.exports = {
  recipeRequest, withdrawRecipeRequest, workRecipe,  fefo, freshLotCode, openApproval,  linkOrder, allocatePurchaseOrder, setPlant, assignOrder, settleOrder, adjustLot, submitRequest, addQuote, chooseQuote, reverseReceipt, replayDispatch, closeShort, freight, reservedFg,
  CHART, ensureChart, discounted, post, move, createLot, onHand, usersWith, covers, requestApproval, decide, whyNotDecide, track,
  expectStatus, acceptAllocation, rejectAllocation, submitPurchaseOrder, receivePurchaseOrder, pay, convertQuotation, confirmOrder, allocateOrder, dispatchOrder, cancelOrder,
  defaultItemExcise, materialCheck, releaseWorkOrder, completeWorkOrder, evaluate, releaseLot, rejectLot, trace, buildPayroll, payPayroll, mrp, createSuggestedOrders
};
