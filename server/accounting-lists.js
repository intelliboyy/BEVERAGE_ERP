'use strict';
// The Accounting pages: one row shape for estimates, invoices, bills, income, expenses, recurring items, hours and payments,
// so every page shares the same table, filters and grid. Amounts are in the base currency.
const db = require('./db');
const fx = require('./fx');
const rbac = require('./rbac');
const accounting = require('./accounting');
const { bad, notFound, today } = require('./core');

const VIEW = 'finance.statements.view';
const WRITE = 'finance.payments.create';
const HISTORY_LIMIT = 200;
const ROW_LIMIT = 1000;
const major = v => Math.round(v || 0) / 100;
const share = (part, whole) => (whole ? Math.round(part / whole * 10000) / 100 : 0);
const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');

/** Tags of every record of one kind, read once. */
function tagsOf(entity) {
  const map = new Map();
  for (const r of db.all('SELECT r.entity_id, t.id, t.name, t.color FROM record_tags r JOIN tags t ON t.id = r.tag_id WHERE r.entity = ? ORDER BY t.name', entity)) {
    map.set(r.entity_id, [...(map.get(r.entity_id) || []), { id: r.id, name: r.name, color: r.color }]);
  }
  return id => map.get(id) || [];
}

const contact = (kind, id, name) => (name ? { kind, id, name } : null);
/** An unpaid document past its due date reads as overdue whatever its stored status. */
const dueStatus = (status, paid, total, due) => (['draft', 'void', 'mismatch'].includes(status) ? status : paid >= total && total > 0 ? 'paid' : due && due < today() ? 'overdue' : paid > 0 ? 'partial' : 'open');

function estimates(from, to) {
  const tags = tagsOf('quotations');
  return db.all(`SELECT q.*, c.name customer, s.currency, o.id order_id, o.number order_number, (SELECT COUNT(*) FROM quotation_lines l WHERE l.parent_id = q.id) items
    FROM quotations q JOIN customers c ON c.id = q.customer_id JOIN sites s ON s.id = q.site_id LEFT JOIN sales_orders o ON o.quotation_id = q.id WHERE q.date BETWEEN ? AND ? ORDER BY q.date DESC, q.id DESC LIMIT ${ROW_LIMIT}`, from, to).map(q => {
    const base = v => fx.toBase(v, fx.rate(q.currency)) / 100;
    const status = ['sent', 'viewed'].includes(q.status) && q.valid_until && q.valid_until < today() ? 'expired' : q.order_id ? 'converted' : q.status;
    return { id: q.id, entity: 'quotations', number: q.number, date: q.date, due_date: q.valid_until, value: base(q.total), net: base(q.subtotal), tax: base(q.tax), tax_pct: share(q.tax, q.subtotal), discount_pct: q.discount_pct, items: q.items,
      contact: contact('customer', q.customer_id, q.customer), order_id: q.order_id, order_number: q.order_number, status, tags: tags(q.id), href: `#/r/quotations/${q.id}` };
  });
}

function received(from, to) {
  const tags = tagsOf('request_quotes');
  return db.all(`SELECT q.*, s.name supplier, r.number request, r.qty, r.needed_by, r.status request_status, r.quote_id, r.sales_order_id, o.number order_number, i.name item, i.uom, i.std_cost
    FROM request_quotes q JOIN requests r ON r.id = q.request_id JOIN suppliers s ON s.id = q.supplier_id LEFT JOIN items i ON i.id = r.item_id LEFT JOIN sales_orders o ON o.id = r.sales_order_id
    WHERE substr(q.at, 1, 10) BETWEEN ? AND ? ORDER BY q.at DESC, q.id DESC LIMIT ${ROW_LIMIT}`, from, to).map(q => ({
    id: q.id, entity: 'request_quotes', number: `EQ-${String(q.id).padStart(5, '0')}`, date: q.at.slice(0, 10), due_date: q.needed_by, value: major(Math.round(q.unit_price * q.qty)), unit_price: major(q.unit_price), qty: q.qty, uom: q.uom, item: q.item, lead_days: q.lead_days,
    vs_standard_pct: q.std_cost ? share(q.unit_price - q.std_cost, q.std_cost) : null, request_id: q.request_id, request: q.request, contact: contact('supplier', q.supplier_id, q.supplier), order_id: q.sales_order_id, order_number: q.order_number, notes: q.note,
    status: q.quote_id === q.id ? 'accepted' : ['ordered', 'fulfilled', 'rejected', 'cancelled'].includes(q.request_status) ? 'rejected' : 'waiting', tags: tags(q.id), href: `#/r/requests/${q.request_id}` }));
}

