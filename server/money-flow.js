'use strict';
// How money moves through one order, phase by phase, and the same figures for every order in a list.
// Built from the records and costs.js only; nothing here is typed in or stored.
const db = require('./db');
const fx = require('./fx');
const rbac = require('./rbac');
const domain = require('./domain');
const costs = require('./costs');
const accounting = require('./accounting');

const PHASES = [['estimate', 'Estimate'], ['budget', 'Material budget'], ['purchase', 'Purchasing'], ['production', 'Production'], ['delivery', 'Delivery'], ['invoice', 'Invoice'], ['payment', 'Payment'], ['profit', 'Profit']];
/* The twelve order steps, as money phases. */
const PHASE_OF = { order: 'estimate', recommendation: 'estimate', assignment: 'estimate', materials: 'budget', budget: 'budget', purchasing: 'purchase', incoming: 'purchase',
  production: 'production', laboratory: 'production', dispatch: 'delivery', billing: 'invoice', review: 'profit', general: 'profit' };
const major = v => (v == null ? null : Math.round(v) / 100);
const cents = v => Math.round(v * 100) / 100;

const linked = (entity, id) => `(SELECT entity_id FROM order_links WHERE entity = '${entity}' AND sales_order_id = ${Number(id)})`;

/** Approved, ordered, received, billed, paid and what is left of the material budget. */
function budgetTrack(so, rate) {
  const base = v => fx.toBase(v, rate);
  const requests = db.all(`SELECT r.*, i.name item, i.gst_rate FROM requests r LEFT JOIN items i ON i.id = r.item_id WHERE r.type = 'material' AND r.status NOT IN ('cancelled') AND (r.sales_order_id = ? OR r.id IN ${linked('requests', so.id)}) ORDER BY r.id`, so.id);
  const orders = db.all(`SELECT p.*, s.name supplier, (SELECT COALESCE(SUM(b.amount), 0) FROM supplier_bills b WHERE b.purchase_order_id = p.id) billed
    FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id WHERE p.id IN ${linked('purchase_orders', so.id)} AND p.status NOT IN ('cancelled', 'rejected') ORDER BY p.id`);
  const total = (rows, key) => rows.reduce((s, r) => s + base(r[key]), 0);
  const approved = total(requests.filter(r => ['approved', 'ordered', 'fulfilled'].includes(r.status)), 'amount');
  // Requests are budgeted before tax, so orders are compared before tax too.
  const ordered = total(orders, 'subtotal');
  const track = { requested: total(requests.filter(r => r.status !== 'rejected'), 'amount'), approved, ordered, ordered_with_tax: total(orders, 'total'), received: total(orders, 'received_value'), billed: total(orders, 'billed'), paid: total(orders, 'paid') };
  return { requests, orders, track: { ...Object.fromEntries(Object.entries(track).map(([k, v]) => [k, major(v)])), left: major(approved - ordered),
    used_pct: approved ? Math.round(ordered / approved * 1000) / 10 : null, over: approved > 0 && ordered > approved } };
}

/** Every payment that belongs to the order, oldest first, with the running balance. */
function cashMoves(so, invoice, orders, expenses) {
  const moves = [];
  if (invoice) for (const p of db.all('SELECT * FROM payments WHERE invoice_id = ?', invoice.id)) moves.push({ date: p.date, label: `Customer payment ${p.number}`, in: fx.toBase(p.amount, invoice.fx_rate), out: 0, href: `#/r/payments/${p.id}` });
  for (const o of orders) for (const p of db.all('SELECT p.*, s.currency FROM payments p JOIN sites s ON s.id = p.site_id WHERE p.purchase_order_id = ?', o.id)) moves.push({ date: p.date, label: `${o.supplier} ${p.number}`, in: 0, out: fx.toBase(p.amount, fx.rate(p.currency)), href: `#/r/payments/${p.id}` });
  for (const e of expenses.filter(x => x.status === 'paid')) moves.push({ date: e.date, label: `${e.category} ${e.number}`, in: 0, out: e.amount + (e.tax || 0), href: `#/r/expenses/${e.id}` });
  for (const i of db.all('SELECT * FROM incomes WHERE sales_order_id = ?', so.id)) moves.push({ date: i.date, label: `${i.source} ${i.number}`, in: i.amount, out: 0, href: `#/r/incomes/${i.id}` });
  let balance = 0;
  return moves.sort((a, b) => a.date.localeCompare(b.date)).map(m => { balance += m.in - m.out; return { ...m, in: major(m.in), out: major(m.out), balance: major(balance) }; });
}

const orderExpenses = id => db.all(`${accounting.EXPENSE_SELECT} WHERE (t.sales_order_id = ? OR t.id IN (SELECT freight_expense_id FROM dispatches WHERE sales_order_id = ?)) ORDER BY t.date, t.id`, id, id);

