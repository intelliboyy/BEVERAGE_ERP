'use strict';
// Accounting outside the order flow: expenses anyone adds, other income, invoices for hours, bonuses and recharges, recurring items.
// Everything here runs inside db.tx() and posts to the same ledger as the orders.
const db = require('./db');
const crud = require('./crud');
const domain = require('./domain');
const rbac = require('./rbac');
const stages = require('./stages');
const { bad, conflict, notFound, nextNumber, today, addDays, audit } = require('./core');

const VAT_RATE = 16;
const DUE_DAYS = 30;
/* Posted by the system from stock, payroll and bonus invoices, so nobody picks them by hand. */
const SYSTEM_EXPENSES = ['5000', '5100', '5150', '5650', '5900'];
const PAID_FROM = ['company', 'own_money'];
const TAX_TYPES = ['deductible', 'not_deductible', 'billable'];
const METHODS = ['bank', 'mobile money', 'cash', 'cheque', 'card'];
const STAGE_KEYS = [...stages.KEYS, 'general'];

const usable = `a.type = 'expense' AND a.code NOT IN (${SYSTEM_EXPENSES.map(c => `'${c}'`).join(',')})`;
const accountId = code => db.val('SELECT id FROM accounts WHERE code = ?', code);
const minor = value => Math.round(Number(value) * 100);
const vatAccount = siteId => (db.val('SELECT country FROM sites WHERE id = ?', siteId) === 'CD' ? '2120' : '2110');

/* ---------- expenses ---------- */

const visible = (ctx, key, id) => crud.find(ctx, crud.resource(key), id);

function text(value, label, max, required) {
  const s = String(value ?? '').trim();
  if (required && !s) throw bad(`${label} is required`);
  if (s.length > max) throw bad(`${label} is too long`);
  return s || null;
}

function pastDate(value) {
  const date = value || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || addDays(date, 0) !== date || date > today()) throw bad('Choose a date up to today');
  return date;
}

/** Anyone signed in adds an expense. It is saved and shown at once; Finance reviews it afterwards and only then does it reach the ledger. */
function addExpense(ctx, body = {}, findOrder) {
  const amount = minor(body.amount);
  if (!(amount > 0) || !Number.isSafeInteger(amount) || amount > 1e13) throw bad('Enter an amount above zero');
  const description = text(body.description, 'Description', 250, true);
  const account = db.get(`SELECT a.id FROM accounts a WHERE a.id = ? AND ${usable}`, Number(body.account_id));
  if (!account) throw bad('Choose a category');
  const stage = body.stage ? String(body.stage) : 'general';
  if (!STAGE_KEYS.includes(stage)) throw bad('Unknown step');
  const paidFrom = body.paid_from || 'company';
  if (!PAID_FROM.includes(paidFrom)) throw bad('Say who paid');
  const taxType = body.tax_type || 'deductible';
  if (!TAX_TYPES.includes(taxType)) throw bad('Choose how the expense is taxed');
  const date = pastDate(body.date);
  const customer = body.customer_id ? Number(body.customer_id) : null;
  if (customer && !db.get('SELECT 1 FROM customers WHERE id = ?', customer)) throw bad('Choose a customer');
  if (taxType === 'billable' && !customer) throw bad('Choose the customer to bill');
  const employee = body.employee_id ? Number(body.employee_id) : db.val('SELECT id FROM employees WHERE user_id = ?', ctx.user.id) ?? null;
  if (body.employee_id && !db.get('SELECT 1 FROM employees WHERE id = ?', employee)) throw bad('Choose an employee');
  const supplier = body.supplier_id ? Number(body.supplier_id) : null;
  if (supplier && !db.get('SELECT 1 FROM suppliers WHERE id = ?', supplier)) throw bad('Choose a supplier');
  return db.tx(() => {
    const order = body.sales_order_id ? findOrder(ctx, body.sales_order_id) : null;
    const po = body.purchase_order_id ? visible(ctx, 'purchase_orders', body.purchase_order_id) : null;
    const site = order?.site_id ?? po?.site_id ?? ctx.user.site_id ?? db.val('SELECT id FROM sites ORDER BY id LIMIT 1');
    const number = nextNumber('EX');
    const id = db.insert('expenses', { number, date, account_id: account.id, amount, description, site_id: site, department_id: ctx.user.department_id ?? null, created_by: ctx.user.id,
      sales_order_id: order?.id ?? null, stage, supplier_id: supplier, purchase_order_id: po?.id ?? null, paid_from: paidFrom,
      tax_type: taxType, customer_id: customer, employee_id: employee, notes: text(body.notes, 'Notes', 500) });
    audit(ctx, 'create', 'expenses', id, order ? { order: order.id, stage } : { stage });
    domain.requestApproval(ctx, 'expenses', db.get('SELECT * FROM expenses WHERE id = ?', id), `Expense ${number}: ${description}`, amount);
    return { id, number, status: db.val('SELECT status FROM expenses WHERE id = ?', id) };
  });
}

