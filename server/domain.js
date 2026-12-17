'use strict';
// Business rules: stock ledger, accounting, approvals and the order, production and HR workflows.
// Every function here is expected to run inside db.tx().
const db = require('./db');
const rbac = require('./rbac');
const events = require('./events');
const rules = require('./rules');
const { bad, conflict, forbidden, nowIso, today, addDays, round3, nextNumber, audit, notify } = require('./core');


function expectStatus(row, ...allowed) {
  if (!allowed.includes(row.status)) throw conflict(`Not possible while the record is "${row.status.replace('_', ' ')}"`);
}

/* ---------- accounting ---------- */

const CHART = [
  ['1000', 'Bank', 'asset'], ['1100', 'Accounts receivable', 'asset'], ['1200', 'Raw and packing material', 'asset'], ['1210', 'Finished goods', 'asset'], ['1300', 'GST input credit', 'asset'],
  ['2000', 'Accounts payable', 'liability'], ['2100', 'GST payable', 'liability'], ['2200', 'Salaries payable', 'liability'], ['2300', 'Expense claims payable', 'liability'],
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

const onHand = (itemId, siteId) =>
  round3(db.val("SELECT COALESCE(SUM(qty), 0) FROM lots WHERE item_id = ? AND site_id = ? AND status = 'available' AND (expires_on IS NULL OR expires_on >= ?)", itemId, siteId, today()));

const reservedFg = lotId =>
  db.val("SELECT COALESCE(SUM(a.qty), 0) FROM allocations a JOIN sales_orders s ON s.id = a.sales_order_id WHERE a.lot_id = ? AND s.status = 'allocated'", lotId);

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
  purchase_orders: { table: 'purchase_orders', permission: 'procurement.purchase_orders.approve', approved: 'approved', rejected: 'rejected' },
  // Plant spending: by default the Managing Director, then Finance.
  expenses: {
    table: 'expenses', rule: () => 'expense', permission: 'finance.expenses.approve', approved: 'approved', rejected: 'rejected',
    onApprove(ctx, row) {
      post(ctx, { memo: `Expense ${row.number}`, lines: [[row.account_id, row.amount, 0], ['2300', 0, row.amount]], refType: 'expenses', refId: row.id, siteId: row.site_id });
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
      return holdsRole(row.created_by, 'site_manager') ? 'material_plant' : 'material_supervisor';
    },
    check(ctx, approval, row) {
      if (approval.role === 'procurement_manager' && !db.get('SELECT 1 FROM request_quotes WHERE request_id = ?', row.id)) {
        throw conflict('Add at least one supplier quote before passing this on');
      }
    },
    onApprove(ctx, row) {
      if (row.type === 'lab') return labExpense(ctx, row);
      if (row.type === 'material') notify(usersWith('procurement.purchase_orders.raise', row).filter(id => id !== ctx.user.id), `${row.number} approved: create the purchase order`, `#/r/requests/${row.id}`);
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
  return user.roles.some(r => r.key === role) && (orgWide(role) || record.site_id === user.site_id);
}

const approvers = (role, record) => db.all('SELECT id, site_id, department_id FROM users WHERE active = 1').filter(u => eligible(rbac.load(u), role, record));

const statusFor = (entity, role) => (entity === 'expenses' && role === 'finance_head' ? 'pending_finance' : 'pending_approval');

function openApproval(ctx, entity, row, title, amount, { kind, role, next, requestedBy }) {
  const record = approvalRecord(entity, row);
  const others = u => u.id !== requestedBy && u.id !== ctx.user.id;
  let able = approvers(role, record).filter(others).map(u => u.id);
  // Nobody else can take this step: it goes to the Managing Director rather than getting stuck.
  if (!able.length && role !== 'managing_director') {
    role = 'managing_director';
    if (next === role) next = null;
    able = approvers(role, record).filter(others).map(u => u.id);
  }
  db.insert('approvals', { entity, entity_id: row.id, title, amount, permission: APPROVABLE[entity].permission, role, next_role: next, kind, requested_by: requestedBy, at: nowIso() });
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
  // The first step is skipped when the requester would be its approver, or the amount is small.
  if (next && (ctx.user.roles.some(r => r.key === role) || (amount > 0 && amount < rule.skip_below))) [role, next] = [next, null];
  role = openApproval(ctx, entity, row, title, amount, { kind, role, next, requestedBy: ctx.user.id });
  db.update(def.table, row.id, { status: statusFor(entity, role), version: row.version + 1 });
}

function whyNotDecide(user, approval) {
  if (approval.status !== 'pending') return 'Already decided';
  const row = db.get(`SELECT * FROM ${APPROVABLE[approval.entity].table} WHERE id = ?`, approval.entity_id);
  const record = approvalRecord(approval.entity, row);
  if (approval.requested_by === user.id || record.owner_id === user.id) return 'You cannot approve your own request';
  if (!eligible(user, approval.role, record)) return 'This is not yours to approve';
  if (db.get("SELECT 1 FROM approvals WHERE entity = ? AND entity_id = ? AND status = 'approved' AND decided_by = ?", approval.entity, approval.entity_id, user.id)) {
    return 'The second approval needs a different person';
  }
  // Money is only released within the approving role's limit.
  if (rules.DEFAULTS[approval.kind]?.money && !approval.next_role && approval.role !== 'manager'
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
  if (decision === 'approved' && a.next_role) {
    const role = openApproval(ctx, a.entity, row, a.title, a.amount, { kind: a.kind, role: a.next_role, next: null, requestedBy: a.requested_by });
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
  if (entity === 'purchase_orders' || !APPROVABLE[entity]) return undefined;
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

/** Only the Managing Director raises purchase orders, so raising one is its approval. */
function submitPurchaseOrder(ctx, po) {
  expectStatus(po, 'draft');
  db.update('purchase_orders', po.id, { status: 'approved', version: po.version + 1 });
  db.insert('approvals', {
    entity: 'purchase_orders', entity_id: po.id, title: `Purchase order ${po.number}`, amount: po.total, permission: APPROVABLE.purchase_orders.permission,
    requested_by: ctx.user.id, at: nowIso(), status: 'approved', decided_by: ctx.user.id, decided_at: nowIso()
  });
  events.emit('purchase_orders.approved', { id: po.id });
}

/** Goods receipt. quantities: {lineId: qty}; omitted lines are not received. */
function receivePurchaseOrder(ctx, po, { quantities, quality, lot_code }) {
  expectStatus(po, 'approved', 'part_received');
  if (['pending', 'rejected'].includes(po.allocation)) throw conflict('The plant has not accepted this order yet');
  if (quality !== 'pass') throw bad('Incoming quality check must pass. Cancel or return the load instead.');
  const lines = db.all('SELECT * FROM po_lines WHERE parent_id = ?', po.id);
  let value = 0;
  let tax = 0;
  lines.forEach((l, i) => {
    const left = round3(l.qty - l.received_qty);
    const qty = quantities ? Number(quantities[l.id] ?? 0) : left;
    if (!qty) return;
    if (!(qty > 0) || qty > left) throw bad(`Received quantity must be between 0 and ${left}`);
    createLot(ctx, {
      code: lot_code || `${po.number}-${i + 1}`, itemId: l.item_id, siteId: po.site_id, qty, status: 'available',
      unitCost: l.unit_price, reason: 'receipt', refType: 'purchase_orders', refId: po.id
    });
    db.run('UPDATE po_lines SET received_qty = received_qty + ? WHERE id = ?', qty, l.id);
    const amount = Math.round(qty * l.unit_price);
    value += amount;
    tax += Math.round(amount * l.gst_rate / 100);
  });
  if (!value) throw bad('Nothing to receive');
  const open = db.val('SELECT COUNT(*) FROM po_lines WHERE parent_id = ? AND received_qty < qty - 0.0005', po.id);
  db.update('purchase_orders', po.id, { status: open ? 'part_received' : 'received', received_value: po.received_value + value + tax, version: po.version + 1 });
  post(ctx, { memo: `Goods receipt ${po.number}`, lines: [['1200', value, 0], ['1300', tax, 0], ['2000', 0, value + tax]], refType: 'purchase_orders', refId: po.id, siteId: po.site_id });
  events.emit('purchase_orders.received', { id: po.id });
}

function pay(ctx, { direction, doc, amount, method, reference }) {
  const paise = Math.round(Number(amount) * 100);
  const due = direction === 'in' ? doc.total - doc.paid : doc.received_value - doc.paid;
  if (!(paise > 0) || paise > due) throw bad(`Amount must be between 0.01 and ${(due / 100).toFixed(2)}`);
  const number = nextNumber(direction === 'in' ? 'RCT' : 'PAY');
  db.insert('payments', {
    number, direction, invoice_id: direction === 'in' ? doc.id : null, purchase_order_id: direction === 'out' ? doc.id : null,
    site_id: doc.site_id, date: today(), amount: paise, method: method || 'bank', reference, created_by: ctx.user.id
  });
  const paid = doc.paid + paise;
  if (direction === 'in') db.update('invoices', doc.id, { paid, status: paid >= doc.total ? 'paid' : 'partial', version: doc.version + 1 });
  else db.update('purchase_orders', doc.id, { paid, version: doc.version + 1 });
  post(ctx, {
    memo: `${number} against ${doc.number}`, refType: 'payments', refId: doc.id, siteId: doc.site_id,
    lines: direction === 'in' ? [['1000', paise, 0], ['1100', 0, paise]] : [['2000', paise, 0], ['1000', 0, paise]]
  });
  events.emit('payments.recorded', { number, amount: paise / 100 });
}

/* ---------- sales ---------- */

function convertQuotation(ctx, q) {
  expectStatus(q, 'accepted');
  const soId = db.insert('sales_orders', {
    number: nextNumber('SO'), customer_id: q.customer_id, site_id: q.site_id, date: today(), due_date: addDays(today(), 3),
    subtotal: q.subtotal, tax: q.tax, total: q.total, source: 'quotation', quotation_id: q.id, created_by: ctx.user.id
  });
  for (const l of db.all('SELECT * FROM quotation_lines WHERE parent_id = ?', q.id)) {
    const { id, parent_id, ...rest } = l;
    db.insert('so_lines', { ...rest, parent_id: soId });
  }
  db.update('quotations', q.id, { status: 'converted', version: q.version + 1 });
  return { goto: `#/r/sales_orders/${soId}` };
}

function confirmOrder(ctx, so) {
  expectStatus(so, 'draft');
  const c = db.get('SELECT credit_limit FROM customers WHERE id = ?', so.customer_id);
  if (c.credit_limit > 0) {
    const exposure =
      db.val('SELECT COALESCE(SUM(total - paid), 0) FROM invoices WHERE customer_id = ?', so.customer_id) +
      db.val("SELECT COALESCE(SUM(total), 0) FROM sales_orders WHERE customer_id = ? AND status IN('confirmed','allocated')", so.customer_id);
    if (exposure + so.total > c.credit_limit) throw conflict('This order takes the customer over their credit limit');
  }
  db.update('sales_orders', so.id, { status: 'confirmed', version: so.version + 1 });
  events.emit('sales_orders.confirmed', { id: so.id });
}

/** Reserves released finished-goods lots, earliest expiry first. All lines or nothing. */
function allocateOrder(ctx, so) {
  expectStatus(so, 'confirmed');
  const lines = db.all('SELECT l.*, i.name FROM so_lines l JOIN items i ON i.id = l.item_id WHERE parent_id = ?', so.id);
  const taken = new Map();
  for (const l of lines) {
    let need = l.qty;
    for (const lot of fefo(l.item_id, so.site_id)) {
      const free = round3(lot.qty - reservedFg(lot.id) - (taken.get(lot.id) || 0));
      const qty = Math.min(free, need);
      if (qty <= 0) continue;
      db.insert('allocations', { sales_order_id: so.id, lot_id: lot.id, qty });
      taken.set(lot.id, (taken.get(lot.id) || 0) + qty);
      need = round3(need - qty);
      if (!need) break;
    }
    if (need > 0) throw conflict(`Not enough released stock of ${l.name}: short by ${need}`);
  }
  db.update('sales_orders', so.id, { status: 'allocated', version: so.version + 1 });
}

/** Ships allocated lots, raises the GST invoice and books revenue and cost of goods. */
function dispatchOrder(ctx, so) {
  expectStatus(so, 'allocated');
  let cost = 0;
  for (const a of db.all('SELECT a.*, l.status, l.code, l.unit_cost, l.expires_on FROM allocations a JOIN lots l ON l.id = a.lot_id WHERE sales_order_id = ?', so.id)) {
    if (a.status !== 'available') throw conflict(`Lot ${a.code} is ${a.status}. Cancel the allocation and allocate again.`);
    if (a.expires_on && a.expires_on < today()) throw conflict(`Lot ${a.code} has expired`);
    move(ctx, a.lot_id, -a.qty, 'dispatch', 'sales_orders', so.id);
    cost += Math.round(a.qty * a.unit_cost);
  }
  const intra = db.val('SELECT state FROM customers WHERE id = ?', so.customer_id) === db.val('SELECT state FROM sites WHERE id = ?', so.site_id);
  const cgst = intra ? Math.floor(so.tax / 2) : 0;
  const number = nextNumber('INV');
  const id = db.insert('invoices', {
    number, sales_order_id: so.id, customer_id: so.customer_id, site_id: so.site_id, date: today(), due_date: addDays(today(), 30),
    subtotal: so.subtotal, cgst, sgst: intra ? so.tax - cgst : 0, igst: intra ? 0 : so.tax, total: so.total
  });
  db.update('sales_orders', so.id, { status: 'dispatched', version: so.version + 1 });
  post(ctx, { memo: `Invoice ${number}`, lines: [['1100', so.total, 0], ['4000', 0, so.subtotal], ['2100', 0, so.tax]], refType: 'invoices', refId: id, siteId: so.site_id });
  post(ctx, { memo: `Cost of goods ${number}`, lines: [['5000', cost, 0], ['1210', 0, cost]], refType: 'invoices', refId: id, siteId: so.site_id });
  events.emit('invoices.created', { id });
  return { goto: `#/r/invoices/${id}` };
}

function cancelOrder(ctx, so) {
  expectStatus(so, 'draft', 'confirmed', 'allocated');
  db.run('DELETE FROM allocations WHERE sales_order_id = ?', so.id);
  db.update('sales_orders', so.id, { status: 'cancelled', version: so.version + 1 });
}

/* ---------- production and quality ---------- */

function materialCheck(wo) {
  return db.all('SELECT b.component_id, b.qty_per_unit, i.name, i.uom, i.kind FROM bom_lines b JOIN items i ON i.id = b.component_id WHERE product_id = ?', wo.product_id)
    .map(b => {
      const need = round3(b.qty_per_unit * wo.qty_planned);
      const have = b.kind === 'utility' ? need : onHand(b.component_id, wo.site_id);
      return { ...b, need, have, short: Math.max(0, round3(need - have)) };
    });
}

function releaseWorkOrder(ctx, wo) {
  expectStatus(wo, 'planned');
  const check = materialCheck(wo);
  if (!check.length) throw bad('This product has no bill of materials');
  const short = check.filter(c => c.short > 0);
  if (short.length) throw conflict('Material short: ' + short.map(c => `${c.name} ${c.short} ${c.uom}`).join(', '));
  db.update('work_orders', wo.id, { status: 'released', version: wo.version + 1 });
  const link = `#/r/work_orders/${wo.id}`;
  // Shift supervisors at this plant accept and start it.
  const supervisors = usersWith('production.lines.control', { site_id: wo.site_id }).filter(id => id !== ctx.user.id && id !== wo.assignee_id);
  notify(supervisors, `Work order ${wo.number} released: accept and start`, link);
  if (wo.assignee_id) notify([wo.assignee_id], `Work order ${wo.number} released to you`, link);
}

/** Consumes components by lot (the basis of traceability) and puts output into quarantine. */
function completeWorkOrder(ctx, wo, { qty_good }) {
  expectStatus(wo, 'in_progress');
  const good = Number(qty_good);
  if (!(good > 0) || good > wo.qty_planned * 1.1) throw bad('Good quantity must be above 0 and no more than 110% of plan');
  let material = 0;
  for (const c of materialCheck({ ...wo, qty_planned: good })) {
    if (c.kind === 'utility') continue;
    let need = c.need;
    for (const lot of fefo(c.component_id, wo.site_id)) {
      const qty = Math.min(lot.qty, need);
      move(ctx, lot.id, -qty, 'consumption', 'work_orders', wo.id);
      material += Math.round(qty * lot.unit_cost);
      need = round3(need - qty);
      if (!need) break;
    }
    if (need > 0) throw conflict(`Material short: ${c.name} ${need} ${c.uom}`);
    reorderAlert(c.component_id, wo.site_id);
  }
  const line = db.get('SELECT code, conversion_cost FROM production_lines WHERE id = ?', wo.line_id);
  const conversion = Math.round(good * line.conversion_cost);
  const lotId = createLot(ctx, {
    code: `${line.code}-${today().slice(2).replaceAll('-', '')}-${wo.number.slice(-4)}`, itemId: wo.product_id, siteId: wo.site_id, qty: good,
    status: 'quarantine', unitCost: Math.round((material + conversion) / good), reason: 'production', refType: 'work_orders', refId: wo.id
  });
  db.update('work_orders', wo.id, { status: 'completed', qty_good: good, lot_id: lotId, completed_on: today(), version: wo.version + 1 });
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

function releaseLot(ctx, ins) {
  if (ins.result !== 'pass') throw conflict('Only an inspection with every check in specification can release a lot');
  const lot = db.get('SELECT * FROM lots WHERE id = ?', ins.lot_id);
  if (lot.status === 'blocked') throw conflict('The lot is blocked');
  db.run("UPDATE lots SET status = 'available' WHERE id = ?", lot.id);
  audit(ctx, 'lot_released', 'lots', lot.id, { inspection: ins.id });
  events.emit('lots.released', { id: lot.id });
}

function rejectLot(ctx, ins) {
  if (ins.result !== 'fail') throw conflict('Only a failed inspection can block a lot');
  db.run("UPDATE lots SET status = 'blocked' WHERE id = ?", ins.lot_id);
  const id = db.insert('deviations', { number: nextNumber('DV'), lot_id: ins.lot_id, site_id: ins.site_id, title: 'Out-of-specification result', due_date: addDays(today(), 7), owner_id: ctx.user.id });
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
      WHERE l.item_id = ? AND p.site_id = ? AND p.status IN('draft','approved','part_received')`, i.id, siteId);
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
    const lines = rows.map(r => {
      const amount = Math.round(r.suggest * r.std_cost);
      return { item_id: r.item_id, qty: r.suggest, unit_price: r.std_cost, gst_rate: r.gst_rate, amount, tax: Math.round(amount * r.gst_rate / 100) };
    });
    const subtotal = lines.reduce((s, l) => s + l.amount, 0);
    const tax = lines.reduce((s, l) => s + l.tax, 0);
    const number = nextNumber('PO');
    const id = db.insert('purchase_orders', {
      number, supplier_id: supplierId, site_id: siteId, date: today(), expected_date: addDays(today(), Math.max(...rows.map(r => r.lead_days))),
      subtotal, tax, total: subtotal + tax, notes: 'Created from material plan', created_by: ctx.user.id
    });
    for (const l of lines) db.insert('po_lines', { ...l, parent_id: id });
    audit(ctx, 'create', 'purchase_orders', id, { source: 'mrp' });
    made.push(number);
  }
  return made;
}

module.exports = {
  allocatePurchaseOrder,
  CHART, ensureChart, post, move, createLot, onHand, usersWith, covers, requestApproval, decide, whyNotDecide, track,
  expectStatus, acceptAllocation, rejectAllocation, submitPurchaseOrder, receivePurchaseOrder, pay, convertQuotation, confirmOrder, allocateOrder, dispatchOrder, cancelOrder,
  materialCheck, releaseWorkOrder, completeWorkOrder, evaluate, releaseLot, rejectLot, trace, buildPayroll, payPayroll, mrp, createSuggestedOrders
};