/** Money of one order. People without cost access see the material budget, purchases and expenses, never the price or the profit. */
function order(ctx, so) {
  const full = domain.covers(ctx.user, 'inventory.cost.view', so) && rbac.can(ctx.user, 'sales.sales_orders.view');
  const buying = domain.covers(ctx.user, 'procurement.purchase_orders.view', so);
  const rate = fx.rate(db.val('SELECT currency FROM sites WHERE id = ?', so.site_id));
  const { requests, orders, track } = budgetTrack(so, rate);
  const raw = orderExpenses(so.id);
  const mine = domain.covers(ctx.user, 'finance.expenses.view', so) ? raw : raw.filter(e => e.created_by === ctx.user.id);
  const freightIds = new Set(db.all('SELECT freight_expense_id id FROM dispatches WHERE sales_order_id = ? AND freight_expense_id IS NOT NULL', so.id).map(r => r.id));
  const phaseOf = e => (freightIds.has(e.id) ? 'delivery' : PHASE_OF[e.stage] || 'profit');
  const live = mine.filter(e => !['rejected', 'draft', 'cancelled'].includes(e.status));
  const c = full ? costs.order(ctx, so.id) : null;
  const invoice = db.get('SELECT * FROM invoices WHERE sales_order_id = ?', so.id);
  const quote = so.quotation_id && db.get('SELECT id, number, total, status FROM quotations WHERE id = ?', so.quotation_id);
  const dispatches = db.all('SELECT * FROM dispatches WHERE sales_order_id = ? ORDER BY id', so.id);
  const freight = raw.filter(e => freightIds.has(e.id));
  const line = (label, amount, extra = {}) => ({ label, amount: cents(amount), ...extra });

  const figures = {};
  if (buying) {
    figures.budget = { planned: track.requested, committed: track.approved, actual: null, paid: null, state: track.over ? 'over' : track.approved ? 'done' : track.requested ? 'now' : 'none',
      lines: requests.map(r => line(`${r.number} ${r.item || r.description}`, fx.toBase(r.amount, rate) / 100, { status: r.status, href: `#/r/requests/${r.id}` })) };
    figures.purchase = { planned: track.approved, committed: track.ordered_with_tax, actual: track.received, paid: track.paid, state: !orders.length ? 'none' : track.paid >= track.received && track.received ? 'done' : 'now',
      lines: orders.map(p => line(`${p.number} ${p.supplier}`, fx.toBase(p.total, rate) / 100, { status: p.status, href: `#/r/purchase_orders/${p.id}` })) };
  }
  if (c) {
    const made = c.incurred.material + c.incurred.conversion;
    const paidFreight = freight.filter(e => e.status === 'paid').reduce((s, e) => s + e.amount, 0) / 100;
    figures.estimate = { planned: c.revenue.total, committed: c.revenue.total, actual: null, paid: null, state: 'done',
      lines: [...(quote ? [line(`Estimate ${quote.number}`, quote.total / 100, { status: quote.status, href: `#/r/quotations/${quote.id}` })] : []), line('Order value before tax', c.revenue.net), line('Tax and excise', c.revenue.vat + c.revenue.excise), line('Estimated cost', c.estimated.total)] };
    figures.production = { planned: cents(c.estimated.material + c.estimated.conversion), committed: null, actual: cents(made), paid: null, state: made ? 'done' : 'none',
      lines: [line('Materials used', c.incurred.material), line('Line and labour', c.incurred.conversion)] };
    figures.delivery = { planned: c.freight_estimate?.amount ?? null, committed: null, actual: c.incurred.freight, paid: paidFreight, state: dispatches.length && dispatches.every(d => d.status === 'delivered') ? 'done' : dispatches.length ? 'now' : 'none',
      lines: dispatches.map(d => line(`${d.number} ${d.vehicle || d.transporter || ''}`.trim(), (freight.find(e => e.id === d.freight_expense_id)?.amount || 0) / 100, { status: d.status, href: `#/r/dispatches/${d.id}` })) };
    figures.invoice = { planned: c.revenue.total, committed: null, actual: c.revenue.invoiced, paid: null, state: invoice ? 'done' : 'none',
      lines: invoice ? [line(invoice.number, c.revenue.invoiced, { status: invoice.status, href: `#/r/invoices/${invoice.id}` })] : [] };
    figures.payment = { planned: c.revenue.total, committed: c.revenue.invoiced, actual: c.revenue.received, paid: c.revenue.received, state: invoice?.status === 'paid' ? 'done' : invoice ? 'now' : 'none',
      lines: [line('Received', c.revenue.received), line('Still owed', c.revenue.outstanding)] };
    figures.profit = { planned: cents(c.revenue.net - c.estimated.total), committed: null, actual: c.provisional ? null : c.contribution, paid: null, state: c.provisional ? 'now' : 'done',
      lines: [line('Sales before tax', c.revenue.net), line('Materials and production', -made), line('Freight', -c.incurred.freight), line('Other expenses', -(c.incurred.other || 0))] };
  }
  const parts = breakdowns({ c, track: buying ? track : null, requests, orders, live, phaseOf, freightIds, base: v => fx.toBase(v, rate) });
  const phases = PHASES.filter(([key]) => figures[key] || live.some(e => phaseOf(e) === key)).map(([key, label]) => {
    const own = live.filter(e => phaseOf(e) === key).map(accounting.expenseRow);
    return { key, label, breakdown: parts[key] || [], planned: null, committed: null, actual: null, paid: null, state: 'none', lines: [], ...figures[key], expenses: own, expenses_total: cents(own.reduce((s, e) => s + e.amount, 0)) };
  });
  const waiting = live.filter(e => accounting.expenseRow(e).review === 'waiting').reduce((s, e) => s + e.amount, 0) / 100;
  const customer = db.val('SELECT name FROM customers WHERE id = ?', so.customer_id);
  const plant = db.val('SELECT name FROM sites WHERE id = ?', so.site_id);
  return { currency: fx.base(), full, order: { id: so.id, number: so.number, customer, plant, date: so.date, status: so.status }, phases, budget: buying ? track : null, stages: PHASE_OF, taxes: c ? taxPosition(c, parts.inputTax) : buying ? { vat_paid: parts.inputTax } : null,
    can_freight: domain.covers(ctx.user, 'finance.expenses.create', so) && !so.settled_at && so.status !== 'cancelled', can_deduct: rbac.can(ctx.user, 'finance.payments.create'),
    summary: c ? { sales: c.revenue.net, cost: c.incurred.total, expected_cost: c.estimated.total, other_expenses: c.incurred.other || 0, waiting_expenses: waiting, profit: c.provisional ? cents(c.revenue.net - Math.max(c.estimated.total + (c.incurred.other || 0), c.incurred.total)) : c.contribution,
      provisional: c.provisional, invoiced: c.revenue.invoiced, received: c.revenue.received, outstanding: c.revenue.outstanding } : { waiting_expenses: waiting },
    expenses: mine.map(accounting.expenseRow), cash: full ? cashMoves(so, invoice, orders, raw) : [] };
}