/** What the Add expense form offers this user. */
function expenseOptions(ctx) {
  const orders = rbac.can(ctx.user, 'sales.sales_orders.view')
    ? crud.list(ctx, 'sales_orders', { size: 100 }).rows.map(o => ({ id: o.id, number: o.number, customer: o._labels?.customer_id || '', status: o.status })) : [];
  return {
    categories: db.all(`SELECT a.id, a.code, a.name FROM accounts a WHERE ${usable} ORDER BY a.name`),
    stages: [...stages.STAGES, { key: 'general', label: 'Not part of an order' }],
    suppliers: db.all('SELECT id, name FROM suppliers ORDER BY name'), orders, today: today(),
    // Names only: whoever adds the expense may say who spent it and which customer it is for.
    employees: db.all('SELECT id, name FROM employees WHERE active = 1 ORDER BY name'), me: db.val('SELECT id FROM employees WHERE user_id = ?', ctx.user.id) ?? null,
    customers: orders.length || rbac.can(ctx.user, 'sales.customers.view') ? db.all('SELECT id, name FROM customers ORDER BY name') : []
  };
}

const EXPENSE_SELECT = `SELECT t.*, a.name category, a.code, o.number order_number, s.name supplier, u.name added_by, x.name plant, m.name employee, y.name customer, z.number purchase_order, w.number recharge,
  (SELECT p.note FROM approvals p WHERE p.entity = 'expenses' AND p.entity_id = t.id AND p.status <> 'pending' ORDER BY p.id DESC LIMIT 1) review_note,
  (SELECT p.id FROM approvals p WHERE p.entity = 'expenses' AND p.entity_id = t.id AND p.status = 'pending' ORDER BY p.id DESC LIMIT 1) approval_id
  FROM expenses t JOIN accounts a ON a.id = t.account_id LEFT JOIN sales_orders o ON o.id = t.sales_order_id LEFT JOIN suppliers s ON s.id = t.supplier_id
  LEFT JOIN users u ON u.id = t.created_by JOIN sites x ON x.id = t.site_id
  LEFT JOIN employees m ON m.id = t.employee_id LEFT JOIN customers y ON y.id = t.customer_id LEFT JOIN purchase_orders z ON z.id = t.purchase_order_id LEFT JOIN service_invoices w ON w.id = t.service_invoice_id`;
const reviewOf = status => (['approved', 'paid'].includes(status) ? 'approved' : status === 'rejected' ? 'rejected' : ['draft', 'cancelled'].includes(status) ? status : 'waiting');
const stageLabel = key => stages.STAGES.find(s => s.key === key)?.label || (key === 'general' || !key ? 'General' : key);
const expenseRow = r => ({ id: r.id, number: r.number, date: r.date, category: r.category, description: r.description, amount: r.amount / 100, status: r.status, review: reviewOf(r.status),
  stage: r.stage || 'general', stage_label: stageLabel(r.stage), order_id: r.sales_order_id, order_number: r.order_number, supplier: r.supplier, added_by: r.added_by, plant: r.plant, paid_from: r.paid_from,
  kind: r.kind || 'expense', tax: r.tax / 100, estimate: r.estimate == null ? null : r.estimate / 100, breakdown: r.breakdown ? JSON.parse(r.breakdown) : [], review_note: r.review_note, approval_id: r.approval_id, supplier_id: r.supplier_id, employee: r.employee || r.added_by, customer: r.customer, notes: r.notes, tax_type: r.tax_type,
  purchase_order_id: r.purchase_order_id, purchase_order: r.purchase_order, recharge_id: r.service_invoice_id, recharge: r.recharge });