const TYPE_LABEL = { hourly: 'Billable hours', bonus: 'Employee bonus', expense: 'Recharged expense', other: 'Service', order: 'Order', supplier: 'Supplier bill' };
const service = (row, tags, party) => ({ id: row.id, entity: 'service_invoices', number: row.number, type: row.type, type_label: TYPE_LABEL[row.type], date: row.date, due_date: row.due_date, value: major(row.total), net: major(row.subtotal), tax: major(row.tax), tax_pct: row.tax_rate, discount_pct: row.discount_pct,
  paid: major(row.paid), due: major(row.total - row.paid), paid_pct: share(row.paid, row.total), contact: party, order_id: row.sales_order_id, order_number: row.order_number, notes: row.notes, status: dueStatus(row.status, row.paid, row.total, row.due_date), tags: tags(row.id), href: `#/r/service_invoices/${row.id}` });
const serviceRows = (where, from, to) => db.all(`SELECT v.*, c.name customer, e.name employee, o.number order_number FROM service_invoices v LEFT JOIN customers c ON c.id = v.customer_id LEFT JOIN employees e ON e.id = v.employee_id LEFT JOIN sales_orders o ON o.id = v.sales_order_id
  WHERE ${where} AND v.date BETWEEN ? AND ? ORDER BY v.date DESC, v.id DESC LIMIT ${ROW_LIMIT}`, from, to);

function invoices(from, to) {
  const tags = tagsOf('invoices'), own = tagsOf('service_invoices');
  const orders = db.all(`SELECT v.*, c.name customer, o.number order_number FROM invoices v JOIN customers c ON c.id = v.customer_id JOIN sales_orders o ON o.id = v.sales_order_id WHERE v.date BETWEEN ? AND ? ORDER BY v.date DESC, v.id DESC LIMIT ${ROW_LIMIT}`, from, to).map(v => {
    const base = x => fx.toBase(x, v.fx_rate) / 100;
    return { id: v.id, entity: 'invoices', number: v.number, type: 'order', type_label: TYPE_LABEL.order, date: v.date, due_date: v.due_date, value: base(v.total), net: base(v.subtotal), tax: base(v.tax), excise: base(v.excise), tax_pct: share(v.tax, v.subtotal + (v.excise || 0)), discount_pct: 0,
      paid: base(v.paid), due: base(v.total - v.paid), paid_pct: share(v.paid, v.total), contact: contact('customer', v.customer_id, v.customer), order_id: v.sales_order_id, order_number: v.order_number, status: dueStatus(v.status, v.paid, v.total, v.due_date), tags: tags(v.id), href: `#/r/invoices/${v.id}` };
  });
  return [...orders, ...serviceRows("v.type <> 'bonus'", from, to).map(v => service(v, own, contact('customer', v.customer_id, v.customer)))].sort((a, b) => b.date.localeCompare(a.date));
}

/** What others bill us: supplier bills, and bonuses owed to employees. Payments belong to the purchase order, so they settle its bills oldest first. */
function bills(from, to) {
  const tags = tagsOf('supplier_bills'), own = tagsOf('service_invoices');
  const suppliers = db.all(`SELECT b.*, s.name supplier, p.number po, p.paid, p.received_value, (SELECT COALESCE(SUM(f.amount), 0) FROM supplier_bills f WHERE f.purchase_order_id = b.purchase_order_id AND f.id < b.id AND f.status = 'matched') billed_before, p.subtotal, p.tax, p.total, x.currency, (SELECT k.sales_order_id FROM order_links k WHERE k.entity = 'purchase_orders' AND k.entity_id = p.id LIMIT 1) order_id,
      (SELECT o.number FROM order_links k JOIN sales_orders o ON o.id = k.sales_order_id WHERE k.entity = 'purchase_orders' AND k.entity_id = p.id LIMIT 1) order_number
    FROM supplier_bills b JOIN suppliers s ON s.id = b.supplier_id JOIN purchase_orders p ON p.id = b.purchase_order_id JOIN sites x ON x.id = b.site_id WHERE b.date BETWEEN ? AND ? ORDER BY b.date DESC, b.id DESC LIMIT ${ROW_LIMIT}`, from, to).map(b => {
    const base = v => fx.toBase(v, fx.rate(b.currency)) / 100;
    const paid = Math.max(0, Math.min(b.paid - b.billed_before, b.amount));
    return { id: b.id, entity: 'supplier_bills', number: b.number, reference: b.bill_no, type: 'supplier', type_label: TYPE_LABEL.supplier, date: b.date, due_date: b.due_date, value: base(b.amount), tax: base(b.total ? Math.round(b.amount * b.tax / b.total) : 0), tax_pct: share(b.tax, b.subtotal), discount_pct: 0,
      paid: base(paid), due: base(b.amount - paid), paid_pct: share(paid, b.amount), contact: contact('supplier', b.supplier_id, b.supplier), purchase_order_id: b.purchase_order_id, purchase_order: b.po, order_id: b.order_id, order_number: b.order_number, notes: b.note,
      status: dueStatus(b.status, paid, b.amount, b.due_date), tags: tags(b.id), href: `#/r/supplier_bills/${b.id}` };
  });
  return [...suppliers, ...serviceRows("v.type = 'bonus'", from, to).map(v => service(v, own, contact('employee', v.employee_id, v.employee)))].sort((a, b) => b.date.localeCompare(a.date));
}

