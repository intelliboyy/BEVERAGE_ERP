'use strict';
// The finance dashboard and the pages that show money on its own, away from the order steps. Read-only, from the ledger and the records.
const db = require('./db');
const fx = require('./fx');
const rbac = require('./rbac');
const { today } = require('./core');

const PERMISSION = 'finance.statements.view';
const UNUSUAL_PRICE = 5;
const major = v => Math.round(v || 0) / 100;
const round = v => Math.round(v * 100) / 100;
const pct = (now, before) => (before ? Math.round((now - before) / Math.abs(before) * 1000) / 10 : null);
const monthsBack = (day, n) => { const [y, m] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1 - n, 1)).toISOString().slice(0, 7); };
const monthEnd = ym => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };

/* Every bank entry except opening balances, which are not a movement of the period. */
const BANK = `FROM journal_lines l JOIN journals j ON j.id = l.journal_id JOIN accounts a ON a.id = l.account_id WHERE a.code = '1000'`;
const MOVED = `${BANK} AND j.ref_type IS NOT NULL`;
const SOURCES = { payments: 'Orders and suppliers', expenses: 'Expenses', payroll_runs: 'Salaries', incomes: 'Other income', service_invoices: 'Service and bonus invoices' };

const cashBetween = (from, to) => db.get(`SELECT COALESCE(SUM(l.debit), 0) inn, COALESCE(SUM(l.credit), 0) out ${MOVED} AND j.date >= ? AND j.date <= ?`, from, to);
const balanceAt = (code, day) => db.val('SELECT COALESCE(SUM(l.debit - l.credit), 0) FROM journal_lines l JOIN journals j ON j.id = l.journal_id JOIN accounts a ON a.id = l.account_id WHERE a.code = ? AND j.date <= ?', code, day);

/** Income and expense accounts of a period, in minor units, income positive. */
const results = (from, to) => db.all(`SELECT a.code, a.name, a.type, SUM(l.credit - l.debit) v FROM journal_lines l JOIN journals j ON j.id = l.journal_id JOIN accounts a ON a.id = l.account_id
  WHERE a.type IN ('income', 'expense') AND j.date >= ? AND j.date <= ? GROUP BY a.id HAVING v <> 0 ORDER BY a.code`, from, to);
const profitOf = rows => rows.reduce((s, r) => s + r.v, 0);

function cashFlow(months, day) {
  return Array.from({ length: months }, (_, i) => {
    const month = monthsBack(day, months - 1 - i);
    const move = cashBetween(`${month}-01`, monthEnd(month));
    return { month, in: major(move.inn), out: major(move.out), net: major(move.inn - move.out), closing: major(balanceAt('1000', monthEnd(month))) };
  });
}

/** From sales down to profit. The steps always add up to the profit and loss report. */
function waterfall(rows) {
  const pick = test => rows.filter(test).reduce((s, r) => s + r.v, 0);
  const named = new Set(['4000', '4100', '5000', '5100', '5150', '5600', '5650']);
  const steps = [['Sales', pick(r => r.code === '4000')], ['Other income', pick(r => r.type === 'income' && !named.has(r.code))], ['Cost of goods', pick(r => ['5000', '4100'].includes(r.code))],
    ['Salaries and bonuses', pick(r => ['5100', '5150'].includes(r.code))], ['Freight', pick(r => ['5600', '5650'].includes(r.code))], ['Running costs', pick(r => r.type === 'expense' && !named.has(r.code))]];
  return [...steps.map(([label, v]) => ({ label, value: major(v), kind: 'step' })), { label: 'Profit', value: major(profitOf(rows)), kind: 'total' }];
}

const BUCKETS = [['Not due', d => d <= 0], ['1-30 days', d => d <= 30], ['31-60 days', d => d <= 60], ['Over 60 days', () => true]];
function ageing(rows, day) {
  const out = BUCKETS.map(([label]) => ({ label, value: 0 }));
  for (const r of rows) out[BUCKETS.findIndex(([, test]) => test(Math.round((Date.parse(day) - Date.parse(r.due)) / 864e5)))].value += r.amount;
  return out.map(b => ({ ...b, value: major(b.value) }));
}