/** Expenses the user may see: everything for Finance, the plant for a plant manager, their own for everyone else. */
function expenses(ctx, query = {}) {
  const w = rbac.scopeWhere(ctx.user, 'finance.expenses.view', crud.resource('expenses').shape);
  const where = [`(${w.sql} OR t.created_by = ?)`];
  const params = [...w.params, ctx.user.id];
  for (const [key, column] of [['order', 't.sales_order_id'], ['category', 't.account_id'], ['stage', "COALESCE(t.stage, 'general')"]]) {
    if (query[key]) { where.push(`${column} = ?`); params.push(query[key]); }
  }
  if (query.from) { where.push('t.date >= ?'); params.push(query.from); }
  if (query.to) { where.push('t.date <= ?'); params.push(query.to); }
  const rows = db.all(`${EXPENSE_SELECT} WHERE ${where.join(' AND ')} ORDER BY t.date DESC, t.id DESC LIMIT 1000`, ...params).map(expenseRow)
    .filter(r => !query.review || r.review === query.review);
  const group = pick => Object.entries(Object.groupBy(rows.filter(r => !['rejected', 'cancelled'].includes(r.review)), pick)).map(([label, list]) => ({ label, value: list.reduce((s, r) => s + r.amount, 0), count: list.length })).sort((a, b) => b.value - a.value);
  const total = review => rows.filter(r => r.review === review).reduce((s, r) => s + r.amount, 0);
  return { scope: w.sql === '1' ? 'all' : w.sql === '0' ? 'own' : 'plant', can_review: rbac.can(ctx.user, 'finance.expenses.approve'), rows,
    totals: { count: rows.length, waiting: total('waiting'), waiting_count: rows.filter(r => r.review === 'waiting').length, approved: total('approved'), rejected: total('rejected') },
    by_category: group(r => r.category), by_stage: group(r => r.stage_label), by_person: group(r => r.added_by || 'System') };
}

function reviewExpense(ctx, id, body = {}) {
  const approval = db.get("SELECT id FROM approvals WHERE entity = 'expenses' AND entity_id = ? AND status = 'pending' ORDER BY id DESC", Number(id));
  if (!approval) throw notFound('That expense is not waiting for a review');
  const note = text(body.note, 'Note', 500, body.decision === 'rejected');
  return db.tx(() => { domain.decide(ctx, approval.id, body.decision, note); return { id: Number(id) }; });
}

/* ---------- other income ---------- */

function checkIncome(data) {
  const account = db.get('SELECT code, type FROM accounts WHERE id = ?', data.account_id);
  if (account.type !== 'income' || ['4000', '4100', '4200'].includes(account.code)) throw bad('Choose Service income or Other income');
}

function postIncome(ctx, id) {
  const row = db.get('SELECT * FROM incomes WHERE id = ?', id);
  domain.post(ctx, { memo: `Income ${row.number}: ${row.source}`, date: row.date, refType: 'incomes', refId: id, siteId: row.site_id, lines: [['1000', row.amount, 0], [row.account_id, 0, row.amount]] });
}

/* ---------- invoices for hours, bonuses and recharges ---------- */

function priceInvoice(data, lines, before) {
  const m = { ...before, ...data };
  if (m.type === 'bonus' ? !m.employee_id : !m.customer_id) throw bad(m.type === 'bonus' ? 'Choose the employee' : 'Choose the customer');
  if (m.type === 'bonus') { data.customer_id = null; data.tax_rate = 0; m.tax_rate = 0; } else data.employee_id = null;
  if (m.due_date && m.due_date < m.date) throw bad('The due date is before the invoice date');
  if (!m.due_date) data.due_date = addDays(m.date || today(), m.type === 'bonus' ? 7 : DUE_DAYS);
  const rows = lines || db.all('SELECT * FROM service_invoice_lines WHERE parent_id = ?', before.id);
  for (const l of rows) l.amount = Math.round(l.qty * l.unit_price);
  data.subtotal = Math.round(rows.reduce((s, l) => s + l.amount, 0) * (1 - (m.discount_pct || 0) / 100));
  data.tax = Math.round(data.subtotal * (m.tax_rate || 0) / 100);
  data.total = data.subtotal + data.tax;
}

const postings = row => (row.type === 'bonus'
  ? [['5150', row.total, 0], ['2200', 0, row.total]]
  : [['1100', row.total, 0], ['4300', 0, row.subtotal], [vatAccount(row.site_id), 0, row.tax]]);
const post = (ctx, row, memo, lines, date = today()) => domain.post(ctx, { memo: `${memo} ${row.number}`, date, refType: 'service_invoices', refId: row.id, siteId: row.site_id, lines });