function income(from, to) {
  const tags = tagsOf('incomes');
  return db.all(`SELECT i.*, c.name customer, a.name category, o.number order_number, u.name recorded_by FROM incomes i JOIN accounts a ON a.id = i.account_id LEFT JOIN customers c ON c.id = i.customer_id LEFT JOIN sales_orders o ON o.id = i.sales_order_id LEFT JOIN users u ON u.id = i.created_by
    WHERE i.date BETWEEN ? AND ? ORDER BY i.date DESC, i.id DESC LIMIT ${ROW_LIMIT}`, from, to).map(i => ({ id: i.id, entity: 'incomes', number: i.number, date: i.date, value: major(i.amount), source: i.source, category: i.category, method: i.method, reference: i.reference, recorded_by: i.recorded_by, notes: i.notes,
    contact: contact('customer', i.customer_id, i.customer), order_id: i.sales_order_id, order_number: i.order_number, status: 'received', tags: tags(i.id), href: `#/r/incomes/${i.id}` }));
}

function recurring() {
  return db.all(`SELECT r.*, a.name category, s.name supplier, c.name customer FROM recurring_items r LEFT JOIN accounts a ON a.id = r.account_id LEFT JOIN suppliers s ON s.id = r.supplier_id LEFT JOIN customers c ON c.id = r.customer_id ORDER BY r.active DESC, r.next_date`).map(r => ({
    id: r.id, entity: 'recurring_items', number: r.name, type: r.kind, type_label: r.kind === 'expense' ? 'Expense' : 'Invoice', date: r.next_date, last_date: r.last_created, value: major(r.amount), frequency: r.frequency, monthly: major(r.amount * { weekly: 52 / 12, monthly: 1, quarterly: 1 / 3 }[r.frequency]), category: r.category || 'Service invoice',
    contact: r.supplier ? contact('supplier', r.supplier_id, r.supplier) : contact('customer', r.customer_id, r.customer), status: r.active ? 'active' : 'stopped', tags: [], href: `#/r/recurring_items/${r.id}` }));
}

function hours(from, to) {
  return db.all(`SELECT t.*, e.name employee, c.name customer, o.number order_number, v.number invoice FROM time_entries t JOIN employees e ON e.id = t.employee_id JOIN customers c ON c.id = t.customer_id LEFT JOIN sales_orders o ON o.id = t.sales_order_id LEFT JOIN service_invoices v ON v.id = t.invoice_id
    WHERE t.date BETWEEN ? AND ? ORDER BY t.date DESC, t.id DESC LIMIT ${ROW_LIMIT}`, from, to).map(t => ({ id: t.id, entity: 'time_entries', number: t.description, date: t.date, hours: t.hours, rate: major(t.rate), value: major(Math.round(t.hours * t.rate)), employee: t.employee, invoice_id: t.invoice_id, invoice: t.invoice,
    contact: contact('customer', t.customer_id, t.customer), order_id: t.sales_order_id, order_number: t.order_number, status: t.status, tags: [], href: `#/r/time_entries/${t.id}` }));
}

