'use strict';
// Reports and role-aware dashboards, computed from transactional records only.
const db = require('./db');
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

const REPORTS = {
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
      const rows = money(db.all(`SELECT i.name product, ROUND(SUM(l.qty),3) qty, SUM(l.amount) revenue, SUM(l.tax) tax FROM invoices v JOIN so_lines l ON l.parent_id = v.sales_order_id JOIN items i ON i.id = l.item_id
        WHERE ${w.sql} AND v.date >= ? AND v.date <= ? GROUP BY i.id ORDER BY revenue DESC`, ...w.params, from, to), 'revenue', 'tax');
      return { columns: [C('product', 'Product'), C('qty', 'Quantity', 'number'), C('revenue', 'Revenue', 'money'), C('tax', 'GST', 'money')], rows, totals: { product: 'Total', ...sum(rows, 'qty', 'revenue', 'tax') } };
    }
  },
  receivables: {
    title: 'Receivables ageing', module: 'sales', permission: 'sales.invoices',
    run(user, { to }) {
      const w = sited(user, 'sales.invoices.view', 'v');
      const rows = money(db.all(`SELECT v.number, c.name customer, v.due_date, v.total - v.paid balance, CAST(MAX(0, julianday(?) - julianday(v.due_date)) AS INTEGER) days_overdue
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
      const rows = domain.mrp(siteId).filter(r => r.demand || r.suggest || r.inbound);
      return { columns: [C('item', 'Material'), C('uom', 'Unit'), C('on_hand', 'On hand', 'number'), C('inbound', 'On order', 'number'), C('demand', 'Open demand', 'number'), C('reorder_point', 'Reorder point', 'number'), C('suggest', 'Suggested order', 'number')], rows };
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
      const rows = money(db.all(`SELECT r.period, e.code, e.name, p.gross, p.deductions, p.net, r.status FROM payslips p JOIN payroll_runs r ON r.id = p.run_id JOIN employees e ON e.id = p.employee_id
        WHERE ${w.sql} AND r.period >= ? AND r.period <= ? ORDER BY r.period DESC, e.code`, ...w.params, from.slice(0, 7), to.slice(0, 7)), 'gross', 'deductions', 'net');
      return { columns: [C('period', 'Month'), C('code', 'Code'), C('name', 'Name'), C('gross', 'Gross', 'money'), C('deductions', 'Deductions', 'money'), C('net', 'Net', 'money'), C('status', 'Status')], rows, totals: { period: 'Total', ...sum(rows, 'gross', 'deductions', 'net') } };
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
  .filter(([, r]) => rbac.can(user, `${r.permission}.view`))
  .map(([key, r]) => ({ key, title: r.title, module: r.module, export: rbac.can(user, `${r.permission}.export`) }));

function runReport(user, key, query) {
  const def = Object.hasOwn(REPORTS, key) ? REPORTS[key] : null;
  if (!def) throw notFound('Unknown report');
  rbac.require(user, `${def.permission}.view`);
  const valid = (v, d) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : d);
  const to = valid(query.to, today());
  const from = valid(query.from, to.slice(0, 4) + '-01-01');
  if (from > to) throw bad('The start date is after the end date');
  const out = def.run(user, { ...query, from, to });
  return { key, title: def.title, subtitle: `${from} to ${to}. Amounts in INR.`, permission: def.permission, ...out };
}

/** Flat table of a resource list, for exporting any screen. */
function listTable(ctx, key, query) {
  const res = crud.resource(key);
  const { rows, total } = crud.list(ctx, key, query, { action: 'export', all: true });
  const fields = crud.visibleFields(ctx.user, res).filter(f => f.type !== 'textarea');
  const columns = [...fields.map(f => C(f.name, f.label, f.type)), ...Object.entries(res.computed || {}).map(([k, c]) => C(k, c.label, 'number'))];
  return {
    title: res.label,
    subtitle: `${rows.length} of ${total} records`,
    columns,
    rows: rows.map(r => ({ ...r, ...r._labels }))
  };
}

/** Printable document for one invoice, order, quotation or payslip. */
function documentTable(ctx, key, id) {
  const res = crud.resource(key);
  if (!res.pdf) throw notFound('This record has no printable form');
  rbac.require(ctx.user, `${res.perm}.export`);
  crud.find(ctx, res, id, 'export');
  const { record } = crud.detail(ctx, key, id);
  const L = record._labels || {};

  if (key === 'payslips') {
    const emp = db.get('SELECT * FROM employees WHERE id = ?', record.employee_id);
    const run = db.get('SELECT period, number FROM payroll_runs WHERE id = ?', record.run_id);
    return {
      name: `payslip-${run.period}-${emp.code}`, title: `Payslip for ${run.period}`,
      meta: [['Employee', `${emp.name} (${emp.code})`], ['Designation', emp.designation], ['Payroll run', run.number]],
      columns: [C('item', 'Component'), C('amount', 'Amount (INR)', 'money')],
      rows: [{ item: 'Gross monthly salary', amount: record.gross }, { item: `Unpaid days: ${record.unpaid_days}`, amount: -record.deductions }],
      totals: { item: 'Net pay', amount: record.net }
    };
  }

  const partyTable = res.key === 'purchase_orders' ? 'suppliers' : 'customers';
  const party = db.get(`SELECT * FROM ${partyTable} WHERE id = ?`, record.customer_id ?? record.supplier_id);
  const site = db.get('SELECT * FROM sites WHERE id = ?', record.site_id);
  const title = { invoices: 'Tax invoice', sales_orders: 'Sales order', quotations: 'Quotation', purchase_orders: 'Purchase order' }[key];
  const lines = record.lines.map(l => {
    const item = db.get('SELECT name, hsn, uom FROM items WHERE id = ?', l.item_id);
    return { item: item.name, hsn: item.hsn, qty: l.qty, uom: item.uom, price: l.unit_price, gst: l.gst_rate, amount: l.amount ?? Math.round(l.qty * l.unit_price * 100) / 100 };
  });
  const subtotal = record.subtotal ?? Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
  const total = record.total;
  const tax = key === 'invoices'
    ? [['CGST', record.cgst], ['SGST', record.sgst], ['IGST', record.igst]].filter(x => x[1])
    : [['GST', Math.round((total - subtotal) * 100) / 100]];
  return {
    name: `${record.number}`, title: `${title} ${record.number}`,
    meta: [
      [key === 'purchase_orders' ? 'Supplier' : 'Bill to', party.name],
      ['City', `${party.city || ''} ${party.state || ''}`.trim()],
      ['GSTIN', party.gstin || 'Not recorded'],
      ['From', `${site.name}, ${site.city || ''}`],
      ['Date', record.date],
      ...(record.due_date ? [['Due date', record.due_date]] : []),
      ...(record.status ? [['Status', record.status.replace('_', ' ')]] : [])
    ],
    columns: [C('item', 'Item'), C('hsn', 'HSN'), C('qty', 'Qty', 'number'), C('uom', 'Unit'), C('price', 'Rate', 'money'), C('gst', 'GST %', 'number'), C('amount', 'Amount', 'money')],
    rows: lines,
    summary: [['Taxable value', subtotal], ...tax, ['Total (INR)', total]],
    note: L
  };
}

/* ---------- plant screens ---------- */

const seesPlant = user => ['org', 'site'].some(x => rbac.scopes(user, 'production.work_orders.view').has(x));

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
        canAllocate: ['draft', 'approved', 'rejected'].includes(o.status) && rbac.can(user, 'procurement.purchase_orders.allocate'),
        canAnswer: o.allocation === 'pending' && o.site_id === user.site_id && rbac.scopes(user, 'procurement.purchase_orders.accept').has('site')
      }));
  }
  const sites = db.all('SELECT id, name FROM sites ORDER BY id');
  return { today: now, days, lines, orders, assets, materials, readings, incoming, sites };
}

/* ---------- dashboard ---------- */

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
    kpi('Revenue this month', rupees(one('SELECT SUM(subtotal) FROM invoices t WHERE $W AND date >= ?', w, month + '-01')), 'money', '#/reports/revenue_by_product');
    const overdue = one('SELECT SUM(total - paid) FROM invoices t WHERE $W AND paid < total AND due_date < ?', w, today());
    kpi('Overdue receivables', rupees(overdue), 'money', '#/reports/receivables', overdue ? 'bad' : 'good');
    charts.push({ type: 'trend', title: 'Revenue, last 14 days', format: 'money', data: series(money(db.all(`SELECT date d, SUM(subtotal) v FROM invoices t WHERE ${w.sql} AND date >= ? GROUP BY date`, ...w.params, since), 'v')) });
  }
  if (can('sales.sales_orders.view')) {
    const w = sited(user, 'sales.sales_orders.view', 't');
    kpi('Orders to fulfil', one("SELECT COUNT(*) FROM sales_orders t WHERE $W AND status IN('confirmed','allocated')", w), 'number', '#/r/sales_orders');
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
      rows: db.all(`SELECT t.id, t.title, COALESCE(t.instructions, '') sub, t.status FROM tasks t WHERE ${w.sql} AND t.status <> 'done' ORDER BY t.due_date LIMIT 6`, ...w.params)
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
    charts.push({ type: 'bars', title: 'Top customers by revenue', format: 'money', data: money(db.all(`SELECT c.name label, SUM(t.subtotal) value FROM invoices t JOIN customers c ON c.id = t.customer_id WHERE ${w.sql} GROUP BY c.id ORDER BY value DESC LIMIT 6`, ...w.params), 'value') });
    charts.push({ type: 'donut', title: 'Revenue by product', format: 'money', data: money(db.all(`SELECT i.name label, SUM(l.amount) value FROM invoices t JOIN so_lines l ON l.parent_id = t.sales_order_id JOIN items i ON i.id = l.item_id WHERE ${w.sql} GROUP BY i.id ORDER BY value DESC`, ...w.params), 'value') });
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
  return { kpis, charts, lists, clock, lines: seesPlant(user) ? plant(user).lines : [] };
}
const byPersonShape = { site: 't.site_id', department: 't.department_id', owner: '(SELECT user_id FROM employees e WHERE e.id = t.employee_id)' };

module.exports = { REPORTS, catalog, runReport, listTable, documentTable, dashboard, plant, seesPlant };