const owedToUs = () => [
  ...db.all("SELECT v.id, v.number, c.name party, v.due_date due, ROUND((v.total - v.paid) * v.fx_rate) amount, 'invoices' kind FROM invoices v JOIN customers c ON c.id = v.customer_id WHERE v.status IN ('open', 'partial')"),
  ...db.all("SELECT v.id, v.number, c.name party, v.due_date due, v.total - v.paid amount, 'service_invoices' kind FROM service_invoices v JOIN customers c ON c.id = v.customer_id WHERE v.type <> 'bonus' AND v.status IN ('sent', 'partial')")];
function weOwe() {
  const suppliers = db.all(`SELECT p.id, p.number, s.name party, COALESCE((SELECT MIN(b.due_date) FROM supplier_bills b WHERE b.purchase_order_id = p.id), p.expected_date, p.date) due, p.received_value - p.paid amount, x.currency, 'purchase_orders' kind
    FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id JOIN sites x ON x.id = p.site_id WHERE p.received_value > p.paid AND p.status <> 'cancelled'`).map(r => ({ ...r, amount: fx.toBase(r.amount, fx.rate(r.currency)) }));
  return [...suppliers,
    ...db.all("SELECT e.id, e.number, COALESCE(s.name, u.name, e.description) party, e.date due, e.amount + e.tax amount, 'expenses' kind FROM expenses e LEFT JOIN suppliers s ON s.id = e.supplier_id LEFT JOIN users u ON u.id = e.created_by WHERE e.status = 'approved'"),
    ...db.all("SELECT v.id, v.number, e.name party, v.due_date due, v.total - v.paid amount, 'service_invoices' kind FROM service_invoices v JOIN employees e ON e.id = v.employee_id WHERE v.type = 'bonus' AND v.status IN ('sent', 'partial')")];
}

/** Budget against spending for a month, from the budgets Finance entered. */
function budgetLines(from, to) {
  return db.all(`SELECT a.code, a.name label, SUM(b.amount) budget, COALESCE((SELECT SUM(l.debit - l.credit) FROM journal_lines l JOIN journals j ON j.id = l.journal_id WHERE l.account_id = a.id AND j.date >= ? AND j.date <= ?), 0) actual
    FROM budgets b JOIN accounts a ON a.id = b.account_id WHERE b.period >= ? AND b.period <= ? GROUP BY a.id ORDER BY budget DESC`, from, to, from.slice(0, 7), to.slice(0, 7))
    .map(r => ({ code: r.code, label: r.label, budget: major(r.budget), actual: major(r.actual), left: major(r.budget - r.actual), used_pct: Math.round(r.actual / r.budget * 1000) / 10 }));
}

/** Purchase lines priced far above the standard cost: usually a typing or currency mistake. */
const unusualPrices = () => db.all(`SELECT p.id, p.number, p.total, i.name item, l.unit_price, i.std_cost FROM po_lines l JOIN purchase_orders p ON p.id = l.parent_id JOIN items i ON i.id = l.item_id
  WHERE p.status NOT IN ('cancelled', 'rejected') AND i.std_cost > 0 AND l.unit_price > i.std_cost * ? ORDER BY p.id DESC LIMIT 5`, UNUSUAL_PRICE);