function issue(ctx, row) {
  if (!row.total) throw conflict('Add an amount first');
  post(ctx, row, row.type === 'bonus' ? 'Bonus' : 'Service invoice', postings(row), row.date);
  db.update('service_invoices', row.id, { status: 'sent', version: row.version + 1 });
}

/** A customer payment is posted like any other payment; a bonus paid out keeps its own reference, so salaries and bonuses stay apart from supplier payments. */
function settle(ctx, row, input) {
  const amount = minor(input.amount);
  if (!(amount > 0) || amount > row.total - row.paid) throw bad(`Amount must be between 0.01 and ${((row.total - row.paid) / 100).toFixed(2)}`);
  const bonus = row.type === 'bonus', date = pastDate(input.date);
  const number = nextNumber(bonus ? 'PAY' : 'RCT');
  const paymentId = db.insert('payments', { number, direction: bonus ? 'out' : 'in', service_invoice_id: row.id, site_id: row.site_id, date, amount, method: input.method || 'bank', reference: input.reference ?? null, note: input.note ?? null, created_by: ctx.user.id });
  if (bonus) post(ctx, row, 'Bonus payment', [['2200', amount, 0], ['1000', 0, amount]], date);
  else domain.post(ctx, { memo: `${number} against ${row.number}`, date, refType: 'payments', refId: paymentId, siteId: row.site_id, lines: [['1000', amount, 0], ['1100', 0, amount]] });
  db.update('service_invoices', row.id, { paid: row.paid + amount, status: row.paid + amount >= row.total ? 'paid' : 'partial', version: row.version + 1 });
  return { id: row.id, payment_id: paymentId };
}

/** The Record payment form: one entry point for customer invoices, service invoices, bonuses and suppliers. */
function recordPayment(ctx, body = {}) {
  rbac.require(ctx.user, 'finance.payments.create');
  const entity = String(body.entity || '');
  if (!['invoices', 'service_invoices', 'purchase_orders'].includes(entity)) throw bad('Choose an invoice');
  const method = body.method || 'bank';
  if (!METHODS.includes(method)) throw bad('Choose a payment method');
  const input = { amount: body.amount, method, date: pastDate(body.date), note: text(body.note, 'Note', 500), reference: text(body.reference, 'Reference', 80) };
  return db.tx(() => {
    const row = visible(ctx, entity, body.id);
    if (input.date < row.date) throw bad('The payment date is before the document date');
    if (entity !== 'purchase_orders' && ['draft', 'void', 'paid'].includes(row.status)) throw conflict('This invoice is not waiting for a payment');
    const out = entity === 'invoices' ? { payment_id: domain.pay(ctx, { ...input, direction: 'in', doc: row }) } : entity === 'purchase_orders' ? require('./bills').paySupplier(ctx, row, input) : settle(ctx, row, input);
    audit(ctx, 'create', 'payments', out.payment_id, { entity, id: row.id });
    audit(ctx, 'payment', entity, row.id);
    if (Array.isArray(body.tags) && body.tags.length) require('./accounting-lists').setTags(ctx, 'payments', out.payment_id, { tags: body.tags });
    return { id: out.payment_id, warning: out.warning };
  });
}

/** Voiding an issued invoice reverses it, and frees the hours and expenses it billed. */
function voidInvoice(ctx, row) {
  if (row.status === 'sent') post(ctx, row, 'Void', postings(row).map(([a, d, c]) => [a, c, d]));
  db.run("UPDATE time_entries SET status = 'open', invoice_id = NULL, version = version + 1 WHERE invoice_id = ?", row.id);
  db.run('UPDATE expenses SET service_invoice_id = NULL WHERE service_invoice_id = ?', row.id);
  db.update('service_invoices', row.id, { status: 'void', version: row.version + 1 });
}

function draft(ctx, { type, customer_id, sales_order_id = null, site_id, notes = null, lines }) {
  const data = { type, customer_id, date: today(), tax_rate: VAT_RATE, notes };
  priceInvoice(data, lines);
  const number = nextNumber('SI');
  const id = db.insert('service_invoices', { number, ...data, sales_order_id, site_id, created_by: ctx.user?.id ?? null });
  for (const l of lines) db.insert('service_invoice_lines', { ...l, parent_id: id });
  audit(ctx, 'create', 'service_invoices', id, { type });
  return { id, number, goto: `#/r/service_invoices/${id}` };
}