/** One money row for each order, with a fixed number of reads. */
function list(ctx, { from, to } = {}) {
  rbac.requireOrg(ctx.user, 'finance.statements.view');
  const rows = db.all(`SELECT o.id, o.number, o.date, o.status, o.settled_at, c.name customer, s.name plant, s.currency, COALESCE(v.subtotal, o.subtotal) net, COALESCE(v.total, o.total) total, v.total invoiced, v.paid received, v.fx_rate, v.status invoice_status,
      (SELECT COALESCE(SUM(e.amount), 0) FROM expenses e WHERE e.sales_order_id = o.id AND e.status IN ('approved', 'paid')) other,
      (SELECT COALESCE(SUM(e.amount), 0) FROM expenses e WHERE e.sales_order_id = o.id AND e.status IN ('pending_finance', 'pending_approval')) waiting,
      (SELECT COALESCE(SUM(r.amount), 0) FROM requests r WHERE r.type = 'material' AND r.status IN ('approved', 'ordered', 'fulfilled') AND r.sales_order_id = o.id) budget,
      (SELECT COALESCE(SUM(p.subtotal), 0) FROM purchase_orders p JOIN order_links l ON l.entity = 'purchase_orders' AND l.entity_id = p.id WHERE l.sales_order_id = o.id AND p.status NOT IN ('cancelled', 'rejected')) ordered
    FROM sales_orders o JOIN customers c ON c.id = o.customer_id JOIN sites s ON s.id = o.site_id LEFT JOIN invoices v ON v.sales_order_id = o.id
    WHERE o.status <> 'cancelled' AND o.date >= ? AND o.date <= ? ORDER BY o.date DESC, o.id DESC LIMIT 800`, from || '0000', to || '9999');
  const rolled = costs.rollups(rows.map(r => r.id));
  return rows.map(r => {
    const rate = r.fx_rate ?? fx.rate(r.currency);
    const base = v => fx.toBase(v, rate) / 100;
    const roll = rolled.get(r.id) || { cost_so_far: 0, expected_profit: 0 };
    const sales = base(r.net);
    return { id: r.id, number: r.number, date: r.date, customer: r.customer, plant: r.plant, status: r.status, invoice_status: r.invoice_status || 'not invoiced', settled: Boolean(r.settled_at), sales, total: base(r.total), invoiced: base(r.invoiced), received: base(r.received),
      outstanding: cents(base(r.invoiced) - base(r.received)), cost: roll.cost_so_far, other_expenses: r.other / 100, waiting_expenses: r.waiting / 100, budget: base(r.budget), ordered: base(r.ordered),
      profit: roll.expected_profit, margin_pct: sales ? Math.round(roll.expected_profit / sales * 1000) / 10 : null };
  });
}