function attention(day, budget, owed) {
  const out = [];
  const waiting = db.get("SELECT COUNT(*) n, COALESCE(SUM(amount), 0) v FROM expenses WHERE status IN ('pending_finance', 'pending_approval')");
  for (const p of unusualPrices()) out.push({ tone: 'bad', title: `${p.number}: unusual price`, detail: `${p.item} at ${Math.round(p.unit_price / p.std_cost)} times its standard cost`, amount: major(p.total), href: `#/r/purchase_orders/${p.id}` });
  if (waiting.n) out.push({ tone: 'warn', title: waiting.n === 1 ? '1 expense to review' : `${waiting.n} expenses to review`, detail: 'Added by the team, not yet in the ledger', amount: major(waiting.v), href: '#/expenses?review=waiting' });
  const freight = db.get("SELECT COUNT(*) n, COALESCE(SUM(amount + tax), 0) v FROM expenses WHERE kind = 'inbound_freight' AND status = 'approved'");
  if (freight.n) out.push({ tone: 'warn', title: freight.n === 1 ? '1 procurement freight to deduct' : `${freight.n} procurement freights to deduct`, detail: 'Approved by the plant', amount: major(freight.v), href: '#/accounting/freight' });
  const late = owed.filter(r => r.due < day);
  if (late.length) out.push({ tone: 'bad', title: late.length === 1 ? '1 overdue invoice' : `${late.length} overdue invoices`, detail: late[0].party, amount: major(late.reduce((s, r) => s + r.amount, 0)), href: '#/reports/receivables' });
  for (const b of budget.filter(x => x.used_pct > 100).slice(0, 2)) out.push({ tone: 'warn', title: `${b.label} is over budget`, detail: `${b.used_pct}% used this month`, amount: round(-b.left), href: '#/reports/budget_vs_actual' });
  const hours = db.get("SELECT COUNT(DISTINCT customer_id) n, COALESCE(SUM(hours * rate), 0) v FROM time_entries WHERE status = 'open'");
  if (hours.v) out.push({ tone: 'info', title: 'Hours ready to bill', detail: hours.n === 1 ? '1 customer' : `${hours.n} customers`, amount: major(hours.v), href: '#/accounting/hours' });
  return out;
}

function overview(ctx, query = {}) {
  rbac.requireOrg(ctx.user, PERMISSION);
  const day = today();
  const valid = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  const to = valid(query.to) ? query.to : day;
  const from = valid(query.from) && query.from <= to ? query.from : `${to.slice(0, 4)}-01-01`;
  const month = day.slice(0, 7), last = monthsBack(day, 1);
  const lastSameDay = `${last}-${String(Math.min(Number(day.slice(8)), Number(monthEnd(last).slice(8)))).padStart(2, '0')}`;
  const now = cashBetween(`${month}-01`, day), before = cashBetween(`${last}-01`, lastSameDay);
  const rows = results(from, to);
  const owed = owedToUs(), owing = weOwe();
  const budget = budgetLines(`${month}-01`, monthEnd(month));
  const profitNow = profitOf(results(`${month}-01`, day)), profitBefore = profitOf(results(`${last}-01`, lastSameDay));
  const flow = cashFlow(12, day);
  const total = list => major(list.reduce((s, r) => s + r.amount, 0));
  return {
    currency: fx.base(), from, to, today: day,
    kpis: [
      { key: 'cash', label: 'Cash in bank', value: major(balanceAt('1000', day)), change_pct: null, series: flow.map(m => m.closing), href: '#/accounting/payments' },
      { key: 'in', label: 'Money in this month', value: major(now.inn), change_pct: pct(now.inn, before.inn), series: flow.map(m => m.in), href: '#/reports/cash_flow' },
      { key: 'out', label: 'Money out this month', value: major(now.out), change_pct: pct(now.out, before.out), series: flow.map(m => m.out), href: '#/reports/cash_flow' },
      { key: 'profit', label: 'Profit this month', value: major(profitNow), change_pct: pct(profitNow, profitBefore), series: flow.map(m => major(profitOf(results(`${m.month}-01`, monthEnd(m.month))))), href: '#/reports/profit_and_loss' }],
    cash_flow: flow, waterfall: waterfall(rows),
    // Stock gains (4100) lower the cost of goods here too, so this list and the steps from sales to profit agree.
    spending: rows.filter(r => r.type === 'expense').map(r => ({ code: r.code, label: r.name, value: major(-r.v - (r.code === '5000' ? rows.filter(x => x.code === '4100').reduce((s, x) => s + x.v, 0) : 0)) })).filter(r => r.value > 0).sort((a, b) => b.value - a.value),
    income: rows.filter(r => r.type === 'income' && r.code !== '4100').map(r => ({ code: r.code, label: r.name, value: major(r.v) })).filter(r => r.value > 0).sort((a, b) => b.value - a.value),
    budget, owed_to_us: { total: total(owed), ageing: ageing(owed, day) }, we_owe: { total: total(owing), ageing: ageing(owing, day) },
    attention: attention(day, budget, owed),
    recent: money(ctx, { limit: 8 }).rows
  };
}

