'use strict';
// Reports and role-aware dashboards, computed from transactional records only.
const db = require('./db');
const fx = require('./fx');
const costs = require('./costs');
const hasTable = name => db.val("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name);
const invoiceJoin = alias => hasTable('invoice_lines') ? 'invoice_lines l ON l.invoice_id = ' + alias + '.id'
  : 'so_lines l ON l.parent_id = ' + alias + '.sales_order_id';
const lineControl = require('./lines');
const rbac = require('./rbac');
const crud = require('./crud');
const domain = require('./domain');
const { bad, forbidden, notFound, today, addDays } = require('./core');

const C = (key, label, type = 'text') => ({ key, label, type });
const rupees = v => Math.round(v) / 100;

const scope = (user, permission, shape) => rbac.scopeWhere(user, permission, shape);
const sited = (user, permission, alias) => scope(user, permission, { site: `${alias}.site_id` });

function money(rows, ...keys) {
  for (const r of rows) for (const k of keys) r[k] = rupees(r[k] || 0);
  return rows;
}
const sum = (rows, ...keys) => Object.fromEntries(keys.map(k => [k, Math.round(rows.reduce((s, r) => s + (r[k] || 0), 0) * 100) / 100]));

/* ---------- reports ---------- */

function balances(user, from, to, types) {
  const w = sited(user, 'finance.statements.view', 'j');
  return db.all(
    `SELECT a.code, a.name, a.type, SUM(l.debit) debit, SUM(l.credit) credit FROM journal_lines l
     JOIN journals j ON j.id = l.journal_id JOIN accounts a ON a.id = l.account_id
     WHERE ${w.sql} AND j.date >= ? AND j.date <= ? AND a.type IN (${types.map(() => '?').join(',')}) GROUP BY a.id ORDER BY a.code`,
    ...w.params, from, to, ...types
  );
}

// Monthly budgets in rupees by expense account; a planning assumption, not a ledger value.
const BUDGETS = { '5000': 735000, '5200': 70000, '5300': 190000, '5400': 40000, '5500': 22000 };

const REPORTS = {
  order_profitability: {
    title: 'Order profitability', module: 'finance', permission: 'finance.statements',
    requires: ['inventory.cost.view', 'sales.sales_orders.view'],
    run(user, { from, to }) {
      const scopes = ['finance.statements.view', ...this.requires].map(p => sited(user, p, 's'));
      const orders = db.all(`SELECT s.id,s.number FROM sales_orders s WHERE ${scopes.map(w => w.sql).join(' AND ')}
        AND s.date BETWEEN ? AND ? ORDER BY s.date,s.id`, ...scopes.flatMap(w => w.params), from, to);
      const rows = orders.map(s => {
        const c = costs.order({ user }, s.id);
        return { number: s.number, href: '#/r/sales_orders/' + s.id, revenue: c.revenue.net, cost: c.incurred.total,
          contribution: c.contribution, margin: c.contribution_pct, status: c.provisional ? 'Provisional' : 'Final' };
      });
      return { columns: [C('number','Order'), C('revenue','Net revenue','money'), C('cost','Incurred','money'),
        C('contribution','Contribution','money'), C('margin','Margin %','number'), C('status','Status')], rows };
    }
  },
  unbilled_dispatches: {
    title: 'Unbilled dispatches', module: 'sales', permission: 'sales.sales_orders',
    run(user, { from, to }) {
      const w = sited(user, 'sales.sales_orders.view', 's');
      const rows = db.all(`SELECT d.number,s.number AS sale,d.date,p.currency,
        CAST(julianday(?) - julianday(d.date) AS INTEGER) age, SUM(ROUND(l.qty*b.unit_price)) value
        FROM dispatches d JOIN sales_orders s ON s.id=d.sales_order_id JOIN sites p ON p.id=s.site_id
        JOIN dispatch_lines l ON l.dispatch_id=d.id JOIN so_lines b ON b.id=l.so_line_id LEFT JOIN invoices i ON i.id=d.invoice_id
        WHERE ${w.sql} AND d.date BETWEEN ? AND ? AND (i.id IS NULL OR i.date>?) GROUP BY d.id ORDER BY d.date,d.id`,
      to, ...w.params, from, to, to);
      for (const row of rows) row.value = rupees(fx.toBase(row.value, fx.rate(row.currency)));
      return { columns: [C('number','Delivery note'), C('sale','Order'), C('date','Dispatch date'), C('age','Age in days','number'),
        C('value','Net sales value','money')], rows, totals: { number: 'Total', ...sum(rows, 'value') } };
    }
  },
  supplier_bills: {
    title: 'Supplier bills', module: 'finance', permission: 'finance.bills',
    run(user, { from, to }) {
      const w = sited(user, 'finance.bills.view', 'b');
      const rows = db.all(`SELECT b.number,b.bill_no,b.date,b.amount,b.status,b.note,p.number AS purchase,s.name AS supplier,x.currency
        FROM supplier_bills b JOIN purchase_orders p ON p.id=b.purchase_order_id JOIN suppliers s ON s.id=b.supplier_id
        JOIN sites x ON x.id=b.site_id WHERE ${w.sql} AND b.date BETWEEN ? AND ? ORDER BY b.date,b.id`, ...w.params, from, to);
      for (const row of rows) row.amount = rupees(fx.toBase(row.amount, fx.rate(row.currency)));
      return { columns: [C('bill_no','Supplier bill'), C('supplier','Supplier'), C('purchase','Purchase order'),
        C('amount','Amount','money'), C('status','Match state'), C('note','Note')], rows };
    }
  },
  profit_and_loss: {
    title: 'Profit and loss', module: 'finance', permission: 'finance.statements',
    run(user, { from, to }) {
      const rows = money(balances(user, from, to, ['income', 'expense']).map(r => ({ ...r, amount: r.type === 'income' ? r.credit - r.debit : r.debit - r.credit })), 'amount');
      const inc = rows.filter(r => r.type === 'income').reduce((s, r) => s + r.amount, 0);
      const exp = rows.filter(r => r.type === 'expense').reduce((s, r) => s + r.amount, 0);
      return { columns: [C('code', 'Code'), C('name', 'Account'), C('type', 'Type'), C('amount', 'Amount', 'money')], rows, totals: { name: 'Net profit', amount: Math.round((inc - exp) * 100) / 100 } };
    }
  },
  balance_sheet: {
    title: 'Balance sheet', module: 'finance', permission: 'finance.statements',
    run(user, { to }) {
      const all = balances(user, '0000-01-01', to, ['asset', 'liability', 'equity', 'income', 'expense']);
      const rows = all.filter(r => ['asset', 'liability', 'equity'].includes(r.type)).map(r => ({ ...r, amount: r.type === 'asset' ? r.debit - r.credit : r.credit - r.debit }));
      const earnings = all.filter(r => ['income', 'expense'].includes(r.type)).reduce((s, r) => s + r.credit - r.debit, 0);
      rows.push({ code: '3999', name: 'Retained earnings', type: 'equity', amount: earnings });
      return { columns: [C('type', 'Section'), C('code', 'Code'), C('name', 'Account'), C('amount', 'Balance', 'money')], rows: money(rows, 'amount') };
    }
  },
  trial_balance: {
    title: 'Trial balance', module: 'finance', permission: 'finance.statements',
    run(user, { from, to }) {
      const rows = money(balances(user, from, to, ['asset', 'liability', 'equity', 'income', 'expense']), 'debit', 'credit');
      return { columns: [C('code', 'Code'), C('name', 'Account'), C('debit', 'Debit', 'money'), C('credit', 'Credit', 'money')], rows, totals: { name: 'Total', ...sum(rows, 'debit', 'credit') } };
    }
  },
  revenue_by_product: {
    title: 'Revenue by product', module: 'sales', permission: 'sales.invoices',
    run(user, { from, to }) {
      const w = sited(user, 'sales.invoices.view', 'v');
      const rows = money(db.all(`SELECT i.name product, ROUND(SUM(l.qty),3) qty, SUM(l.amount * COALESCE(v.fx_rate, 1)) revenue, SUM(l.tax * COALESCE(v.fx_rate, 1)) tax FROM invoices v JOIN ${invoiceJoin('v')} JOIN items i ON i.id = l.item_id
        WHERE ${w.sql} AND v.date >= ? AND v.date <= ? GROUP BY i.id ORDER BY revenue DESC`, ...w.params, from, to), 'revenue', 'tax');
      return { columns: [C('product', 'Product'), C('qty', 'Quantity', 'number'), C('revenue', 'Revenue', 'money'), C('tax', fx.base() === 'INR' ? 'GST' : 'VAT', 'money')], rows, totals: { product: 'Total', ...sum(rows, 'qty', 'revenue', 'tax') } };
    }
  },
  receivables: {
    title: 'Receivables ageing', module: 'sales', permission: 'sales.invoices',
    run(user, { to }) {
      const w = sited(user, 'sales.invoices.view', 'v');
      const rows = money(db.all(`SELECT v.number, c.name customer, v.due_date, (v.total - v.paid) * COALESCE(v.fx_rate, 1) balance, CAST(MAX(0, julianday(?) - julianday(v.due_date)) AS INTEGER) days_overdue
        FROM invoices v JOIN customers c ON c.id = v.customer_id WHERE ${w.sql} AND v.paid < v.total AND v.date <= ? ORDER BY v.due_date`, to, ...w.params, to), 'balance');
      return { columns: [C('number', 'Invoice'), C('customer', 'Customer'), C('due_date', 'Due'), C('days_overdue', 'Days overdue', 'number'), C('balance', 'Balance', 'money')], rows, totals: { number: 'Total', ...sum(rows, 'balance') } };
    }
  },
  purchases: {
    title: 'Purchases by supplier', module: 'procurement', permission: 'procurement.purchase_orders',
    run(user, { from, to }) {
      const w = sited(user, 'procurement.purchase_orders.view', 'p');
      const rows = money(db.all(`SELECT s.name supplier, COUNT(*) orders, SUM(p.total) ordered, SUM(p.received_value) received, SUM(p.paid) paid FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id
        WHERE ${w.sql} AND p.date >= ? AND p.date <= ? AND p.status NOT IN('draft','cancelled','rejected') GROUP BY s.id ORDER BY ordered DESC`, ...w.params, from, to), 'ordered', 'received', 'paid');
      return { columns: [C('supplier', 'Supplier'), C('orders', 'Orders', 'number'), C('ordered', 'Ordered', 'money'), C('received', 'Received', 'money'), C('paid', 'Paid', 'money')], rows, totals: { supplier: 'Total', ...sum(rows, 'orders', 'ordered', 'received', 'paid') } };
    }
  },
  stock_on_hand: {
    title: 'Inventory on hand', module: 'inventory', permission: 'inventory.lots',
    run(user) {
      const w = sited(user, 'inventory.lots.view', 'l');
      const cost = rbac.can(user, 'inventory.cost.view');
      const rows = money(db.all(`SELECT s.name site, i.code, i.name item, i.uom, l.status, ROUND(SUM(l.qty),3) qty, SUM(l.qty * l.unit_cost) value FROM lots l JOIN items i ON i.id = l.item_id JOIN sites s ON s.id = l.site_id
        WHERE ${w.sql} AND l.qty > 0 GROUP BY s.id, i.id, l.status ORDER BY s.name, i.name`, ...w.params), 'value');
      const columns = [C('site', 'Site'), C('code', 'Code'), C('item', 'Item'), C('status', 'Status'), C('qty', 'Quantity', 'number'), C('uom', 'Unit')];
      if (!cost) return { columns, rows: rows.map(({ value, ...r }) => r) };
      return { columns: [...columns, C('value', 'Value at cost', 'money')], rows, totals: { site: 'Total', ...sum(rows, 'value') } };
    }
  },
  stock_movements: {
    title: 'Stock movements', module: 'inventory', permission: 'inventory.moves',
    run(user, { from, to }) {
      const w = sited(user, 'inventory.moves.view', 'm');
      const rows = db.all(`SELECT substr(m.at,1,10) date, i.name item, l.code lot, m.qty, i.uom, m.reason FROM stock_moves m JOIN items i ON i.id = m.item_id JOIN lots l ON l.id = m.lot_id
        WHERE ${w.sql} AND substr(m.at,1,10) >= ? AND substr(m.at,1,10) <= ? ORDER BY m.id DESC LIMIT 10000`, ...w.params, from, to);
      return { columns: [C('date', 'Date'), C('item', 'Item'), C('lot', 'Lot'), C('qty', 'Quantity', 'number'), C('uom', 'Unit'), C('reason', 'Reason')], rows };
    }
  },
  production: {
    title: 'Production performance', module: 'production', permission: 'production.work_orders',
    run(user, { from, to }) {
      const w = scope(user, 'production.work_orders.view', { site: 'w.site_id', owner: 'w.assignee_id' });
      const rows = db.all(`SELECT p.name line, i.name product, COUNT(*) orders, SUM(w.qty_planned) planned, SUM(w.qty_good) good, ROUND(100.0 * SUM(w.qty_good) / SUM(w.qty_planned), 1) attainment
        FROM work_orders w JOIN production_lines p ON p.id = w.line_id JOIN items i ON i.id = w.product_id
        WHERE ${w.sql} AND w.status = 'completed' AND w.completed_on >= ? AND w.completed_on <= ? GROUP BY p.id, i.id ORDER BY p.name`, ...w.params, from, to);
      return { columns: [C('line', 'Line'), C('product', 'Product'), C('orders', 'Orders', 'number'), C('planned', 'Planned', 'number'), C('good', 'Good', 'number'), C('attainment', 'Attainment %', 'number')], rows };
    }
  },
  material_plan: {
    title: 'Material requirements plan', module: 'production', permission: 'production.work_orders',
    run(user, { site_id }) {
      const siteId = Number(site_id) || user.site_id || db.val('SELECT MIN(id) FROM sites');
      if (!domain.covers(user, 'production.work_orders.view', { site_id: siteId })) throw forbidden();
      const cost = rbac.can(user, 'inventory.cost.view');
      const baseColumns = [C('item', 'Material'), C('uom', 'Unit'), C('on_hand', 'On hand', 'number'), C('inbound', 'On order', 'number'), C('demand', 'Open demand', 'number'), C('reorder_point', 'Reorder point', 'number'), C('suggest', 'Suggested order', 'number')];
      const rows = domain.mrp(siteId).filter(r => r.demand || r.suggest || r.inbound).map(r => {
        const out = Object.fromEntries(baseColumns.map(c => [c.key, r[c.key]]));
        if (cost) out.std_cost = rupees(r.std_cost);
        return out;
      });
      return { columns: cost ? [...baseColumns, C('std_cost', 'Standard cost', 'money')] : baseColumns, rows };
    }
  },
  maintenance: {
    title: 'Maintenance summary', module: 'maintenance', permission: 'maintenance.tickets',
    run(user, { from, to }) {
      const w = scope(user, 'maintenance.tickets.view', { site: 't.site_id', owner: 't.assignee_id' });
      const rows = db.all(`SELECT a.code, a.name asset, SUM(t.type='breakdown') breakdowns, SUM(t.type='preventive') preventive, SUM(t.status<>'closed') open,
        ROUND(AVG(CASE WHEN t.closed_at IS NOT NULL THEN (julianday(t.closed_at) - julianday(t.opened_at)) * 24 END), 1) hours
        FROM tickets t JOIN assets a ON a.id = t.asset_id WHERE ${w.sql} AND substr(t.opened_at,1,10) >= ? AND substr(t.opened_at,1,10) <= ? GROUP BY a.id ORDER BY breakdowns DESC`, ...w.params, from, to);
      return { columns: [C('code', 'Code'), C('asset', 'Asset'), C('breakdowns', 'Breakdowns', 'number'), C('preventive', 'Preventive', 'number'), C('open', 'Open', 'number'), C('hours', 'Mean hours to close', 'number')], rows };
    }
  },
  employees: {
    title: 'Employee register', module: 'hr', permission: 'hr.employees',
    run(user) {
      const w = scope(user, 'hr.employees.view', { site: 'e.site_id', department: 'e.department_id', owner: 'e.user_id' });
      const rows = db.all(`SELECT e.code, e.name, d.name department, s.name site, e.designation, e.join_date, e.monthly_salary salary FROM employees e JOIN departments d ON d.id = e.department_id JOIN sites s ON s.id = e.site_id WHERE ${w.sql} AND e.active = 1 ORDER BY e.code`, ...w.params);
      const columns = [C('code', 'Code'), C('name', 'Name'), C('department', 'Department'), C('site', 'Site'), C('designation', 'Designation'), C('join_date', 'Joined')];
      if (!rbac.can(user, 'hr.salary.view')) return { columns, rows: rows.map(({ salary, ...r }) => r) };
      return { columns: [...columns, C('salary', 'Monthly salary', 'money')], rows: money(rows, 'salary') };
    }
  },
  attendance: {
    title: 'Attendance summary', module: 'hr', permission: 'hr.attendance',
    run(user, { from, to }) {
      const w = scope(user, 'hr.attendance.view', { site: 'a.site_id', department: 'a.department_id', owner: 'e.user_id' });
      const rows = db.all(`SELECT e.code, e.name, SUM(a.status='present') present, SUM(a.status='half_day') half, SUM(a.status='absent') absent, SUM(a.status IN('leave','unpaid_leave')) leave
        FROM attendance a JOIN employees e ON e.id = a.employee_id WHERE ${w.sql} AND a.date >= ? AND a.date <= ? GROUP BY e.id ORDER BY e.code`, ...w.params, from, to);
      return { columns: [C('code', 'Code'), C('name', 'Name'), C('present', 'Present', 'number'), C('half', 'Half days', 'number'), C('absent', 'Absent', 'number'), C('leave', 'Leave', 'number')], rows };
    }
  },
  payroll: {
    title: 'Payroll register', module: 'hr', permission: 'hr.payroll',
    run(user, { from, to }) {
      const w = sited(user, 'hr.payroll.view', 'r');
      const raw = db.all(`SELECT r.period, e.code, e.name, e.user_id, p.gross, p.deductions, p.net, r.status FROM payslips p JOIN payroll_runs r ON r.id = p.run_id JOIN employees e ON e.id = p.employee_id
        WHERE ${w.sql} AND r.period >= ? AND r.period <= ? ORDER BY r.period DESC, e.code`, ...w.params, from.slice(0, 7), to.slice(0, 7));
      const amounts = rbac.can(user, 'hr.salary.view') || raw.some(r => r.user_id === user.id);
      const rows = raw.map(({ user_id, gross, deductions, net, ...r }) => amounts && (rbac.can(user, 'hr.salary.view') || user_id === user.id)
        ? { ...r, gross: rupees(gross), deductions: rupees(deductions), net: rupees(net) }
        : r);
      const baseColumns = [C('period', 'Month'), C('code', 'Code'), C('name', 'Name'), C('status', 'Status')];
      const amountColumns = [C('gross', 'Gross', 'money'), C('deductions', 'Deductions', 'money'), C('net', 'Net', 'money')];
      return amounts
        ? { columns: [C('period', 'Month'), C('code', 'Code'), C('name', 'Name'), ...amountColumns, C('status', 'Status')], rows, totals: { period: 'Total', ...sum(rows, 'gross', 'deductions', 'net') } }
        : { columns: baseColumns, rows };
    }
  },
  cash_forecast: {
    title: 'Cash forecast (13 weeks)', module: 'finance', permission: 'finance.statements',
    run(user, { to }) {
      const so = sited(user, 'finance.statements.view', 'o');
      const inv = sited(user, 'finance.statements.view', 'v');
      const po = sited(user, 'finance.statements.view', 'p');
      const ex = sited(user, 'finance.statements.view', 'x');
      const jw = sited(user, 'finance.statements.view', 'j');
      const week = date => Math.max(0, Math.floor((new Date(date) - new Date(to)) / 6048e5));
      const inflow = Array(13).fill(0), outflow = Array(13).fill(0);
      for (const r of db.all(`SELECT v.due_date d, (v.total - v.paid) * COALESCE(v.fx_rate, 1) amt FROM invoices v WHERE ${inv.sql} AND v.paid < v.total`, ...inv.params)) if (week(r.d) < 13) inflow[week(r.d)] += r.amt;
      for (const r of db.all(`SELECT COALESCE(p.expected_date, p.date) d, p.total - p.paid amt FROM purchase_orders p WHERE ${po.sql} AND p.status IN('approved','part_received','received') AND p.paid < p.total`, ...po.params)) if (week(r.d) < 13) outflow[week(r.d)] += r.amt;
      for (const order of db.all(`SELECT COALESCE(o.due_date, o.date) d, o.total, s.currency FROM sales_orders o JOIN sites s ON s.id = o.site_id
        WHERE ${so.sql} AND o.status = 'part_dispatched' AND NOT EXISTS (SELECT 1 FROM invoices v WHERE v.sales_order_id = o.id)`, ...so.params)) {
        if (week(order.d) < 13) inflow[week(order.d)] += fx.toBase(order.total, fx.rate(order.currency));
      }
      const payroll = db.val(`SELECT COALESCE(SUM(e.monthly_salary), 0) FROM employees e WHERE e.active = 1 AND ${sited(user, 'finance.statements.view', 'e').sql}`, ...sited(user, 'finance.statements.view', 'e').params);
      const recurring = db.val(`SELECT COALESCE(SUM(x.amount), 0) / 3.0 FROM expenses x WHERE ${ex.sql} AND x.status = 'approved' AND x.date > ? AND x.date <= ?`, ...ex.params, addDays(to, -91), to);
      let balance = db.val(`SELECT COALESCE(SUM(l.debit - l.credit), 0) FROM journal_lines l JOIN journals j ON j.id = l.journal_id JOIN accounts a ON a.id = l.account_id WHERE ${jw.sql} AND a.code = '1000' AND j.date <= ?`, ...jw.params, to);
      const rows = inflow.map((inn, i) => {
        const out = outflow[i] + (payroll + recurring) * 12 / 52;
        balance += inn - out;
        return { week: addDays(to, i * 7), inflow: inn, outflow: out, net: inn - out, closing_balance: balance, basis: 'estimate' };
      });
      return { columns: [C('week', 'Week from'), C('inflow', 'Inflow', 'money'), C('outflow', 'Outflow', 'money'), C('net', 'Net', 'money'), C('closing_balance', 'Closing balance', 'money'), C('basis', 'Basis')], rows: money(rows, 'inflow', 'outflow', 'net', 'closing_balance') };
    }
  },
  spend_forecast: {
    title: 'Spend forecast (3 months)', module: 'finance', permission: 'finance.statements',
    run(user, { to }) {
      const w = sited(user, 'finance.statements.view', 'x');
      const monthly = db.all(`SELECT a.name category, substr(x.date,1,7) ym, SUM(x.amount) amt FROM expenses x JOIN accounts a ON a.id = x.account_id WHERE ${w.sql} AND x.status = 'approved' AND x.date <= ? GROUP BY a.id, ym`, ...w.params, to);
      const ym = k => { const d = new Date(to.slice(0, 7) + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + k); return d.toISOString().slice(0, 7); };
      const rows = [];
      for (const category of [...new Set(monthly.map(r => r.category))].sort()) {
        const amt = m => monthly.find(r => r.category === category && r.ym === m)?.amt || 0;
        const trailing = [1, 2, 3, 4, 5, 6].reduce((s, k) => s + amt(ym(-k)), 0) / 6;
        const lastYear = Array.from({ length: 12 }, (_, k) => amt(ym(-12 + k)));
        const yearAvg = lastYear.reduce((s, v) => s + v, 0) / 12;
        for (const k of [1, 2, 3]) {
          const index = yearAvg && amt(ym(k - 12)) ? amt(ym(k - 12)) / yearAvg : 1;
          rows.push({ month: ym(k), category, trailing_avg: trailing, seasonal_index: Math.round(index * 100) / 100, forecast: trailing * index, basis: 'estimate' });
        }
      }
      return { columns: [C('month', 'Month'), C('category', 'Category'), C('trailing_avg', '6-month average', 'money'), C('seasonal_index', 'Seasonal index', 'number'), C('forecast', 'Forecast', 'money'), C('basis', 'Basis')], rows: money(rows, 'trailing_avg', 'forecast'), totals: { month: 'Total', forecast: Math.round(rows.reduce((s, r) => s + r.forecast, 0) * 100) / 100 } };
    }
  },
  budget_vs_actual: {
    title: 'Budget vs actual', module: 'finance', permission: 'finance.statements',
    run(user, { from, to }) {
      const months = Math.max(1, (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1);
      const rows = money(balances(user, from, to, ['expense']).filter(r => BUDGETS[r.code]).map(r => {
        const budget = BUDGETS[r.code] * 100 * months, actual = r.debit - r.credit;
        return { code: r.code, category: r.name, budget, actual, variance: budget - actual, variance_pct: Math.round((budget - actual) / budget * 1000) / 10 };
      }), 'budget', 'actual', 'variance');
      return { columns: [C('code', 'Code'), C('category', 'Category'), C('budget', 'Budget', 'money'), C('actual', 'Actual', 'money'), C('variance', 'Variance (under)/over', 'money'), C('variance_pct', 'Variance %', 'number')], rows, totals: { category: 'Total', ...sum(rows, 'budget', 'actual', 'variance') } };
    }
  },
  supplier_spend: {
    title: 'Supplier spend (12 months)', module: 'procurement', permission: 'procurement.purchase_orders',
    run(user, { to }) {
      const w = sited(user, 'procurement.purchase_orders.view', 'p');
      const rows = money(db.all(`SELECT s.name supplier, s.city, SUM(CASE WHEN p.date > ? THEN p.received_value ELSE 0 END) spend_12m,
        SUM(CASE WHEN p.status IN('pending_approval','approved','part_received') THEN p.total - p.received_value ELSE 0 END) open_po_value,
        ROUND(100.0 * SUM(r.first <= p.expected_date) / NULLIF(COUNT(r.first), 0), 1) on_time_pct
        FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id
        LEFT JOIN (SELECT ref_id, MIN(substr(at,1,10)) first FROM stock_moves WHERE ref_type = 'purchase_orders' AND reason = 'receipt' GROUP BY ref_id) r ON r.ref_id = p.id
        WHERE ${w.sql} AND p.date <= ? AND p.status NOT IN('draft','cancelled','rejected') GROUP BY s.id ORDER BY spend_12m DESC`, addDays(to, -365), ...w.params, to), 'spend_12m', 'open_po_value');
      return { columns: [C('supplier', 'Supplier'), C('city', 'City'), C('spend_12m', 'Spend, 12 months', 'money'), C('open_po_value', 'Open orders', 'money'), C('on_time_pct', 'On time %', 'number')], rows, totals: { supplier: 'Total', ...sum(rows, 'spend_12m', 'open_po_value') } };
    }
  },
  audit_trail: {
    title: 'Audit trail', module: 'admin', permission: 'admin.audit',
    run(user, { from, to }) {
      const rows = db.all(`SELECT a.at, COALESCE(u.name, 'System') user, a.action, a.entity, a.entity_id record, a.detail, a.ip FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
        WHERE substr(a.at,1,10) >= ? AND substr(a.at,1,10) <= ? ORDER BY a.id DESC LIMIT 10000`, from, to);
      return { columns: [C('at', 'When'), C('user', 'User'), C('action', 'Action'), C('entity', 'Record type'), C('record', 'Id', 'number'), C('detail', 'Detail'), C('ip', 'Address')], rows };
    }
  }
};

const catalog = user => Object.entries(REPORTS)
  .filter(([key, r]) => rbac.can(user, `${r.permission}.view`) && (r.requires || []).every(p => rbac.can(user, p))
    && (key !== 'material_plan' || ['org', 'site'].some(s => rbac.scopes(user, 'production.work_orders.view').has(s))))
  .map(([key, r]) => ({ key, title: r.title, module: r.module, export: rbac.can(user, `${r.permission}.export`) }));

function runReport(user, key, query) {
  const def = Object.hasOwn(REPORTS, key) ? REPORTS[key] : null;
  if (!def) throw notFound('Unknown report');
  rbac.require(user, `${def.permission}.view`);
  for (const permission of def.requires || []) rbac.require(user, permission);
  const valid = (v, d) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : d);
  const to = valid(query.to, today());
  const from = valid(query.from, to.slice(0, 4) + '-01-01');
  if (from > to) throw bad('The start date is after the end date');
  const out = def.run(user, { ...query, from, to });
  return { key, currency: fx.base(), title: def.title, subtitle: `${from} to ${to}. Amounts in ${fx.base()}.`, permission: def.permission, ...out };
}

/** Flat table of a resource list, for exporting any screen. */
function listTable(ctx, key, query) {
  const res = crud.resource(key);
  const { rows, total } = crud.list(ctx, key, query, { action: 'export', all: true });
  const fields = crud.fieldsForRows(ctx.user, res).filter(f => f.type !== 'textarea');
  const columns = [...fields.map(f => C(f.name, f.label, f.type)), ...Object.entries(res.computed || {}).map(([k, c]) => C(k, c.label, 'number'))];
  return {
    title: res.label, currency: fx.base(),
    subtitle: `${rows.length} of ${total} records`,
    columns,
    rows: rows.map(r => ({ ...r, ...r._labels }))
  };
}

function deliveryNote(doc) {
  const rows = db.all(`SELECT i.name item, l.code batch, dl.qty, i.uom FROM dispatch_lines dl
    JOIN lots l ON l.id = dl.lot_id JOIN items i ON i.id = l.item_id WHERE dl.dispatch_id = ? ORDER BY dl.id`, doc.id);
  return { name: doc.number, title: 'Delivery note ' + doc.number,
    meta: [['Date', doc.date], ['Billing', doc.invoice_id ? 'Invoiced' : 'Unbilled']],
    columns: [C('item', 'Item'), C('batch', 'Batch'), C('qty', 'Quantity', 'number'), C('uom', 'Unit')], rows };
}

function congoInvoice(doc, site, buyer) {
  const lines = db.all(`SELECT l.*, i.name item FROM invoices v JOIN ${invoiceJoin('v')} JOIN items i ON i.id = l.item_id WHERE v.id = ? ORDER BY l.id`, doc.id);
  const rows = lines.map(l => ({ item: l.item, qty: l.qty, price: l.unit_price / 100, net: l.amount / 100,
    excise: (l.excise || 0) / 100, vat_rate: l.gst_rate, vat: l.tax / 100 }));
  const rate = doc.usd_rate || fx.usdRate();
  const notes = [];
  if (hasTable('dispatches')) {
    for (const d of db.all('SELECT * FROM dispatches WHERE invoice_id = ? ORDER BY id', doc.id)) {
      const batches = hasTable('dispatch_lines') ? deliveryNote(d).rows.map(r => r.batch) : [];
      notes.push(['Delivery note ' + d.number, ...new Set(batches)].join(' / '));
    }
  }
  notes.push(doc.fiscal_device && doc.fiscal_code ? 'Fiscal certification: ' + doc.fiscal_device + ' / ' + doc.fiscal_code : 'Fiscal certification: pending');
  return { name: doc.number, title: 'Tax Invoice ' + doc.number, currency: 'CDF',
    meta: [['Date', doc.date], ['Seller', site.name], ['Seller address', site.address], ['RCCM', site.rccm], ['Seller NIF', site.tax_id],
      ['Buyer', buyer.name], ['Buyer address', buyer.address], ['Buyer NIF', buyer.gstin]].map(([k, v]) => [k, v || 'Not recorded']),
    columns: [C('item', 'Item'), C('qty', 'Qty', 'number'), C('price', 'Unit price', 'money'), C('net', 'Net', 'money'),
      C('excise', 'Excise', 'money'), C('vat_rate', 'VAT %', 'number'), C('vat', 'VAT', 'money')], rows,
    summary: [['Net', doc.subtotal / 100], ['Excise', (doc.excise ?? lines.reduce((n, l) => n + (l.excise || 0), 0)) / 100],
      ['VAT', lines.reduce((n, l) => n + l.tax, 0) / 100], ['Total (CDF)', doc.total / 100],
      ['USD equivalent', 'USD ' + (doc.total / (100 * rate)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })],
      ['CDF per USD', String(rate)]], notes };
}