/* ---------- what each phase is made of ---------- */

const net = (label, amount) => ({ label, amount: cents(amount || 0), kind: 'net' });
const tax = (label, amount, note = null) => ({ label, amount: cents(amount || 0), kind: 'tax', note });
const charge = (label, amount, note = null) => ({ label, amount: cents(amount || 0), kind: 'charge', note });
const total = (label, amount) => ({ label, amount: cents(amount || 0), kind: 'total' });
const sumOf = lines => lines.reduce((s, l) => s + l.amount, 0);
const closed = (lines, label) => [...lines, total(label, sumOf(lines))];

/** Net, taxes, charges and total of every phase, in the order the money moves. */
function breakdowns({ c, track, requests, orders, live, phaseOf, base, freightIds }) {
  const inbound = live.filter(e => e.kind === 'inbound_freight');
  // Freight to the customer and freight for incoming goods have their own lines, so they are not added expenses.
  const added = live.filter(e => e.kind !== 'inbound_freight' && !freightIds.has(e.id));
  const other = key => added.filter(e => phaseOf(e) === key).reduce((s, e) => s + e.amount, 0) / 100;
  const freightNet = inbound.reduce((s, e) => s + e.amount, 0) / 100, freightTax = inbound.reduce((s, e) => s + e.tax, 0) / 100;
  const freightNote = inbound.length ? (inbound.every(e => e.status === 'paid') ? 'Deducted by Finance' : 'Approved by the plant, to be deducted') : null;
  const freight = inbound.length ? [charge('Procurement freight', freightNet, freightNote), ...(freightTax ? [tax('VAT on freight', freightTax, 'Can be claimed back')] : [])] : [];
  const extra = key => (other(key) ? [charge('Added expenses', other(key))] : []);
  const orderTax = orders.reduce((s, p) => s + base(p.tax), 0) / 100;
  const wantedTax = requests.filter(r => r.status !== 'rejected').reduce((s, r) => s + base(r.amount) * (r.gst_rate || 0) / 100, 0) / 100;
  const out = { inputTax: cents(orderTax + freightTax) };
  if (track) {
    out.budget = closed([net('Materials requested', track.requested), tax('VAT expected', wantedTax, 'Can be claimed back'), ...freight, ...extra('budget')], 'Cash needed');
    out.purchase = closed([net('Materials ordered', track.ordered), tax('VAT on purchases', orderTax, 'Can be claimed back'), ...freight, ...extra('purchase')], 'To pay');
  }
  if (c) {
    const sale = [net('Goods before tax', c.revenue.net), tax('Excise', c.revenue.excise), tax('VAT', c.revenue.vat)];
    // Our own expenses are not part of what the customer pays; they are listed under the figures.
    out.estimate = closed(sale, 'Customer pays');
    out.production = closed([net('Materials used', c.incurred.material), charge('Line and labour', c.incurred.conversion), ...extra('production')], 'Made for');
    out.delivery = closed([charge('Freight to the customer', c.incurred.freight || c.freight_estimate?.amount || 0, c.incurred.freight ? null : 'Estimate'), ...extra('delivery')], 'Delivery cost');
    out.invoice = closed(sale, 'Invoice total');
    out.payment = [net('Invoiced', c.revenue.invoiced), net('Received', c.revenue.received), total('Still owed by the customer', c.revenue.outstanding)];
    const made = c.incurred.material + c.incurred.conversion, provisional = made === 0;
    out.profit = closed([net('Sales before tax', c.revenue.net), charge('Materials and production', -(provisional ? c.estimated.material + c.estimated.conversion : made), provisional ? 'Estimate' : null), charge('Freight to the customer', -(c.incurred.freight || c.freight_estimate?.amount || 0)),
      charge('Procurement freight', -freightNet), charge('Other expenses', -(added.filter(e => ['approved', 'paid'].includes(e.status)).reduce((s, e) => s + e.amount, 0) / 100))], provisional || c.provisional ? 'Expected profit' : 'Profit');
  }
  return out;
}

/** What the order owes the state: VAT and excise charged to the customer, less the VAT already paid to suppliers. */
const taxPosition = (c, inputTax) => ({ vat_charged: c.revenue.vat, vat_paid: inputTax, vat_to_pay: cents(c.revenue.vat - inputTax), excise: c.revenue.excise, to_state: cents(c.revenue.vat + c.revenue.excise - inputTax) });

module.exports = { PHASES, PHASE_OF, order, list };
