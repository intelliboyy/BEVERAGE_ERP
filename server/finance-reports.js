'use strict';
// Finance reports added to the catalogue in reports.js: general, cash flow, budgets, purchases of the day, order costing, delivery and expenses.
const db = require('./db');
const fx = require('./fx');
const rbac = require('./rbac');
const { today } = require('./core');

const finance = () => require('./finance');
const flow = () => require('./money-flow');
const cents = v => Math.round(v * 100) / 100;

function build({ C, sum, sited }) {
  const M = (key, label) => C(key, label, 'money');
  const N = (key, label) => C(key, label, 'number');
  return {
    general_report: {
      title: 'General report', module: 'finance', permission: 'finance.statements', org: true,
      run(user, { from, to }) {
        const f = finance();
        const cash = db.get(`SELECT COALESCE(SUM(l.debit), 0) inn, COALESCE(SUM(l.credit), 0) out ${f.MOVED} AND j.date >= ? AND j.date <= ?`, from, to);
        const one = sql => db.val(sql, from, to) || 0;
        const rows = [];
        const add = (section, metric, count, amount) => rows.push({ section, metric, count, amount: amount == null ? null : f.major(amount) });
        const counted = (section, metric, table, where, amount) => add(section, metric, one(`SELECT COUNT(*) FROM ${table} WHERE ${where} AND date >= ? AND date <= ?`), amount && one(`SELECT SUM(${amount}) FROM ${table} WHERE ${where} AND date >= ? AND date <= ?`));
        for (const s of f.waterfall(f.results(from, to))) rows.push({ section: 'Result', metric: s.label, count: null, amount: s.value });
        add('Cash', 'Money in', null, cash.inn); add('Cash', 'Money out', null, cash.out); add('Cash', 'Net cash', null, cash.inn - cash.out);
        counted('Sales', 'Orders', 'sales_orders', "status <> 'cancelled'", null);
        counted('Sales', 'Invoices', 'invoices', '1', 'total * fx_rate');
        counted('Sales', 'Service invoices', 'service_invoices', "type <> 'bonus' AND status NOT IN ('draft', 'void')", 'total');
        counted('Buying', 'Purchase orders', 'purchase_orders', "status NOT IN ('draft', 'cancelled', 'rejected')", 'total');
        counted('Buying', 'Expenses approved', 'expenses', "status IN ('approved', 'paid')", 'amount');
        counted('Buying', 'Expenses waiting for Finance', 'expenses', "status LIKE 'pending%'", 'amount');
        const owed = f.owedToUs(), owing = f.weOwe();
        add('Balances today', 'Owed to us', owed.length, owed.reduce((s, r) => s + r.amount, 0));
        add('Balances today', 'We owe', owing.length, owing.reduce((s, r) => s + r.amount, 0));
        return { columns: [C('section', 'Section'), C('metric', 'Figure'), N('count', 'Number'), M('amount', 'Amount')], rows };
      }
    },
    cash_flow: {
      title: 'Cash flow', module: 'finance', permission: 'finance.statements', org: true,
      run(user, { from, to }) {
        const f = finance();
        const moved = db.all(`SELECT substr(j.date, 1, 7) month, j.ref_type source, SUM(l.debit) inn, SUM(l.credit) out ${f.MOVED} AND j.date >= ? AND j.date <= ? GROUP BY 1, 2 ORDER BY 1`, from, to);
        let balance = db.val("SELECT COALESCE(SUM(l.debit - l.credit), 0) FROM journal_lines l JOIN journals j ON j.id = l.journal_id JOIN accounts a ON a.id = l.account_id WHERE a.code = '1000' AND (j.date < ? OR (j.ref_type IS NULL AND j.date <= ?))", from, to);
        const rows = Object.entries(Object.groupBy(moved, r => r.month)).map(([month, list]) => {
          const pick = (test, side) => f.major(list.filter(test).reduce((s, r) => s + r[side], 0));
          const opening = balance;
          balance += list.reduce((s, r) => s + r.inn - r.out, 0);
          return { month, opening: f.major(opening), customers: pick(r => r.source === 'payments', 'inn'), other_in: pick(r => r.source !== 'payments', 'inn'), suppliers: pick(r => r.source === 'payments', 'out'),
            salaries: pick(r => r.source === 'payroll_runs', 'out'), expenses: pick(r => !['payments', 'payroll_runs'].includes(r.source), 'out'), net: f.major(list.reduce((s, r) => s + r.inn - r.out, 0)), closing: f.major(balance) };
        });
        return { columns: [C('month', 'Month'), M('opening', 'Opening balance'), M('customers', 'From customers'), M('other_in', 'Other money in'), M('suppliers', 'To suppliers'), M('salaries', 'Salaries'), M('expenses', 'Expenses and bonuses'), M('net', 'Net'), M('closing', 'Closing balance')],
          rows, totals: { month: 'Total', ...sum(rows, 'customers', 'other_in', 'suppliers', 'salaries', 'expenses', 'net') } };
      }
    },
    budget_vs_actual: {
      title: 'Budget vs actual', module: 'finance', permission: 'finance.statements', org: true,
      run(user, { from, to }) {
        const rows = finance().budgetLines(from, to).map(r => ({ code: r.code, category: r.label, budget: r.budget, actual: r.actual, variance: r.left, variance_pct: Math.round((100 - r.used_pct) * 10) / 10 }));
        return { columns: [C('code', 'Code'), C('category', 'Category'), M('budget', 'Budget'), M('actual', 'Actual'), M('variance', 'Left or (over)'), N('variance_pct', 'Left %')], rows, totals: { category: 'Total', ...sum(rows, 'budget', 'actual', 'variance') } };
      }
    },
    today_purchases: {
      title: "Today's purchases", module: 'procurement', permission: 'procurement.purchase_orders',
      run(user, { from, to }) {
        const w = sited(user, 'procurement.purchase_orders.view', 'p');
        const rows = db.all(`SELECT p.id, p.number, p.date, s.name supplier, x.name plant, p.status, p.expected_date expected, p.total, p.received_value received, p.paid, x.currency, u.name buyer, GROUP_CONCAT(DISTINCT o.number) sale,
            (SELECT GROUP_CONCAT(i.name, ', ') FROM po_lines l JOIN items i ON i.id = l.item_id WHERE l.parent_id = p.id) items
          FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id JOIN sites x ON x.id = p.site_id LEFT JOIN users u ON u.id = p.created_by
          LEFT JOIN order_links k ON k.entity = 'purchase_orders' AND k.entity_id = p.id LEFT JOIN sales_orders o ON o.id = k.sales_order_id
          WHERE ${w.sql} AND p.status <> 'cancelled' AND p.date >= ? AND p.date <= ? GROUP BY p.id ORDER BY p.date DESC, p.id DESC`, ...w.params, from, to)
          .map(r => { const base = v => fx.toBase(v, fx.rate(r.currency)) / 100; return { ...r, href: '#/r/purchase_orders/' + r.id, total: base(r.total), received: base(r.received), paid: base(r.paid), due: cents(base(r.received) - base(r.paid)) }; });
        return { columns: [C('number', 'Purchase order'), C('date', 'Date'), C('supplier', 'Supplier'), C('items', 'Items'), C('plant', 'Plant'), C('sale', 'For order'), C('buyer', 'Raised by'), C('expected', 'Expected'), C('status', 'Status', 'status'), M('total', 'Ordered'), M('received', 'Received'), M('paid', 'Paid'), M('due', 'To pay')],
          rows, totals: { number: 'Total', ...sum(rows, 'total', 'received', 'paid', 'due') } };
      }
    },
    order_costing: {
      title: 'Order costing', module: 'finance', permission: 'finance.statements', org: true,
      run(user, { from, to }) {
        const rows = flow().list({ user }, { from, to }).map(r => ({ ...r, href: '#/money/' + r.id }));
        return { columns: [C('number', 'Order'), C('date', 'Date'), C('customer', 'Customer'), C('plant', 'Plant'), C('status', 'Status', 'status'), M('sales', 'Sales before tax'), M('cost', 'Cost so far'), M('other_expenses', 'Added expenses'), M('waiting_expenses', 'Waiting for Finance'), M('profit', 'Profit'), N('margin_pct', 'Margin %'), M('received', 'Received'), M('outstanding', 'Still owed')],
          rows, totals: { number: 'Total', ...sum(rows, 'sales', 'cost', 'other_expenses', 'waiting_expenses', 'profit', 'received', 'outstanding') } };
      }
    },
    delivery_tracking: {
      title: 'Delivery tracking', module: 'sales', permission: 'sales.sales_orders',
      run(user, { from, to }) {
        const w = sited(user, 'sales.sales_orders.view', 'd');
        const day = today(), seesCost = rbac.can(user, 'inventory.cost.view'); // drivers and dates for everyone, what the freight cost only for people who see costs
        const rows = db.all(`SELECT d.*, o.number sale, c.name customer, COALESCE(l.city, c.city) destination, x.name plant, v.name vehicle_name, v.driver vehicle_driver,
            (SELECT ROUND(SUM(n.qty), 3) FROM dispatch_lines n WHERE n.dispatch_id = d.id) sent, e.amount freight
          FROM dispatches d JOIN sales_orders o ON o.id = d.sales_order_id JOIN customers c ON c.id = o.customer_id JOIN sites x ON x.id = d.site_id LEFT JOIN locations l ON l.id = d.location_id LEFT JOIN vehicles v ON v.id = d.vehicle_id LEFT JOIN expenses e ON e.id = d.freight_expense_id
          WHERE ${w.sql} AND d.date >= ? AND d.date <= ? ORDER BY d.status = 'delivered', d.date DESC, d.id DESC`, ...w.params, from, to)
          .map(r => ({ id: r.id, number: r.number, sale: r.sale, customer: r.customer, destination: r.destination, plant: r.plant, vehicle: r.vehicle_name || r.vehicle || r.transporter, driver: r.vehicle_driver || r.driver, date: r.date, expected_on: r.expected_on, delivered_on: r.delivered_on, received_by: r.received_by, status: r.status, qty: r.sent,
            href: '#/r/dispatches/' + r.id, ...(seesCost ? { freight: (r.freight || 0) / 100 } : {}), days: Math.max(0, Math.round((Date.parse(r.delivered_on || day) - Date.parse(r.date)) / 864e5)), late: r.expected_on && (r.delivered_on || day) > r.expected_on ? 'Late' : 'On time' }));
        return { columns: [C('number', 'Delivery'), C('sale', 'Order'), C('customer', 'Customer'), C('destination', 'Going to'), C('plant', 'From'), C('vehicle', 'Vehicle'), C('driver', 'Driver'), C('date', 'Left on'), C('expected_on', 'Expected'), C('delivered_on', 'Delivered'), C('received_by', 'Received by'), N('days', 'Days'), C('late', 'Timing'), N('qty', 'Quantity'), ...(seesCost ? [M('freight', 'Freight cost')] : []), C('status', 'Status', 'status')],
          rows, totals: seesCost ? { number: 'Total', ...sum(rows, 'freight') } : undefined };
      }
    },
    expense_register: {
      title: 'Expense register', module: 'finance', permission: 'finance.expenses',
      run(user, { from, to }) {
        const rows = require('./accounting').expenses({ user }, { from, to }).rows.map(r => ({ ...r, href: '#/r/expenses/' + r.id }));
        return { columns: [C('number', 'Expense'), C('date', 'Date'), C('category', 'Category'), C('description', 'Description'), C('order_number', 'Order'), C('stage_label', 'Step'), C('supplier', 'Paid to'), C('added_by', 'Added by'), C('plant', 'Plant'), C('status', 'Status', 'status'), M('amount', 'Amount')],
          rows, totals: { number: 'Total', ...sum(rows, 'amount') } };
      }
    }
  };
}

module.exports = { build };