/** One draft invoice for every open hour of a customer at one plant. */
function billHours(ctx, body = {}) {
  rbac.require(ctx.user, 'finance.payments.create');
  return db.tx(() => {
    const customer = Number(body.customer_id);
    const entries = db.all(`SELECT t.*, e.name employee FROM time_entries t JOIN employees e ON e.id = t.employee_id WHERE t.status = 'open' AND t.customer_id = ? ORDER BY t.date, t.id`, customer);
    if (!entries.length) throw conflict('This customer has no hours waiting to be billed');
    const site = entries[0].site_id;
    const chosen = entries.filter(e => e.site_id === site);
    const out = draft(ctx, { type: 'hourly', customer_id: customer, site_id: site, sales_order_id: new Set(chosen.map(e => e.sales_order_id)).size === 1 ? chosen[0].sales_order_id : null,
      lines: chosen.map(e => ({ description: `${e.date} ${e.employee}: ${e.description}`.slice(0, 250), qty: e.hours, unit_price: e.rate })) });
    for (const e of chosen) {
      db.update('time_entries', e.id, { status: 'billed', invoice_id: out.id, version: e.version + 1 });
      audit(ctx, 'billed', 'time_entries', e.id, { invoice: out.id });
    }
    return { ...out, hours: chosen.reduce((s, e) => s + e.hours, 0) };
  });
}

function recharge(ctx, row, input) {
  const out = draft(ctx, { type: 'expense', customer_id: Number(input.customer_id), site_id: row.site_id, sales_order_id: row.sales_order_id, notes: `Recharge of ${row.number}`,
    lines: [{ description: row.description, qty: 1, unit_price: row.amount }] });
  db.update('expenses', row.id, { service_invoice_id: out.id, customer_id: Number(input.customer_id), version: row.version + 1 });
  return { id: row.id, goto: out.goto };
}

/* ---------- recurring ---------- */

function checkRecurring(data, before) {
  const m = { ...before, ...data };
  if (m.kind === 'invoice' && !m.customer_id) throw bad('Choose the customer');
  if (m.kind === 'expense' && !db.get(`SELECT 1 FROM accounts a WHERE a.id = ? AND ${usable}`, m.account_id)) throw bad('Choose an expense category');
}

function after(date, frequency) {
  if (frequency === 'weekly') return addDays(date, 7);
  const [y, m, d] = date.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + (frequency === 'quarterly' ? 3 : 1), 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.toISOString().slice(0, 8)}${String(Math.min(d, last)).padStart(2, '0')}`;
}

function runRecurring(ctx, row) {
  let out;
  if (row.kind === 'invoice') out = draft(ctx, { type: 'other', customer_id: row.customer_id, site_id: row.site_id, notes: `Recurring: ${row.name}`, lines: [{ description: row.name, qty: 1, unit_price: row.amount }] });
  else {
    const number = nextNumber('EX');
    const id = db.insert('expenses', { number, date: today(), account_id: row.account_id, amount: row.amount, description: row.name, site_id: row.site_id, supplier_id: row.supplier_id, stage: 'general', created_by: row.created_by ?? ctx.user.id });
    audit(ctx, 'create', 'expenses', id, { recurring: row.id });
    domain.requestApproval(ctx, 'expenses', db.get('SELECT * FROM expenses WHERE id = ?', id), `Expense ${number}: ${row.name}`, row.amount);
    out = { id, goto: `#/r/expenses/${id}` };
  }
  db.update('recurring_items', row.id, { last_created: today(), next_date: after(row.next_date, row.frequency), version: row.version + 1 });
  audit(ctx, 'run', 'recurring_items', row.id);
  return { id: row.id, goto: out.goto };
}

/** Daily: whatever has come due is created once, for the person who set it up. */
function runDue() {
  let made = 0;
  for (const row of db.all('SELECT * FROM recurring_items WHERE active = 1 AND next_date <= ? AND created_by IS NOT NULL', today())) {
    // One item that cannot be created must not hold up the others.
    try {
      db.tx(() => runRecurring({ user: rbac.load(db.get('SELECT * FROM users WHERE id = ?', row.created_by)) }, row));
      made++;
    } catch (e) { console.error(`Recurring item ${row.id} was not created`, e); }
  }
  return made;
}

module.exports = { METHODS, recordPayment, STAGE_KEYS, stageLabel, accountId, addExpense, expenseOptions, expenses, expenseRow, EXPENSE_SELECT, reviewExpense, checkIncome, postIncome, priceInvoice, issue, settle, voidInvoice,
  billHours, recharge, checkRecurring, runRecurring, runDue, after };