/** Printable document for one invoice, order, quotation or payslip. */
function documentTable(ctx, key, id) {
  const res = crud.resource(key);
  if (!res.pdf) throw notFound('This record has no printable form');
  rbac.require(ctx.user, `${res.perm}.export`);
  const document = crud.find(ctx, res, id, 'export');
  if (key === 'dispatches') return deliveryNote(document);
  const { record } = crud.detail(ctx, key, id);
  const L = record._labels || {};

  if (key === 'payslips') {
    if (!['gross', 'deductions', 'net'].every(field => Object.hasOwn(record, field))) {
      throw forbidden('Payslip amounts are restricted');
    }
    const emp = db.get('SELECT * FROM employees WHERE id = ?', record.employee_id);
    const run = db.get('SELECT period, number FROM payroll_runs WHERE id = ?', record.run_id);
    return {
      name: `payslip-${run.period}-${emp.code}`, currency: fx.base(), title: `Payslip for ${run.period}`,
      meta: [['Employee', `${emp.name} (${emp.code})`], ['Designation', emp.designation], ['Payroll run', run.number]],
      columns: [C('item', 'Component'), C('amount', `Amount (${fx.base()})`, 'money')],
      rows: [{ item: 'Gross monthly salary', amount: record.gross }, { item: `Unpaid days: ${record.unpaid_days}`, amount: -record.deductions }],
      totals: { item: 'Net pay', amount: record.net }
    };
  }

  const partyTable = res.key === 'purchase_orders' ? 'suppliers' : 'customers';
  const party = db.get(`SELECT * FROM ${partyTable} WHERE id = ?`, record.customer_id ?? record.supplier_id);
  const site = db.get('SELECT * FROM sites WHERE id = ?', record.site_id);
  const currency = record.currency || site.currency || (site.country === 'CD' ? 'CDF' : String(site.country).toUpperCase() === 'AE' ? 'AED' : String(site.country).toUpperCase() === 'GB' ? 'GBP' : 'INR');
  if (site.country === 'CD' && key === 'invoices') return congoInvoice(document, site, party);
  const title = key === 'invoices' ? (site.country === 'GB' ? 'VAT Invoice' : 'Tax Invoice') : { sales_orders: 'Sales order', quotations: 'Quotation', purchase_orders: 'Purchase order' }[key];
  const stored = key === 'invoices' && hasTable('invoice_lines')
    ? db.all('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY id', id)
    : res.lines ? db.all(`SELECT * FROM ${res.lines.table} WHERE parent_id = ? ORDER BY id`, id) : null;
  const documentLines = stored ? stored.map(l => ({ ...l, unit_price: l.unit_price / 100, amount: l.amount / 100, excise: (l.excise || 0) / 100 })) : record.lines;
  const lines = documentLines.map(l => {
    const item = db.get('SELECT name, hsn, uom FROM items WHERE id = ?', l.item_id);
    return { excise: l.excise || 0, item: item.name, hsn: item.hsn, qty: l.qty, uom: item.uom, price: l.unit_price, gst: l.gst_rate, amount: l.amount ?? Math.round(l.qty * l.unit_price * 100) / 100 };
  });
  const subtotal = record.subtotal ?? Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
  const total = record.total;
  let breakdown = [];
  if (key === 'invoices') {
    const raw = db.val('SELECT tax_breakdown FROM invoices WHERE id = ?', id);
    try { breakdown = raw ? JSON.parse(raw) : []; } catch { breakdown = []; }
    if (!Array.isArray(breakdown)) breakdown = breakdown.breakdown || [];
  }
  const excise = Math.round(lines.reduce((n, l) => n + l.excise, 0) * 100) / 100;
  const tax = key === 'invoices'
    ? (breakdown.length ? breakdown.map(x => [x.label || x.code, x.amount / 100]) : [['CGST', record.cgst], ['SGST', record.sgst], ['IGST', record.igst]].filter(x => x[1]))
    : [...(excise ? [['Excise', excise]] : []), [site.country === 'CD' ? 'VAT' : 'GST', Math.round((total - subtotal - excise) * 100) / 100]];
  const notes = key === 'invoices'
    ? (site.country === 'IN' && breakdown.some(x => x.label === 'IGST 0% (export under LUT)')
      ? ['Supply meant for export under LUT without payment of IGST']
      : (site.country === 'AE' || site.country === 'GB') && breakdown.some(x => x.rate === 0) ? ['Zero-rated export'] : [])
    : [];
  const taxLabel = site.country === 'CD' ? 'NIF' : site.country === 'AE' ? 'TRN' : site.country === 'GB' ? 'VAT reg. no.' : 'GSTIN';
  return {
    name: `${record.number}`, title: `${title} ${record.number}`, currency,
    meta: [
      [key === 'purchase_orders' ? 'Supplier' : 'Bill to', party.name],
      ['City', `${party.city || ''} ${party.state || ''}`.trim()],
      [taxLabel, party.gstin || 'Not recorded'],
      ['From', `${site.name}, ${site.city || ''}`],
      [taxLabel, site.tax_id || 'Not recorded'],
      ['Date', record.date],
      ...(record.due_date ? [['Due date', record.due_date]] : []),
      ...(record.status ? [['Status', record.status.replace('_', ' ')]] : [])
    ],
    columns: [C('item', 'Item'), C('hsn', 'HSN'), C('qty', 'Qty', 'number'), C('uom', 'Unit'), C('price', 'Rate', 'money'), ...(excise ? [C('excise', 'Excise', 'money')] : []), C('gst', site.country === 'CD' ? 'VAT %' : key === 'invoices' && site.country !== 'IN' ? 'Tax rate %' : 'GST %', 'number'), C('amount', 'Amount', 'money')],
    rows: lines,
    summary: [['Taxable value (' + currency + ')', subtotal], ...tax, ['Total (' + currency + ')', total]],
    notes,
    note: L
  };
}