const LINK = { payments: 'payments', expenses: 'expenses', payroll_runs: 'payroll_runs', incomes: 'incomes', service_invoices: 'service_invoices' };
/** Every movement of the bank account with who it was for, newest first, and the balance after it. */
function money(ctx, query = {}) {
  rbac.requireOrg(ctx.user, PERMISSION);
  const from = query.from || '0000', to = query.to || '9999';
  const all = db.all(`SELECT j.id, j.date, j.memo, j.ref_type, j.ref_id, l.debit inn, l.credit out, SUM(l.debit - l.credit) OVER (ORDER BY j.date, j.id) balance,
      COALESCE(o.id, xo.id, io.id) order_id, COALESCE(o.number, xo.number, io.number) order_number, COALESCE(c.name, s.name, pc.name, xs.name, xu.name, ic.name, vc.name, ve.name) party, COALESCE(p.method, i.method, 'bank') method
    FROM journal_lines l JOIN journals j ON j.id = l.journal_id JOIN accounts a ON a.id = l.account_id
    LEFT JOIN payments p ON j.ref_type = 'payments' AND p.id = j.ref_id LEFT JOIN service_invoices ps ON ps.id = p.service_invoice_id LEFT JOIN customers pc ON pc.id = ps.customer_id LEFT JOIN invoices v ON v.id = p.invoice_id LEFT JOIN customers c ON c.id = v.customer_id LEFT JOIN sales_orders o ON o.id = v.sales_order_id
    LEFT JOIN purchase_orders po ON po.id = p.purchase_order_id LEFT JOIN suppliers s ON s.id = po.supplier_id
    LEFT JOIN expenses x ON j.ref_type = 'expenses' AND x.id = j.ref_id LEFT JOIN suppliers xs ON xs.id = x.supplier_id LEFT JOIN users xu ON xu.id = x.created_by LEFT JOIN sales_orders xo ON xo.id = x.sales_order_id
    LEFT JOIN incomes i ON j.ref_type = 'incomes' AND i.id = j.ref_id LEFT JOIN customers ic ON ic.id = i.customer_id LEFT JOIN sales_orders io ON io.id = i.sales_order_id
    LEFT JOIN service_invoices si ON j.ref_type = 'service_invoices' AND si.id = j.ref_id LEFT JOIN customers vc ON vc.id = si.customer_id LEFT JOIN employees ve ON ve.id = si.employee_id
    WHERE a.code = '1000' ORDER BY j.date DESC, j.id DESC`);
  const inside = all.filter(r => r.ref_type && r.date >= from && r.date <= to && (!query.direction || (query.direction === 'in' ? r.inn > 0 : r.out > 0)));
  return { currency: fx.base(), balance: major(balanceAt('1000', today())), total_in: major(inside.reduce((s, r) => s + r.inn, 0)), total_out: major(inside.reduce((s, r) => s + r.out, 0)), count: inside.length,
    rows: inside.slice(0, Math.min(500, Number(query.limit) || 200)).map(r => ({ id: r.id, date: r.date, description: r.memo, source: SOURCES[r.ref_type] || 'Ledger entry', party: r.party, method: r.method, direction: r.inn ? 'in' : 'out', in: major(r.inn), out: major(r.out), balance: major(r.balance),
      order_id: r.order_id, order_number: r.order_number, href: LINK[r.ref_type] ? `#/r/${LINK[r.ref_type]}/${r.ref_id}` : `#/r/journals/${r.id}` })) };
}