/** Every payment recorded against a document, in and out, and whether it came before the due date. */
function payments(from, to) {
  const tags = tagsOf('payments');
  return db.all(`SELECT p.*, u.name recorded_by, v.number invoice, v.fx_rate, v.due_date invoice_due, v.sales_order_id, o.number order_number, c.id customer_id, c.name customer, po.number po, s.id supplier_id, s.name supplier, x.currency,
      (SELECT MIN(b.due_date) FROM supplier_bills b WHERE b.purchase_order_id = p.purchase_order_id) bill_due, si.number service, si.due_date service_due, sc.id service_customer_id, sc.name service_customer, e.id employee_id, e.name employee
    FROM payments p JOIN sites x ON x.id = p.site_id LEFT JOIN users u ON u.id = p.created_by LEFT JOIN invoices v ON v.id = p.invoice_id LEFT JOIN sales_orders o ON o.id = v.sales_order_id LEFT JOIN customers c ON c.id = v.customer_id
    LEFT JOIN purchase_orders po ON po.id = p.purchase_order_id LEFT JOIN suppliers s ON s.id = po.supplier_id LEFT JOIN service_invoices si ON si.id = p.service_invoice_id LEFT JOIN customers sc ON sc.id = si.customer_id LEFT JOIN employees e ON e.id = si.employee_id
    WHERE p.date BETWEEN ? AND ? ORDER BY p.date DESC, p.id DESC LIMIT ${ROW_LIMIT}`, from, to).map(p => {
    const due = p.invoice_due || p.bill_due || p.service_due;
    return { id: p.id, entity: 'payments', number: p.number, document: p.invoice || p.po || p.service, document_href: p.invoice_id ? `#/r/invoices/${p.invoice_id}` : p.purchase_order_id ? `#/r/purchase_orders/${p.purchase_order_id}` : p.service_invoice_id ? `#/r/service_invoices/${p.service_invoice_id}` : null,
      date: p.date, due_date: due, direction: p.direction, value: fx.toBase(p.amount, p.service_invoice_id ? 1 : p.fx_rate ?? fx.rate(p.currency)) / 100, method: p.method || 'bank', reference: p.reference, notes: p.note, recorded_by: p.recorded_by,
      contact: contact('customer', p.customer_id, p.customer) || contact('supplier', p.supplier_id, p.supplier) || contact('customer', p.service_customer_id, p.service_customer) || contact('employee', p.employee_id, p.employee),
      order_id: p.sales_order_id, order_number: p.order_number, status: due && p.date > due ? 'late' : 'on_time', tags: tags(p.id), href: `#/r/payments/${p.id}` };
  });
}

/** Freight for incoming goods: what the plant approved, and what Finance has deducted. */
function freight(from, to) {
  const tags = tagsOf('expenses');
  return db.all(`${accounting.EXPENSE_SELECT} WHERE t.kind = 'inbound_freight' AND t.date BETWEEN ? AND ? ORDER BY t.status = 'paid', t.date DESC, t.id DESC LIMIT ${ROW_LIMIT}`, from, to).map(t => ({ ...accounting.expenseRow(t), entity: 'expenses', net: major(t.amount), value: major(t.amount + t.tax), difference: major(t.amount + t.tax - (t.estimate ?? 0)),
    contact: contact('supplier', t.supplier_id, t.supplier), approved_by: t.added_by, status: t.status === 'paid' ? 'deducted' : t.status === 'approved' ? 'to_deduct' : t.status, tags: tags(t.id), href: `#/r/expenses/${t.id}` }));
}

const KINDS = { freight: ['Procurement freight', freight, ['expenses']], estimates: ['Estimates', estimates, ['quotations']], received: ['Estimates received', received, ['requests']], invoices: ['Invoices', invoices, ['invoices', 'service_invoices']], bills: ['Invoices received', bills, ['supplier_bills', 'service_invoices']],
  income: ['Income', income, ['incomes']], recurring: ['Recurring expenses', recurring, ['recurring_items']], hours: ['Billable hours', hours, ['time_entries']], payments: ['Payments', payments, ['payments', 'invoices', 'purchase_orders', 'service_invoices']] };
const kindOf = key => { if (!Object.hasOwn(KINDS, key)) throw notFound('Unknown page'); return KINDS[key]; };