/* ---------- plant screens ---------- */

const seesPlant = user => ['org', 'site'].some(x => rbac.scopes(user, 'production.work_orders.view').has(x));

const homeKind = user => {
  const can = p => rbac.can(user, p);
  const scope = p => rbac.scopes(user, p);
  if (user.level === 1) return 'decision';
  if (can('finance.statements.view') && scope('finance.statements.view').has('org')) return 'close';
  if (can('quality.inspections.edit')) return 'release';
  if (can('hr.employees.create')) return 'people';
  if (can('sales.sales_orders.create')) return 'cashflow';
  if (can('procurement.suppliers.create')) return 'replenishment';
  if (can('production.lines.edit')) return 'command';
  if (can('production.lines.control')) return 'shift';
  if (can('maintenance.tickets.edit') && !can('production.lines.control')) return 'dispatch';
  return 'shift-worker';
};

const monthName = period => {
  const date = new Date(`${period}-01T00:00:00Z`);
  return Number.isNaN(date.valueOf()) ? period : new Intl.DateTimeFormat(fx.base() === 'INR' ? 'en-IN' : 'en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(date);
};
const dayName = date => {
  const value = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(value.valueOf()) ? date : new Intl.DateTimeFormat(fx.base() === 'INR' ? 'en-IN' : 'en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(value);
};
const approvalDocument = a => {
  if (a.entity === 'expenses') {
    const row = db.get('SELECT e.number, s.name site FROM expenses e LEFT JOIN sites s ON s.id = e.site_id WHERE e.id = ?', a.entity_id);
    return { title: row ? `Expense ${row.number} · ${row.site || 'Site pending'}` : `Expense #${a.entity_id}`, amountLabel: rupees(a.amount || 0) };
  }
  if (a.entity === 'payroll_runs') {
    const row = db.get('SELECT period FROM payroll_runs WHERE id = ?', a.entity_id);
    return { title: row ? `Payroll run · ${monthName(row.period)}` : `Payroll run #${a.entity_id}`, amountLabel: rupees(a.amount || 0) };
  }
  if (a.entity === 'purchase_orders') {
    const row = db.get('SELECT p.number, s.name site FROM purchase_orders p LEFT JOIN sites s ON s.id = p.site_id WHERE p.id = ?', a.entity_id);
    return { title: row ? `Purchase order ${row.number} · ${row.site || 'Site pending'}` : `Purchase order #${a.entity_id}`, amountLabel: rupees(a.amount || 0) };
  }
  if (a.entity === 'leave_requests') {
    const row = db.get('SELECT from_date, to_date FROM leave_requests WHERE id = ?', a.entity_id);
    const days = row ? Math.round((Date.parse(row.to_date) - Date.parse(row.from_date)) / 864e5) + 1 : null;
    return { title: row ? `Leave · ${days} ${days === 1 ? 'day' : 'days'} from ${dayName(row.from_date)}` : `Leave #${a.entity_id}`, amountLabel: '' };
  }
  return { title: a.title || `${a.entity} #${a.entity_id}`, amountLabel: rupees(a.amount || 0) };
};

const approvalSummary = user => {
  const all = db.all(`SELECT a.*, u.name requester, d.name decider
    FROM approvals a JOIN users u ON u.id = a.requested_by LEFT JOIN users d ON d.id = a.decided_by
    ORDER BY a.status = 'pending' DESC, a.id DESC LIMIT 300`);
  const view = a => {
    const age = Math.max(0, (Date.now() - Date.parse(a.at || Date.now())) / 864e5);
    const entity = a.entity === 'leave_requests' ? 'leave' : a.entity;
    const document = approvalDocument(a);
    return { ...a, amount: rupees(a.amount || 0), amountLabel: document.amountLabel, age_days: Math.round(age), priority: Math.round((a.amount || 0) * (1 + age / 30)), entity, title: document.title };
  };
  return {
    toDecide: all.filter(a => !domain.whyNotDecide(user, a)).map(view).sort((a, b) => b.priority - a.priority),
    history: all.filter(a => a.requester === user.name || a.decider === user.name).map(view)
  };
};

/* Read-only, already-scoped quality exceptions for the home screen and Visio. */
const qualitySummary = (user, lines = []) => {
  const out = { quarantine: [], deviations: [], stoppedLines: [] };
  if (rbac.can(user, 'inventory.lots.view')) {
    const w = sited(user, 'inventory.lots.view', 'l');
    out.quarantine = db.all(`SELECT l.id, l.site_id, l.code title, i.name product, l.made_on date, l.status, l.qty
      FROM lots l JOIN items i ON i.id = l.item_id
      WHERE ${w.sql} AND l.status IN ('quarantine', 'blocked') AND l.qty > 0 ORDER BY l.made_on LIMIT 8`, ...w.params);
  }
  if (rbac.can(user, 'quality.deviations.view')) {
    const w = sited(user, 'quality.deviations.view', 'd');
    out.deviations = db.all(`SELECT d.id, d.number title, d.title sub, d.due_date date, d.status
      FROM deviations d WHERE ${w.sql} AND d.status <> 'closed' ORDER BY d.due_date LIMIT 8`, ...w.params);
  }
  out.stoppedLines = lines.filter(line => line.status === 'down').map(line => ({
    title: line.name, sub: line.issue || 'Line stopped', status: 'blocked', link: 'plant'
  }));
  return out;
};

const rowsByStatus = rows => rows.reduce((out, row) => {
  const key = row.status || 'open';
  (out[key] ||= []).push(row);
  return out;
}, {});

/* Company figures for one period, from the same ledger balances as the profit and loss report.
   Purchase commitments and supplier payments are not in the cost. Only finance with organisation scope gets this. */
function companyFigures(user) {
  if (!rbac.can(user, 'finance.statements.view') || !rbac.scopes(user, 'finance.statements.view').has('org')) return null;
  const to = today();
  const from = to.slice(0, 7) + '-01';
  const rows = balances(user, from, to, ['income', 'expense']);
  const revenue = rows.filter(r => r.type === 'income').reduce((t, r) => t + r.credit - r.debit, 0);
  const cost = rows.filter(r => r.type === 'expense').reduce((t, r) => t + r.debit - r.credit, 0);
  const collected = db.val("SELECT COALESCE(SUM(p.amount * COALESCE(i.fx_rate, 1)), 0) FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE p.direction = 'in' AND p.date >= ? AND p.date <= ?", from, to);
  const outstanding = db.val("SELECT COALESCE(SUM((total - paid) * COALESCE(fx_rate, 1)), 0) FROM invoices WHERE paid < total AND status <> 'cancelled'");
  return { period: { from, to }, currency: fx.base(), revenue: rupees(revenue), cost: rupees(cost), collected: rupees(collected), outstanding: rupees(outstanding) };
}

/* Received purchase orders whose value is not yet covered by matched bills, and bills that did not match. */
function billsToMatch(user) {
  if (!rbac.can(user, 'finance.bills.view')) return null;
  const w = sited(user, 'finance.bills.view', 'p');
  const orders = db.all(`SELECT * FROM (SELECT p.id, p.number, s.name supplier, x.currency, p.expected_date, p.received_value,
      COALESCE((SELECT SUM(b.amount) FROM supplier_bills b WHERE b.purchase_order_id = p.id AND b.status = 'matched'), 0) matched
    FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id JOIN sites x ON x.id = p.site_id WHERE ${w.sql}) WHERE received_value > matched ORDER BY expected_date, id LIMIT 6`, ...w.params)
    .map(r => ({ id: r.id, number: r.number, supplier: r.supplier, expected_date: r.expected_date, currency: r.currency, uncovered: rupees(fx.toBase(r.received_value - r.matched, fx.rate(r.currency))) }));
  const bw = sited(user, 'finance.bills.view', 'b');
  const mismatched = db.all(`SELECT b.id, b.number, s.name supplier, x.currency, b.amount, b.status FROM supplier_bills b JOIN suppliers s ON s.id = b.supplier_id JOIN sites x ON x.id = b.site_id
    WHERE ${bw.sql} AND b.status = 'mismatch' ORDER BY b.id DESC LIMIT 6`, ...bw.params)
    .map(r => ({ id: r.id, number: r.number, supplier: r.supplier, status: r.status, amount: rupees(fx.toBase(r.amount, fx.rate(r.currency))) }));
  return { orders, mismatched };
}

function homePayload(user, base) {
  const kind = homeKind(user);
  const approvals = approvalSummary(user);
  const home = {
    kind,
    approvals: { count: approvals.toDecide.length + require('./freight').pending(user).length, history: approvals.history.length, rows: approvals.toDecide.slice(0, 8) },
    kpis: base.kpis.slice(0, 5),
    pulse: base.charts.filter(c => ['trend', 'compare', 'stock'].includes(c.type)).slice(0, 3),
    metricSeries: base.metricSeries || {},
    exceptions: base.lists.flatMap(l => l.rows.map(row => ({ ...row, source: l.title, link: l.link }))).slice(0, 8),
    quality: qualitySummary(user, base.lines)
  };

  if (kind === 'decision') {
    home.title = 'Decision desk';
    home.subtitle = 'The few decisions that need your attention first.';
    home.company = companyFigures(user);
    home.inbox = approvals.toDecide.slice(0, 8).map(a => ({ ...a, sub: `${a.requester} · ${a.status}` }));
    home.exceptions = home.quality.stoppedLines;
    home.plants = base.lines.map(l => ({ id: l.id, name: l.name, site: l.site, status: l.status, issue: l.issue }));
    return home;
  }

  if (kind === 'close') {
    const recv = REPORTS.receivables.run(user, { to: today() }).rows;
    const ageing = [['0–30', 0], ['31–60', 0], ['61–90', 0], ['90+', 0]];
    recv.forEach(r => { const d = r.days_overdue || 0; ageing[d <= 30 ? 0 : d <= 60 ? 1 : d <= 90 ? 2 : 3][1] += r.balance; });
    const due = addDays(today(), 7);
    home.title = 'Close cockpit';
    home.subtitle = 'Cash, collections, and the work that closes the month.';
    home.kpis = base.kpis.filter(k => ['Open receivables', 'Overdue', 'Profit this month', 'Bank balance'].includes(k.label));
    home.pulse = home.pulse.filter(p => p.type !== 'stock');
    const cash = db.all("SELECT a.code, SUM(l.debit - l.credit) value FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.code IN ('1000','1100','2000') GROUP BY a.code");
    home.cash = { bank: rupees(cash.find(r => r.code === '1000')?.value || 0), receivable: rupees(cash.find(r => r.code === '1100')?.value || 0), payable: rupees(-(cash.find(r => r.code === '2000')?.value || 0)) };
    home.ageing = ageing.map(([label, value]) => ({ label, value: Math.round(value * 100) / 100 }));
    home.receivables = { open: Math.round(recv.reduce((s, r) => s + r.balance, 0) * 100) / 100, overdue: Math.round(recv.filter(r => r.days_overdue > 0).reduce((s, r) => s + r.balance, 0) * 100) / 100 };
    home.payables = db.all(`SELECT p.id, p.number title, s.name sub, p.expected_date date, p.total amount, p.status FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id WHERE p.status NOT IN ('received','cancelled') AND p.expected_date <= ? ORDER BY p.expected_date LIMIT 6`, due).map(r => ({ ...r, amount: rupees(r.amount) }));
    home.payroll = db.all('SELECT period, status FROM payroll_runs ORDER BY period DESC, id DESC LIMIT 3');
    home.inbox = approvals.toDecide.filter(a => a.entity === 'expenses' || a.entity === 'payroll_runs').slice(0, 6);
    home.company = companyFigures(user);
    home.bills_to_match = billsToMatch(user);
    const pw = sited(user, 'procurement.purchase_orders.view', 'p');
    home.supplier_dues = db.all(`SELECT p.id, p.number, s.name supplier, x.currency, p.expected_date, p.received_value - p.paid due FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id JOIN sites x ON x.id = p.site_id WHERE ${pw.sql} AND p.received_value > p.paid ORDER BY p.expected_date, p.id LIMIT 4`, ...pw.params).map(r => ({ ...r, due: rupees(r.due) }));
    const iw = sited(user, 'sales.invoices.view', 't');
    home.receipts_due = db.all(`SELECT t.id, t.number, c.name customer, t.currency, t.due_date, t.status, t.total - t.paid due FROM invoices t JOIN customers c ON c.id = t.customer_id WHERE ${iw.sql} AND t.paid < t.total AND t.status <> 'cancelled' ORDER BY t.due_date, t.id LIMIT 4`, ...iw.params).map(r => ({ ...r, due: rupees(r.due) }));
    return home;
  }

  if (kind === 'replenishment') {
    const rw = scope(user, 'operations.requests.view', { site: 'r.site_id', owner: 'r.created_by' });
    const requests = db.all(`SELECT r.id, r.number title, r.description sub, r.status, r.needed_by date, r.po_id, s.name supplier, q.lead_days, q.id quote_id
      FROM requests r LEFT JOIN request_quotes q ON q.request_id = r.id LEFT JOIN suppliers s ON s.id = q.supplier_id
      WHERE ${rw.sql} AND r.status NOT IN ('cancelled','fulfilled') ORDER BY r.needed_by, r.id`, ...rw.params);
    const orders = db.all(`SELECT p.id, p.number title, s.name supplier, p.expected_date date, p.status, p.allocation FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id WHERE p.status NOT IN ('received','cancelled') ORDER BY p.expected_date, p.id LIMIT 40`);
    home.title = 'Replenishment board';
    home.subtitle = 'Keep the next run supplied and the promises visible.';
    home.lanes = [
      { label: 'Requested', rows: requests.filter(r => !r.quote_id && !r.po_id) },
      { label: 'Quoted', rows: requests.filter(r => r.quote_id && !r.po_id) },
      { label: 'PO raised', rows: [...requests.filter(r => r.po_id), ...orders.filter(r => r.status === 'approved' && r.allocation !== 'pending')] },
      { label: 'Awaiting plant', rows: orders.filter(r => r.allocation === 'pending') },
      { label: 'Arriving', rows: orders.filter(r => r.date && r.date >= today() && r.status !== 'draft' && r.allocation !== 'pending') }
    ].map(l => ({ ...l, rows: l.rows.slice(0, 8) }));
    home.risk = (base.charts.find(c => c.type === 'stock')?.data || []).filter(x => x.target > 0 && x.value / x.target <= 1.5).sort((a, b) => a.value / a.target - b.value / b.target);
    home.etas = orders.filter(r => r.date).slice(0, 6);
    return home;
  }

  if (kind === 'release') {
    home.title = 'Release desk';
    home.subtitle = 'Clear quarantine, then work down the deviations.';
    home.quarantine = home.quality.quarantine;
    home.deviations = home.quality.deviations;
    const readings = base.readings || [];
    home.pulse = [];
    home.spc = Object.values(Object.groupBy(readings, r => `${r.product}`)).map(productRows => {
      const first = productRows[0];
      const metrics = [['brix', 'Brix', first.brix_min, first.brix_max], ['co2', 'CO₂', first.co2_min, first.co2_max], ['ph', 'pH', first.ph_min, first.ph_max], ['fill_ml', 'Fill ml', first.fill_min, first.fill_max]]
        .filter(([, , lo, hi]) => lo != null && hi != null)
        .map(([key, label, lo, hi]) => ({ product: first.product, metric: label, lo, hi, unit: label === 'Fill ml' ? 'ml' : label, points: productRows.slice(-12).map(r => ({ label: r.date, value: r[key] })).filter(p => p.value != null) }))
        .filter(x => x.points.length);
      return { product: first.product, outOfSpec: metrics.some(metric => metric.points.some(point => point.value < metric.lo || point.value > metric.hi)), metrics };
    }).sort((a, b) => Number(b.outOfSpec) - Number(a.outOfSpec) || a.product.localeCompare(b.product));
    return home;
  }

  if (kind === 'people') {
    const since = addDays(today(), -13);
    const aw = scope(user, 'hr.attendance.view', { site: 'a.site_id', department: 'a.department_id', owner: 'e.user_id' });
    home.title = 'People pulse';
    home.subtitle = 'Know who is here, what needs approval, and what Finance owns.';
    home.attendance = db.all(`SELECT e.name, a.date, a.status FROM attendance a JOIN employees e ON e.id = a.employee_id WHERE ${aw.sql} AND a.date >= ? ORDER BY e.name, a.date`, ...aw.params, since);
    home.leave = db.all(`SELECT l.id, e.name title, l.type sub, l.from_date date, l.status FROM leave_requests l JOIN employees e ON e.id = l.employee_id WHERE l.status = 'pending_approval' ORDER BY l.from_date LIMIT 8`);
    home.headcount = db.val('SELECT COUNT(*) FROM employees WHERE active = 1');
    home.present = db.val("SELECT COUNT(*) FROM attendance WHERE date = ? AND status IN ('present','half_day')", today());
    home.payroll = { label: 'Payroll', note: 'Owned by Finance', rows: db.all('SELECT period, status FROM payroll_runs ORDER BY period DESC, id DESC LIMIT 2') };
    return home;
  }

  if (kind === 'cashflow') {
    const w = sited(user, 'sales.sales_orders.view', 'o');
    const orders = db.all(`SELECT o.id, o.number title, c.name account, o.total amount, o.status, o.due_date date FROM sales_orders o JOIN customers c ON c.id = o.customer_id WHERE ${w.sql} AND o.status NOT IN ('dispatched','cancelled') ORDER BY o.due_date LIMIT 30`, ...w.params).map(r => ({ ...r, amount: rupees(r.amount) }));
    home.title = 'Order-to-cash';
    home.subtitle = 'Move confirmed orders to paid, with fulfilment in view.';
    home.lanes = ['draft', 'confirmed', 'allocated', 'part_dispatched', 'dispatched', 'open', 'partial'].map(status => ({ label: status === 'open' ? 'Invoiced / paid' : status, rows: orders.filter(r => r.status === status).slice(0, 6) }));
    home.fulfil = orders.filter(r => ['confirmed', 'allocated', 'part_dispatched'].includes(r.status)).slice(0, 8);
    home.accounts = base.charts.find(c => c.title === 'Top customers by revenue')?.data || [];
    return home;
  }

  if (kind === 'command' || kind === 'shift') {
    home.title = kind === 'command' ? 'Command center' : 'Shift board';
    home.subtitle = kind === 'command' ? 'Exceptions first, then the line plan.' : 'Run the current shift with a short handoff.';
    home.lines = base.lines;
    home.schedule = base.lists.find(l => l.link === 'work_orders')?.rows || [];
    home.tasks = base.lists.find(l => l.link === 'tasks')?.rows || [];
    home.exceptions = base.lines.filter(l => l.status === 'down').map(l => ({ title: l.name, sub: l.issue || 'Stopped line', status: 'blocked' }));
    if (kind === 'command') {
      const pw = sited(user, 'procurement.purchase_orders.view', 'p');
      home.receipts = db.all(`SELECT p.id, p.number, p.status, p.expected_date, s.name supplier FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id WHERE ${pw.sql} AND p.status IN ('approved','part_received') ORDER BY p.expected_date, p.id LIMIT 4`, ...pw.params);
      const ww = sited(user, 'production.work_orders.view', 'w');
      home.jobs = db.all(`SELECT w.id, w.number, w.status, w.planned_date, w.qty_planned, i.name product FROM work_orders w JOIN items i ON i.id = w.product_id
        WHERE ${ww.sql} AND w.status IN ('planned','released','in_progress') ORDER BY w.planned_date, w.id LIMIT 6`, ...ww.params).map(job => {
        const orders = db.all("SELECT so.id, so.number FROM order_links l JOIN sales_orders so ON so.id = l.sales_order_id WHERE l.entity = 'work_orders' AND l.entity_id = ? ORDER BY so.id", job.id);
        return { ...job, orders, sales_order_id: orders[0]?.id ?? null, order_number: orders[0]?.number ?? null };
      });
    }
    return home;
  }

  if (kind === 'dispatch') {
    const tw = scope(user, 'maintenance.tickets.view', { site: 't.site_id', owner: 't.assignee_id' });
    home.title = 'Dispatch';
    home.subtitle = 'Start the most urgent repair and keep the plant healthy.';
    home.tickets = db.all(`SELECT t.id, t.number title, a.name asset, t.issue sub, t.status, t.type, t.opened_at date FROM tickets t JOIN assets a ON a.id = t.asset_id WHERE ${tw.sql} AND t.status <> 'closed' ORDER BY t.id DESC LIMIT 8`, ...tw.params);
    home.assets = base.lines.length ? base.lines.map(l => ({ name: l.name, status: l.status })) : [];
    home.pm = db.all(`SELECT a.name title, a.next_pm_date date, a.health FROM assets a WHERE a.next_pm_date <= ? ORDER BY a.next_pm_date LIMIT 8`, addDays(today(), 14));
    return home;
  }

  const tasks = base.lists.find(l => l.link === 'tasks')?.rows || [];
  home.title = 'My shift';
  home.subtitle = 'Clock in, finish the next job, and report anything unsafe.';
  home.clock = base.clock;
  home.job = base.lists.find(l => l.link === 'work_orders')?.rows?.[0] || null;
  home.tasks = tasks;
  home.leave = { link: '#/r/leave', label: 'Leave balance' };
  return home;
}

/** Snapshot for the live map, schedule board, shop floor, control charts and equipment screens. */
function plant(user) {
  if (!seesPlant(user)) throw forbidden();
  const now = today();
  const days = Array.from({ length: 10 }, (_, i) => addDays(now, i - 6));
  const wl = sited(user, 'production.work_orders.view', 'w');
  const orders = db.all(`SELECT w.id, w.number, w.line_id, w.status, w.planned_date date, w.completed_on, w.qty_planned qty, w.qty_good good, i.name product
    FROM work_orders w JOIN items i ON i.id = w.product_id WHERE ${wl.sql} AND w.status <> 'cancelled' AND (w.planned_date >= ? OR w.status <> 'completed') ORDER BY w.planned_date, w.id`, ...wl.params, addDays(now, -6));
  const ml = sited(user, 'maintenance.assets.view', 'a');
  const assets = db.all(`SELECT a.id, a.name, a.line_id, a.health, a.next_pm_date,
    (SELECT t.id FROM tickets t WHERE t.asset_id = a.id AND t.type = 'breakdown' AND t.status <> 'closed' LIMIT 1) down FROM assets a WHERE ${ml.sql} ORDER BY a.code`, ...ml.params);
  const lw = sited(user, 'production.lines.view', 'p');
  const seesTickets = rbac.can(user, 'maintenance.tickets.view');
  const lines = db.all(`SELECT p.id, p.name, p.site_id, x.name site FROM production_lines p JOIN sites x ON x.id = p.site_id WHERE ${lw.sql} ORDER BY p.site_id, p.code`, ...lw.params).map(l => {
    const mine = orders.filter(o => o.line_id === l.id);
    const open = mine.filter(o => o.status !== 'completed');
    const current = ['in_progress', 'released', 'planned'].map(st => open.find(o => o.status === st)).find(Boolean) || null;
    const stop = seesTickets && db.get(`SELECT t.id, t.issue, a.name FROM tickets t JOIN assets a ON a.id = t.asset_id WHERE a.line_id = ? AND t.type = 'breakdown' AND t.status <> 'closed' ORDER BY t.id DESC`, l.id);
    const done = mine.filter(o => o.status === 'completed');
    const halt = db.get('SELECT reason FROM line_stops WHERE line_id = ? AND resumed_at IS NULL', l.id);
    const control = lineControl.mayControl(user, l);
    return {
      ...l,
      status: stop || halt ? 'down' : !current ? 'idle' : { in_progress: 'running', released: 'ready', planned: 'planned' }[current.status],
      issue: stop ? `${stop.name}: ${stop.issue}` : halt ? halt.reason : null,
      canStop: control && !stop && !halt && current?.status === 'in_progress',
      canStart: control && Boolean(halt || stop || current?.status === 'released'),
      needsResolution: Boolean(stop),
      ticket: stop ? stop.id : null,
      wo: current,
      queue: open.filter(o => o !== current).slice(0, 3),
      todayGood: done.filter(o => o.completed_on === now).reduce((a, o) => a + o.good, 0),
      weekGood: done.reduce((a, o) => a + o.good, 0),
      weekPlanned: mine.filter(o => o.date <= now).reduce((a, o) => a + o.qty, 0)
    };
  });
  const sw = sited(user, 'inventory.lots.view', 'l');
  const materials = [...new Set(lines.map(l => l.site_id))].flatMap(siteId => db.all(`SELECT ? site_id, i.name, i.uom, i.kind, i.reorder_point reorder, ROUND(COALESCE(SUM(l.qty),0),3) value FROM items i
    LEFT JOIN lots l ON l.item_id = i.id AND l.status = 'available' AND l.site_id = ? AND ${sw.sql} WHERE i.reorder_point > 0 AND i.kind IN('raw','pack') GROUP BY i.id ORDER BY value / i.reorder_point LIMIT 14`, siteId, siteId, ...sw.params));
  const qw = sited(user, 'quality.inspections.view', 'n');
  const readings = db.all(`SELECT i.name product, n.date, n.brix, n.co2, n.ph, n.fill_ml, s.brix_min, s.brix_max, s.co2_min, s.co2_max, s.ph_min, s.ph_max, s.fill_min, s.fill_max
    FROM inspections n JOIN lots l ON l.id = n.lot_id JOIN items i ON i.id = l.item_id JOIN specs s ON s.product_id = i.id WHERE ${qw.sql} ORDER BY n.date, n.id LIMIT 500`, ...qw.params);
  let incoming = [];
  if (rbac.can(user, 'procurement.purchase_orders.view')) {
    const pw = sited(user, 'procurement.purchase_orders.view', 'o');
    incoming = db.all(`SELECT o.id, o.number, o.version, o.status, o.allocation, o.site_id, x.name site, v.name supplier, o.expected_date, o.total,
      (SELECT group_concat(i.name, ', ') FROM po_lines l JOIN items i ON i.id = l.item_id WHERE l.parent_id = o.id) items
      FROM purchase_orders o JOIN sites x ON x.id = o.site_id JOIN suppliers v ON v.id = o.supplier_id
      WHERE ${pw.sql} AND o.status NOT IN('received','cancelled') ORDER BY o.expected_date, o.id LIMIT 50`, ...pw.params)
      .map(o => ({
        ...o, total: o.total / 100,
        canAllocate: ['draft', 'pending_approval', 'approved', 'rejected'].includes(o.status) && rbac.can(user, 'procurement.purchase_orders.allocate'),
        canAnswer: o.allocation === 'pending' && rbac.atSite(user, o.site_id) && rbac.scopes(user, 'procurement.purchase_orders.accept').has('site')
      }));
  }
  const sites = db.all('SELECT id, name FROM sites ORDER BY id');
  return { today: now, days, lines, orders, assets, materials, readings, incoming, sites };
}

/* ---------- dashboard ---------- */

function dashboardMetricSeries(user, days, charts) {
  const out = {};
  const attendance = charts.find(c => c.type === 'trend' && c.title.toLowerCase().startsWith('attendance'))?.data || [];
  if (attendance.length) out['Present today'] = attendance;

  if (rbac.can(user, 'sales.invoices.view')) {
    const w = sited(user, 'sales.invoices.view', 't');
    const monthStart = today().slice(0, 7) + '-01';
    const revenueRows = db.all(`SELECT t.date d, SUM(t.subtotal * COALESCE(t.fx_rate, 1)) v FROM invoices t WHERE ${w.sql} AND t.date >= ? AND t.date <= ? GROUP BY t.date ORDER BY t.date`, ...w.params, monthStart, today());
    out['Revenue this month'] = days.map(d => ({ label: d.slice(8), value: Math.round(revenueRows.filter(r => r.d <= d).reduce((sum, r) => sum + r.v, 0)) / 100 }));
  }

  if (rbac.can(user, 'finance.statements.view') && rbac.scopes(user, 'finance.statements.view').has('org')) {
    const w = sited(user, 'finance.statements.view', 'j');
    const monthStart = today().slice(0, 7) + '-01';
    const rows = db.all(`SELECT j.date d, SUM(l.credit - l.debit) v
      FROM journal_lines l JOIN journals j ON j.id = l.journal_id JOIN accounts a ON a.id = l.account_id
      WHERE ${w.sql} AND j.date >= ? AND j.date <= ? AND a.type IN ('income','expense') GROUP BY j.date ORDER BY j.date`, ...w.params, monthStart, today());
    out['Profit this month'] = days.map(d => ({ label: d.slice(8), value: rupees(rows.filter(r => r.d <= d).reduce((sum, r) => sum + r.v, 0)) }));
  }

  if (rbac.can(user, 'sales.invoices.view')) {
    const w = sited(user, 'sales.invoices.view', 't');
    const invoices = db.all(`SELECT t.date, (t.total - t.paid) * COALESCE(t.fx_rate, 1) balance FROM invoices t WHERE ${w.sql} AND t.paid < t.total`, ...w.params);
    out['Open receivables'] = days.map(d => ({ label: d.slice(8), value: Math.round(invoices.filter(r => r.date <= d).reduce((sum, r) => sum + r.balance, 0)) / 100 }));
  }
  return out;
}

function dashboard(user) {
  const kpis = [];
  const charts = [];
  const lists = [];
  const kpi = (label, value, format = 'number', link, tone, hint) => kpis.push({ label, value, format, link, tone, hint });
  const can = p => rbac.can(user, p);
  const one = (sql, w, ...tail) => Object.values(db.get(sql.replace('$W', w.sql), ...w.params, ...tail))[0] || 0;
  const month = today().slice(0, 7);
  const since = addDays(today(), -13);
  const days = Array.from({ length: 14 }, (_, i) => addDays(since, i));
  const series = rows => days.map(d => ({ label: d.slice(8), value: rows.find(r => r.d === d)?.v || 0 }));

  if (can('finance.statements.view') && rbac.scopes(user, 'finance.statements.view').has('org')) {
    const pl = balances(user, month + '-01', today(), ['income', 'expense']);
    const income = pl.filter(r => r.type === 'income').reduce((s, r) => s + r.credit - r.debit, 0);
    const cost = pl.filter(r => r.type === 'expense').reduce((s, r) => s + r.debit - r.credit, 0);
    kpi('Profit this month', rupees(income - cost), 'money', '#/reports/profit_and_loss', income >= cost ? 'good' : 'bad', income ? `${Math.round((income - cost) / income * 100)}% margin` : '');
    kpi('Bank balance', rupees(db.val("SELECT COALESCE(SUM(l.debit - l.credit), 0) FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.code = '1000'")), 'money', '#/reports/balance_sheet');
    const bs = db.all("SELECT a.code, SUM(l.debit - l.credit) v FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.code IN('1100','2000') GROUP BY a.code");
    charts.push({ type: 'compare', title: 'Owed to us and owed by us', format: 'money', data: [{ label: 'Receivable', value: rupees(bs.find(r => r.code === '1100')?.v || 0) }, { label: 'Payable', value: rupees(-(bs.find(r => r.code === '2000')?.v || 0)) }] });
  }
  if (can('sales.invoices.view')) {
    const w = sited(user, 'sales.invoices.view', 't');
    kpi('Revenue this month', rupees(one('SELECT SUM(subtotal * COALESCE(fx_rate, 1)) FROM invoices t WHERE $W AND date >= ?', w, month + '-01')), 'money', '#/reports/revenue_by_product');
    const open = one('SELECT SUM((total - paid) * COALESCE(fx_rate, 1)) FROM invoices t WHERE $W AND paid < total', w);
    kpi('Open receivables', rupees(open), 'money', '#/reports/receivables');
    const overdue = one('SELECT SUM((total - paid) * COALESCE(fx_rate, 1)) FROM invoices t WHERE $W AND paid < total AND due_date < ?', w, today());
    kpi('Overdue', rupees(overdue), 'money', '#/reports/receivables', overdue ? 'bad' : 'good');
    charts.push({ type: 'trend', title: 'Revenue, last 14 days', format: 'money', data: series(money(db.all(`SELECT date d, SUM(subtotal * COALESCE(fx_rate, 1)) v FROM invoices t WHERE ${w.sql} AND date >= ? GROUP BY date`, ...w.params, since), 'v')) });
  }
  if (can('sales.sales_orders.view')) {
    const w = sited(user, 'sales.sales_orders.view', 't');
    kpi('Orders to fulfil', one("SELECT COUNT(*) FROM sales_orders t WHERE $W AND status IN('confirmed','allocated','part_dispatched')", w), 'number', '#/r/sales_orders');
    charts.push({ type: 'donut', title: 'Sales orders by status', data: db.all(`SELECT status label, COUNT(*) value FROM sales_orders t WHERE ${w.sql} GROUP BY status`, ...w.params) });
  }
  if (can('production.work_orders.view')) {
    const w = scope(user, 'production.work_orders.view', { site: 't.site_id', owner: 't.assignee_id' });
    const r = db.get(`SELECT SUM(qty_planned) p, SUM(qty_good) g FROM work_orders t WHERE ${w.sql} AND status = 'completed' AND completed_on >= ?`, ...w.params, since);
    const manages = ['org', 'site'].some(x => rbac.scopes(user, 'production.work_orders.view').has(x));
    if (manages && r.p) kpi('Plan attainment, 14 days', Math.round(r.g / r.p * 1000) / 10, 'percent', '#/reports/production', r.g / r.p >= 0.95 ? 'good' : 'warn', 'target 95%');
    if (manages) kpi('Work orders open', one("SELECT COUNT(*) FROM work_orders t WHERE $W AND status IN('planned','released','in_progress')", w), 'number', '#/r/work_orders');
    if (manages) charts.push({ type: 'trend', title: 'Good units produced, last 14 days', data: series(db.all(`SELECT completed_on d, SUM(qty_good) v FROM work_orders t WHERE ${w.sql} AND completed_on >= ? GROUP BY completed_on`, ...w.params, since)) });
    lists.push({
      title: manages ? 'Production queue' : 'My production jobs',
      link: 'work_orders',
      rows: db.all(`SELECT t.id, t.number || ' · ' || i.name title, p.name || ' · ' || t.planned_date sub, t.status FROM work_orders t JOIN items i ON i.id = t.product_id JOIN production_lines p ON p.id = t.line_id WHERE ${w.sql} AND t.status IN('planned','released','in_progress') ORDER BY t.planned_date LIMIT 6`, ...w.params)
    });
  }
  if (can('inventory.lots.view')) {
    const w = sited(user, 'inventory.lots.view', 't');
    const stock = db.all(`SELECT i.name label, i.uom, i.reorder_point target, ROUND(COALESCE(SUM(t.qty),0),3) value FROM items i LEFT JOIN lots t ON t.item_id = i.id AND t.status = 'available' AND ${w.sql}
      WHERE i.reorder_point > 0 AND i.kind IN('raw','pack') GROUP BY i.id ORDER BY value / i.reorder_point LIMIT 8`, ...w.params);
    const low = stock.filter(s => s.value <= s.target).length;
    kpi('Materials at reorder', low, 'number', '#/reports/material_plan', low ? 'bad' : 'good');
    charts.push({ type: 'stock', title: 'Stock against reorder point', data: stock });
  }
  if (can('quality.inspections.view')) {
    const w = sited(user, 'quality.inspections.view', 't');
    const n = one("SELECT COUNT(*) FROM lots t WHERE $W AND status = 'quarantine' AND qty > 0", w);
    kpi('Lots awaiting release', n, 'number', '#/r/lots', n ? 'warn' : 'good');
    if (can('quality.deviations.view')) kpi('Open deviations', one("SELECT COUNT(*) FROM deviations t WHERE $W AND status <> 'closed'", sited(user, 'quality.deviations.view', 't')), 'number', '#/r/deviations');
  }
  if (can('maintenance.tickets.view')) {
    const w = scope(user, 'maintenance.tickets.view', { site: 't.site_id', owner: 't.assignee_id' });
    const rows = db.all(`SELECT t.id, t.number || ' · ' || a.name title, t.issue sub, t.status FROM tickets t JOIN assets a ON a.id = t.asset_id WHERE ${w.sql} AND t.status <> 'closed' ORDER BY t.id DESC LIMIT 6`, ...w.params);
    kpi('Open maintenance', one("SELECT COUNT(*) FROM tickets t WHERE $W AND status <> 'closed'", w), 'number', '#/r/tickets', rows.length ? 'warn' : 'good');
    lists.push({ title: 'Machines needing attention', link: 'tickets', rows });
  }
  if (can('hr.attendance.view')) {
    const w = scope(user, 'hr.attendance.view', byPersonShape);
    const s = rbac.scopes(user, 'hr.attendance.view');
    if (['org', 'site', 'department', 'team'].some(x => s.has(x))) {
      kpi('Present today', one("SELECT COUNT(*) FROM attendance t WHERE $W AND date = ? AND status IN('present','half_day')", w, today()), 'number', '#/r/attendance');
    }
  }
  if (rbac.scopes(user, 'hr.employees.view').has('org')) {
    kpi('Employees', db.val('SELECT COUNT(*) FROM employees WHERE active = 1'), 'number', '#/r/employees');
    kpi('Leave waiting', db.val("SELECT COUNT(*) FROM leave_requests WHERE status = 'pending_approval'"), 'number', '#/r/leave');
    charts.push({ type: 'bars', title: 'People by department', data: db.all('SELECT d.name label, COUNT(*) value FROM employees e JOIN departments d ON d.id = e.department_id WHERE e.active = 1 GROUP BY d.id ORDER BY value DESC') });
    charts.push({ type: 'donut', title: 'People by plant', data: db.all('SELECT s.name label, COUNT(*) value FROM employees e JOIN sites s ON s.id = e.site_id WHERE e.active = 1 GROUP BY s.id ORDER BY s.code DESC') });
  }
  if (can('operations.tasks.view')) {
    const w = scope(user, 'operations.tasks.view', { site: 't.site_id', department: 't.department_id', owner: 't.assignee_id' });
    lists.unshift({
      title: rbac.scopes(user, 'operations.tasks.view').size === 1 && rbac.scopes(user, 'operations.tasks.view').has('self') ? 'My tasks and instructions' : 'Open tasks',
      link: 'tasks',
      rows: db.all(`SELECT t.id, t.version, t.assignee_id, t.title, COALESCE(t.instructions, '') sub, t.status FROM tasks t WHERE ${w.sql} AND t.status <> 'done' ORDER BY t.due_date LIMIT 6`, ...w.params)
    });
  }
  const pending = db.all("SELECT * FROM approvals WHERE status = 'pending'").filter(a => !domain.whyNotDecide(user, a));
  if (pending.length || user.grants.some(g => g.permission.endsWith('approve') || g.permission.endsWith('.*'))) {
    kpi('Waiting for your approval', pending.length, 'number', '#/approvals', pending.length ? 'warn' : 'good');
  }

  const employee = db.get('SELECT id FROM employees WHERE user_id = ?', user.id);
  const clock = employee && can('hr.attendance.clock')
    ? db.get('SELECT check_in, check_out FROM attendance WHERE employee_id = ? AND date = ?', employee.id, today()) || {}
    : null;
  if (can('sales.invoices.view')) {
    const w = sited(user, 'sales.invoices.view', 't');
    charts.push({ type: 'bars', title: 'Top customers by revenue', format: 'money', data: money(db.all(`SELECT c.name label, SUM(t.subtotal * COALESCE(t.fx_rate, 1)) value FROM invoices t JOIN customers c ON c.id = t.customer_id WHERE ${w.sql} GROUP BY c.id ORDER BY value DESC LIMIT 6`, ...w.params), 'value') });
    charts.push({ type: 'donut', title: 'Revenue by product', format: 'money', data: money(db.all(`SELECT i.name label, SUM(l.amount * COALESCE(t.fx_rate, 1)) value FROM invoices t JOIN ${invoiceJoin('t')} JOIN items i ON i.id = l.item_id WHERE ${w.sql} GROUP BY i.id ORDER BY value DESC`, ...w.params), 'value') });
  }
  if (seesPlant(user)) {
    const w = sited(user, 'production.work_orders.view', 't');
    charts.push({ type: 'bars', title: 'Output by line, 14 days', data: db.all(`SELECT p.name label, SUM(t.qty_good) value FROM work_orders t JOIN production_lines p ON p.id = t.line_id WHERE ${w.sql} AND t.completed_on >= ? GROUP BY p.id ORDER BY p.code`, ...w.params, since) });
  }
  if (can('finance.statements.view') && rbac.scopes(user, 'finance.statements.view').has('org')) {
    charts.push({ type: 'bars', title: 'Where the money goes', format: 'money', data: money(db.all("SELECT a.name label, SUM(l.debit - l.credit) value FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE a.type = 'expense' GROUP BY a.id HAVING SUM(l.debit - l.credit) > 0 ORDER BY value DESC"), 'value') });
  }
  if (can('hr.attendance.view')) {
    const own = !['org', 'site', 'department', 'team'].some(x => rbac.scopes(user, 'hr.attendance.view').has(x));
    const w = scope(user, 'hr.attendance.view', byPersonShape);
    charts.push({ type: 'trend', title: own ? 'My attendance, last 14 days' : 'Attendance, last 14 days', data: series(db.all(`SELECT date d, COUNT(*) v FROM attendance t WHERE ${w.sql} AND date >= ? AND status IN('present','half_day') GROUP BY date`, ...w.params, since)) });
  }
  const metricSeries = dashboardMetricSeries(user, days, charts);
  const snapshot = seesPlant(user) ? plant(user) : null;
  const lines = snapshot?.lines || [];
  const home = homePayload(user, { kpis, charts, lists, clock, lines, readings: snapshot?.readings || [], metricSeries });
  return { kpis, charts, lists, clock, lines, home };
}
const byPersonShape = { site: 't.site_id', department: 't.department_id', owner: '(SELECT user_id FROM employees e WHERE e.id = t.employee_id)' };

module.exports = { homeKind, REPORTS, catalog, runReport, listTable, documentTable, dashboard, plant, seesPlant, approvalSummary, qualitySummary };