/** Prices suppliers offered, side by side for each request. The one chosen counts as accepted. */
function supplierQuotes(ctx) {
  rbac.require(ctx.user, 'operations.requests.view');
  const w = rbac.scopeWhere(ctx.user, 'operations.requests.view', { site: 'r.site_id', owner: 'r.created_by' });
  const rows = db.all(`SELECT q.id, q.request_id, q.unit_price, q.lead_days, q.note, q.at, s.name supplier, r.number request, r.qty, r.status request_status, r.quote_id, r.sales_order_id, o.number order_number, i.name item, i.uom, i.std_cost, r.version
    FROM request_quotes q JOIN requests r ON r.id = q.request_id JOIN suppliers s ON s.id = q.supplier_id LEFT JOIN items i ON i.id = r.item_id LEFT JOIN sales_orders o ON o.id = r.sales_order_id WHERE ${w.sql} ORDER BY q.request_id DESC, q.unit_price`, ...w.params);
  const seesCost = rbac.can(ctx.user, 'inventory.cost.view');
  return Object.values(Object.groupBy(rows, r => r.request_id)).reverse().map(list => {
    const [r] = list, closed = ['ordered', 'fulfilled', 'rejected', 'cancelled'].includes(r.request_status);
    const low = Math.min(...list.map(q => q.unit_price));
    return { request_id: r.request_id, request: r.request, version: r.version, item: r.item, qty: r.qty, uom: r.uom, request_status: r.request_status, order_id: r.sales_order_id, order_number: r.order_number, can_choose: ['draft', 'approved'].includes(r.request_status) && rbac.can(ctx.user, 'operations.requests.quote'),
      quotes: list.map(q => ({ id: q.id, supplier: q.supplier, unit_price: major(q.unit_price), total: major(q.unit_price * q.qty), lead_days: q.lead_days, note: q.note, date: q.at.slice(0, 10), best: q.unit_price === low, vs_standard_pct: seesCost ? pct(q.unit_price, q.std_cost) : null,
        status: q.id === q.quote_id ? 'accepted' : closed ? 'rejected' : 'waiting' })) };
  });
}

/** The counts and totals at the top of the Accounting pages. */
function accountingSummary(ctx) {
  rbac.requireOrg(ctx.user, PERMISSION);
  const group = (sql, ...p) => db.all(sql, ...p).map(r => ({ status: r.status, count: r.n, amount: major(r.v) }));
  return { currency: fx.base(),
    estimates: group('SELECT status, COUNT(*) n, SUM(total) v FROM quotations GROUP BY status'),
    invoices: group("SELECT CASE WHEN status IN ('open', 'partial') AND due_date < ? THEN 'overdue' ELSE status END status, COUNT(*) n, SUM(total * fx_rate) v FROM invoices GROUP BY 1", today()),
    service_invoices: db.all('SELECT type, status, COUNT(*) n, SUM(total) v, SUM(paid) p FROM service_invoices GROUP BY type, status').map(r => ({ type: r.type, status: r.status, count: r.n, amount: major(r.v), paid: major(r.p) })),
    bills: group('SELECT status, COUNT(*) n, SUM(amount) v FROM supplier_bills GROUP BY status'),
    incomes: group("SELECT 'received' status, COUNT(*) n, SUM(amount) v FROM incomes WHERE date >= ?", `${today().slice(0, 4)}-01-01`),
    recurring: group('SELECT kind status, COUNT(*) n, SUM(amount) v FROM recurring_items WHERE active = 1 GROUP BY kind'),
    hours: db.all("SELECT t.customer_id, c.name customer, COUNT(*) entries, SUM(t.hours) hours, SUM(ROUND(t.hours * t.rate)) v FROM time_entries t JOIN customers c ON c.id = t.customer_id WHERE t.status = 'open' GROUP BY t.customer_id ORDER BY v DESC").map(r => ({ customer_id: r.customer_id, customer: r.customer, entries: r.entries, hours: r.hours, amount: major(r.v) })) };
}

module.exports = { overview, money, supplierQuotes, accountingSummary, budgetLines, results, waterfall, owedToUs, weOwe, major, MOVED };