function list(ctx, key, query = {}) {
  const from = isDay(query.from) ? query.from : '0000-01-01', to = isDay(query.to) ? query.to : '9999-12-31';
  // Everyone signed in may open Expenses; accounting.js decides which rows they see.
  if (key === 'expenses') {
    const tags = tagsOf('expenses');
    const out = accounting.expenses(ctx, { from: isDay(query.from) ? from : '', to: isDay(query.to) ? to : '', review: query.review });
    return { kind: key, label: 'Expenses', currency: fx.base(), ...out, rows: out.rows.map(r => ({ ...r, entity: 'expenses', value: r.amount, contact: r.supplier ? contact('supplier', r.supplier_id, r.supplier) : null, status: r.review === 'approved' && r.status === 'paid' ? 'paid' : r.review, tags: tags(r.id), href: `#/r/expenses/${r.id}` })), can_add: true };
  }
  const [label, run] = kindOf(key);
  rbac.requireOrg(ctx.user, VIEW);
  const rows = run(from, to);
  const add = pick => Math.round(rows.filter(r => r.status !== 'void').reduce((s, r) => s + (pick(r) || 0), 0) * 100) / 100;
  return { kind: key, label, currency: fx.base(), rows, totals: { count: rows.length, value: add(r => r.value), paid: add(r => r.paid), due: add(r => r.due), in: add(r => r.direction === 'in' && r.value), out: add(r => r.direction === 'out' && r.value), monthly: add(r => r.monthly) }, can_add: rbac.can(ctx.user, WRITE) };
}

/** Who did what on the records of one page, newest first. */
function history(ctx, key) {
  rbac.requireOrg(ctx.user, VIEW);
  const tables = key === 'expenses' ? ['expenses'] : kindOf(key)[2];
  const names = { quotations: 'number', requests: 'number', invoices: 'number', service_invoices: 'number', supplier_bills: 'number', incomes: 'number', recurring_items: 'name', time_entries: 'description', payments: 'number', purchase_orders: 'number', expenses: 'number' };
  return db.all(`SELECT l.id, l.at, l.action, l.entity, l.entity_id, u.name user FROM audit_log l LEFT JOIN users u ON u.id = l.user_id WHERE l.entity IN (${tables.map(() => '?').join(',')}) AND l.entity_id IS NOT NULL ORDER BY l.at DESC, l.id DESC LIMIT ${HISTORY_LIMIT}`, ...tables)
    .map(r => ({ id: r.id, at: r.at, user: r.user || 'System', action: r.action, number: db.val(`SELECT ${names[r.entity]} FROM ${r.entity} WHERE id = ?`, r.entity_id) || `#${r.entity_id}`, href: `#/r/${r.entity}/${r.entity_id}` }));
}

const TAGGED = { quotations: 1, request_quotes: 1, invoices: 1, service_invoices: 1, supplier_bills: 1, incomes: 1, payments: 1, expenses: 1 };
function setTags(ctx, entity, id, body = {}) {
  if (!Object.hasOwn(TAGGED, entity)) throw notFound('These records have no tags');
  const row = db.get(`SELECT * FROM ${entity} WHERE id = ?`, Number(id));
  if (!row) throw notFound();
  if (!(entity === 'expenses' && row.created_by === ctx.user.id)) rbac.require(ctx.user, WRITE);
  const wanted = [...new Set((Array.isArray(body.tags) ? body.tags : []).map(Number))];
  if (wanted.length > 8 || wanted.some(t => !db.get('SELECT 1 FROM tags WHERE id = ?', t))) throw bad('Choose up to 8 tags from the list');
  return db.tx(() => {
    db.run('DELETE FROM record_tags WHERE entity = ? AND entity_id = ?', entity, row.id);
    for (const t of wanted) db.insert('record_tags', { tag_id: t, entity, entity_id: row.id });
    require('./core').audit(ctx, 'tag', entity, row.id);
    return { id: row.id, tags: tagsOf(entity)(row.id) };
  });
}

/** What the Record payment and Create forms offer. */
function options(ctx) {
  rbac.requireOrg(ctx.user, VIEW);
  const unpaid = [...invoices('0000-01-01', '9999-12-31'), ...bills('0000-01-01', '9999-12-31')].filter(r => ['open', 'partial', 'overdue'].includes(r.status) && r.due > 0)
    // A purchase order is paid as a whole, so it is offered once even when the supplier sent several bills.
    .filter((r, i, all) => r.entity !== 'supplier_bills' || all.findIndex(x => x.entity === r.entity && x.purchase_order_id === r.purchase_order_id) === i);
  return { currency: fx.base(), today: today(), methods: accounting.METHODS, tags: db.all('SELECT id, name, color FROM tags ORDER BY name'),
    open: unpaid.map(r => ({ entity: r.entity === 'supplier_bills' ? 'purchase_orders' : r.entity, id: r.entity === 'supplier_bills' ? r.purchase_order_id : r.id, number: r.number, direction: ['supplier', 'bonus'].includes(r.type) ? 'out' : 'in', type_label: r.type_label, contact: r.contact, order_number: r.order_number, date: r.date, due_date: r.due_date, value: r.value, due: r.due })) };
}

module.exports = { list, history, setTags, options };
