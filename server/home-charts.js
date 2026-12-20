'use strict';
const db = require('./db');
const fx = require('./fx');
const rbac = require('./rbac');
const resources = require('./resources');
const reports = require('./reports');
const { today, addDays } = require('./core');

const major = minor => Math.round(minor) / 100;
const round = value => Math.round(value * 100) / 100;
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
const permission = key => resources[key].perm + '.view';
const can = (user, key) => rbac.can(user, permission(key));
const scope = (user, key) => rbac.scopeWhere(user, permission(key), resources[key].shape);
const link = (user, key) => can(user, key) ? '#/r/' + key : null;

// Both the scope expression and the destination come from the record definition.
function resource(home, key, build) {
  if (!can(home.user, key)) return;
  const def = resources[key];
  const w = scope(home.user, key);
  const rows = (sql, ...params) => db.all(sql.replace('$scope', w.sql), ...w.params, ...params);
  const count = (condition = '1', ...params) => rows('SELECT COUNT(*) n FROM ' + def.table + ' t WHERE $scope AND ' + condition, ...params)[0].n;
  const href = link(home.user, key);
  const card = (key, label, value, format = 'number', extra = {}) => home.cards.push({ key, label, value, format, tone: 'info', hint: '', href, series: [], ...extra });
  const chart = (key, type, title, rows, extra = {}) => {
    const centre = type === 'donut' ? [String(sum(rows, 'value')), 'Total'] : null;
    home.charts.push({ key, type, title, sub: '', format: 'number', rows, href, centre, ...extra });
  };
  const statuses = (field = 'status', condition = '1', ...params) => rows('SELECT ' + field + ' label, COUNT(*) value FROM ' + def.table + ' t WHERE $scope AND ' + condition + ' GROUP BY ' + field, ...params)
    .map(r => ({ ...r, label: r.label[0].toUpperCase() + r.label.slice(1).replaceAll('_', ' ') }));
  build({ rows, count, card, chart, statuses });
}

function periods(day, months = 0) {
  return Array.from({ length: months || 14 }, (_, i) => {
    if (!months) return addDays(day, i - 13);
    const date = new Date(day.slice(0, 7) + '-01T00:00:00Z');
    date.setUTCMonth(date.getUTCMonth() + i - months + 1);
    return date.toISOString().slice(0, 7);
  });
}
const timeline = (labels, rows, zero = { value: 0 }) => labels.map(label => rows.find(r => r.label === label) || { label, ...zero });

function purchasingBudget(user, month) {
  const grants = ['purchase_orders', 'requests'].map(key => rbac.scopeWhere(user, permission(key), { site: 's.id' }));
  const sites = db.all(`SELECT s.id site_id, COALESCE(NULLIF(s.city,''),s.name) plant, s.currency, k.value amount
    FROM sites s LEFT JOIN settings k ON k.key='purchasing_budget:' || s.code
    WHERE ${grants.map(w => w.sql).join(' OR ')} ORDER BY s.code`, ...grants.flatMap(w => w.params));
  const plants = sites.map(({ site_id, plant, currency, amount }) => {
    if (amount == null) return { site_id, plant };
    // Choose the final decision once, even if a request went through two approvers.
    const rows = db.all(`SELECT CASE WHEN r.status='pending_approval' THEN 'waiting' ELSE 'used' END bucket,
      CASE WHEN p.status IN ('approved','part_received','received') THEN p.subtotal ELSE a.amount END amount
      FROM requests r LEFT JOIN purchase_orders p ON p.id=r.po_id
      JOIN approvals a ON a.id=(SELECT MAX(id) FROM approvals WHERE entity='requests' AND entity_id=r.id
        AND status=CASE WHEN r.status='pending_approval' THEN 'pending' ELSE 'approved' END)
      WHERE r.site_id=? AND r.type='material' AND
        (r.status='pending_approval' OR (strftime('%Y-%m',a.decided_at,'localtime')=? AND
        ((r.status='approved' AND r.po_id IS NULL) OR (r.status IN ('ordered','approved') AND p.status IN ('draft','pending_approval','approved','part_received','received')))))
      UNION ALL SELECT CASE WHEN p.status='pending_approval' THEN 'waiting' ELSE 'used' END, p.subtotal
      FROM purchase_orders p WHERE p.site_id=? AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.po_id=p.id)
        AND (p.status='pending_approval' OR (p.status IN ('approved','part_received','received') AND substr(p.date,1,7)=?))`,
    site_id, month, site_id, month);
    const rate = fx.rate(currency);
    let used = 0, waiting = 0;
    for (const row of rows) {
      if (row.bucket === 'used') used += fx.toBase(row.amount, rate);
      else waiting += fx.toBase(row.amount, rate);
    }
    return { site_id, plant, budget: major(amount), used: major(used), left: major(amount - used), waiting: major(waiting) };
  });
  const configured = plants.filter(p => p.budget != null);
  if (!configured.length) return null;
  return { month, currency: fx.base(), plants, ...Object.fromEntries(['budget', 'used', 'left', 'waiting'].map(k => [k, round(sum(configured, k))])) };
}

function budgetItems(h) {
  const b = h.budget;
  if (!b) return;
  resource(h, can(h.user, 'purchase_orders') ? 'purchase_orders' : 'requests', ({ card, chart }) => {
    const tone = b.left < 0 ? 'bad' : b.left < b.budget * 0.2 ? 'warn' : 'good';
    card('budget_left', 'Purchasing budget left', b.left, 'money', { tone });
    chart('budget', 'donut', 'Purchasing budget', [{ label: 'Used', value: b.used }, { label: 'Available', value: Math.max(0, b.left), tone }],
      { format: 'money', centre: [String(b.left), 'Left'] });
    if (h.kind === 'close') chart('budget_plants', 'pairs', 'Purchasing by plant', b.plants.filter(p => p.budget != null).map(p => ({ label: p.plant, a: p.budget, b: p.used })), { names: ['Budget', 'Used'], format: 'money' });
  });
}

function production(h) {
  resource(h, 'work_orders', ({ card, chart, rows, statuses }) => {
    const days = periods(h.day);
    const output = rows(`SELECT completed_on label, SUM(qty_good) value, SUM(qty_planned) plan FROM work_orders t
      WHERE $scope AND status='completed' AND completed_on BETWEEN ? AND ? GROUP BY completed_on`, days[0], h.day);
    const series = timeline(days, output.map(({ label, value }) => ({ label, value })));
    card('made_today', 'Units made today', series.at(-1).value, 'number', { series: output.length ? series : [] });
    chart('work_orders', 'donut', 'Work orders by stage', statuses());
    if (h.kind === 'command') {
      const plan = sum(output, 'plan');
      card('plan_reached', 'Production plan reached', plan ? round(sum(output, 'value') * 100 / plan) : null, 'percent', { hint: 'Completed runs in the last 14 days' });
      chart('output', 'columns', 'Units made each day', series);
    } else {
      const perLine = (values, start) => rows('SELECT l.name label, ' + values + ' FROM work_orders t JOIN production_lines l ON l.id=t.line_id WHERE $scope AND t.completed_on BETWEEN ? AND ? GROUP BY l.id ORDER BY l.code', start, h.day);
      chart('plan_vs_good', 'pairs', 'Planned and good units by line', perLine('SUM(t.qty_planned) a, SUM(t.qty_good) b', days[7]), { names: ['Planned', 'Good'] });
      chart('downtime', 'bars', 'Minutes stopped by line', perLine('SUM(t.downtime_min) value', days[0]));
    }
  });
  if (can(h.user, 'work_orders')) resource(h, 'production_lines', ({ card, count }) => {
    const orders = scope(h.user, 'work_orders');
    const tickets = scope(h.user, 'tickets');
    card('lines_running', 'Lines running', count(`t.id IN (SELECT t.line_id FROM work_orders t WHERE ${orders.sql} AND t.status='in_progress')
      AND NOT EXISTS (SELECT 1 FROM line_stops s WHERE s.line_id=t.id AND s.resumed_at IS NULL)
      AND t.id NOT IN (SELECT a.line_id FROM tickets t JOIN assets a ON a.id=t.asset_id
        WHERE ${tickets.sql} AND a.line_id IS NOT NULL AND t.type='breakdown' AND t.status<>'closed')`, ...orders.params, ...tickets.params));
  });
}

function stock(h) {
  if (!can(h.user, 'items')) return;
  resource(h, 'lots', ({ card, chart, rows }) => {
    const stock = rows(`SELECT i.name label, i.uom unit, i.reorder_point target, ROUND(COALESCE(SUM(t.qty),0),3) value
      FROM items i LEFT JOIN lots t ON t.item_id=i.id AND t.status='available' AND $scope
      WHERE i.kind IN ('raw','pack') AND i.reorder_point>0 GROUP BY i.id ORDER BY value/i.reorder_point,i.id`);
    if (h.kind === 'replenishment') card('at_reorder', 'Materials at reorder', stock.filter(r => r.value <= r.target).length);
    chart('stock', 'gauge', 'Stock against reorder level', stock.slice(0, 8).map(r => ({ ...r, tone: r.value <= r.target ? 'warn' : 'good' })));
  });
}
function command(h) { budgetItems(h); production(h); stock(h); }
function faults(h) {
  resource(h, 'tickets', ({ count, card, chart, statuses }) => {
    card('open_faults', 'Open faults', count("type='breakdown' AND status<>'closed'"));
    if (h.kind === 'dispatch') chart('faults', 'donut', 'Faults by stage', statuses('status', "type='breakdown'"));
  });
}
function shift(h) {
  production(h);
  faults(h);
  resource(h, 'tasks', ({ card, count }) => card('open_tasks', 'Open tasks', count("status<>'done'")));
}

function suppliers(h) {
  resource(h, 'purchase_orders', ({ rows, chart }) => {
    const first = periods(h.day, 12)[0] + '-01';
    const orders = rows(`SELECT s.name, x.currency, t.subtotal FROM purchase_orders t JOIN suppliers s ON s.id=t.supplier_id
      JOIN sites x ON x.id=t.site_id WHERE $scope AND t.status IN ('approved','part_received','received') AND t.date BETWEEN ? AND ?`, first, h.day);
    const totals = new Map();
    for (const r of orders) totals.set(r.name, (totals.get(r.name) || 0) + fx.toBase(r.subtotal, fx.rate(r.currency)));
    chart('suppliers', 'bars', 'Purchases by supplier', Array.from(totals, ([label, cents]) => ({ label, value: major(cents) })).sort((a, b) => b.value - a.value), { format: 'money', sub: 'Last 12 months' });
  });
}
function close(h) {
  budgetItems(h);
  const balances = reports.REPORTS.balance_sheet.run(h.user, { to: h.day }).rows;
  for (const [key, label, code, sign] of [['bank', 'Bank balance', '1000', 1], ['receivable', 'Owed to us', '1100', 1], ['payable', 'Owed to suppliers', '2000', 1]]) {
    h.cards.push({ key, label, value: sign * (balances.find(r => r.code === code)?.amount || 0), format: 'money', tone: 'info', hint: '', href: '#/reports/balance_sheet', series: [] });
  }
  resource(h, 'invoices', ({ chart }) => {
    const recv = reports.REPORTS.receivables.run(h.user, { to: h.day }).rows;
    const rows = ['Up to 30 days', '31 to 60 days', '61 to 90 days', 'Over 90 days'].map(label => ({ label, value: 0 }));
    for (const r of recv) rows[Math.min(3, Math.max(0, Math.ceil(r.days_overdue / 30) - 1))].value += Math.round(r.balance * 100);
    chart('ageing', 'bars', 'Unpaid invoices by age', rows.map(r => ({ ...r, value: major(r.value) })), { format: 'money' });
  });
  resource(h, 'payments', ({ chart, rows }) => {
    const months = periods(h.day, 6);
    const cash = rows(`SELECT substr(t.date,1,7) label, t.direction, t.amount, i.fx_rate, s.currency FROM payments t JOIN sites s ON s.id=t.site_id
      LEFT JOIN invoices i ON i.id=t.invoice_id WHERE $scope AND t.date BETWEEN ? AND ?`, months[0] + '-01', h.day);
    const totals = months.map(label => ({ label, a: 0, b: 0 }));
    for (const r of cash) totals.find(m => m.label === r.label)[r.direction === 'in' ? 'a' : 'b'] += fx.toBase(r.amount, r.fx_rate ?? fx.rate(r.currency));
    chart('cash', 'pairs', 'Cash in and out', totals.map(r => ({ ...r, a: major(r.a), b: major(r.b) })), { names: ['In', 'Out'], format: 'money' });
  });
  suppliers(h);
}

function release(h) {
  resource(h, 'lots', ({ card, count }) => {
    if (can(h.user, 'inspections')) {
      const inspections = rbac.scopeWhere(h.user, permission('inspections'), { site: 't.site_id' });
      card('waiting_test', 'Batches waiting for tests', count(`${inspections.sql} AND status='quarantine' AND qty>0
        AND NOT EXISTS (SELECT 1 FROM inspections i WHERE i.lot_id=t.id)`, ...inspections.params));
    }
    card('on_hold', 'Batches on hold', count("status IN ('blocked','quarantine') AND qty>0"));
  });
  resource(h, 'deviations', ({ card, count }) => card('deviations', 'Open deviations', count("status<>'closed'")));
  resource(h, 'inspections', ({ card, chart, rows, statuses }) => {
    const days = periods(h.day);
    const results = statuses('result', 'date BETWEEN ? AND ?', days[0], h.day);
    const decided = sum(results.filter(r => r.label !== 'Pending'), 'value');
    card('pass_rate', 'Tests passed', decided ? round(100 * (results.find(r => r.label === 'Pass')?.value || 0) / decided) : null, 'percent');
    chart('results', 'donut', 'Test results', results);
    chart('tests', 'columns', 'Tests each day', timeline(days, rows('SELECT date label, COUNT(*) value FROM inspections t WHERE $scope AND date BETWEEN ? AND ? GROUP BY date', days[0], h.day)));
    if (!can(h.user, 'specs')) return;
    const readings = rows(`SELECT t.date label,t.brix,t.co2,t.ph,t.fill_ml,s.*,i.name FROM inspections t JOIN lots l ON l.id=t.lot_id
      JOIN specs s ON s.product_id=l.item_id JOIN items i ON i.id=l.item_id WHERE $scope ORDER BY t.date,t.id`);
    let best = { rows: [], lo: null, hi: null, unit: '', sub: '' };
    for (const group of Object.values(Object.groupBy(readings, r => r.product_id))) {
      for (const [key, prefix, unit] of [['brix','brix','°Bx'], ['co2','co2','vol'], ['ph','ph','pH'], ['fill_ml','fill','ml']]) {
        const lo = group[0][prefix + '_min'], hi = group[0][prefix + '_max'];
        if (lo == null || hi == null) continue;
        const points = group.filter(r => r[key] != null).map(r => ({ label: r.label, value: r[key] }));
        if (points.length > best.rows.length) best = { rows: points, lo, hi, unit, sub: group[0].name };
      }
    }
    chart('readings', 'control', 'Batch readings against limits', best.rows, { ...best, rows: best.rows.slice(-30) });
  });
}

function replenishment(h) {
  resource(h, 'requests', ({ card, chart, count, statuses }) => {
    card('open_requests', 'Open requests', count("status IN ('draft','pending_approval','approved','open')"));
    chart('requests', 'donut', 'Requests by stage', statuses());
  });
  resource(h, 'purchase_orders', ({ card, count }) => {
    const open = "status IN ('approved','part_received')";
    card('orders_out', 'Orders with suppliers', count(open));
    card('arriving_week', 'Arriving within a week', count(open + ' AND expected_date BETWEEN ? AND ?', h.day, addDays(h.day, 6)));
  });
  suppliers(h);
  stock(h);
}
function cashflow(h) {
  resource(h, 'invoices', ({ card, chart, rows }) => {
    const months = periods(h.day, 12);
    const invoices = rows(`SELECT substr(date,1,7) label, SUM(subtotal*COALESCE(fx_rate,1)) value FROM invoices t
      WHERE $scope AND date BETWEEN ? AND ? GROUP BY label`, months[0] + '-01', h.day).map(r => ({ ...r, value: major(r.value) }));
    const sales = timeline(months, invoices);
    card('revenue_month', 'Revenue this month', sales.at(-1).value, 'money', { series: invoices.length ? sales : [] });
    chart('sales', 'columns', 'Monthly sales', sales, { format: 'money' });
    const recv = reports.REPORTS.receivables.run(h.user, { to: h.day }).rows;
    card('receivable', 'Owed by customers', round(sum(recv, 'balance')), 'money');
    card('overdue', 'Overdue invoices', round(sum(recv.filter(r => r.days_overdue > 0), 'balance')), 'money');
    chart('customers', 'bars', 'Sales by customer', rows(`SELECT c.name label, SUM(t.subtotal*COALESCE(t.fx_rate,1)) value FROM invoices t
      JOIN customers c ON c.id=t.customer_id WHERE $scope AND t.date BETWEEN ? AND ? GROUP BY c.id ORDER BY value DESC`, months[0] + '-01', h.day).map(r => ({ ...r, value: major(r.value) })), { format: 'money' });
  });
  resource(h, 'sales_orders', ({ card, count, chart, statuses }) => {
    card('open_orders', 'Open orders', count("status IN ('draft','confirmed','allocated','part_dispatched')"));
    chart('orders', 'donut', 'Orders by stage', statuses());
  });
}
function attendance(h, personal) {
  resource(h, 'attendance', ({ card, chart, rows }) => {
    const days = periods(h.day);
    const own = personal ? ' AND employee_id IN (SELECT id FROM employees WHERE user_id=?)' : '';
    const present = rows(`SELECT date label,COUNT(*) value FROM attendance t WHERE $scope AND date BETWEEN ? AND ?
      AND status IN ('present','half_day')` + own + ' GROUP BY date', days[0], h.day, ...(personal ? [h.user.id] : []));
    const series = timeline(days, present);
    if (personal) card('days_present', 'Days present in two weeks', sum(series, 'value'), 'number', { series: present.length ? series : [] });
    else card('present_today', 'Present today', series.at(-1).value, 'number', { series: present.length ? series : [] });
    chart('attendance', 'columns', personal ? 'My attendance' : 'People present each day', series);
  });
}
function people(h) {
  resource(h, 'employees', ({ card, count, chart, rows }) => {
    card('headcount', 'Active employees', count('active=1'));
    chart('departments', 'donut', 'People by department', rows('SELECT d.name label, COUNT(*) value FROM employees t JOIN departments d ON d.id=t.department_id WHERE $scope AND active=1 GROUP BY d.id'));
  });
  resource(h, 'leave', ({ card, count }) => card('leave_waiting', 'Leave awaiting approval', count("status='pending_approval'")));
  attendance(h, false);
}
function dispatch(h) {
  faults(h);
  resource(h, 'assets', ({ card, count, chart, rows }) => {
    card('service_due', 'Service due within two weeks', count('next_pm_date<=?', addDays(h.day, 14)));
    card('machines_ok', 'Machines in good health', count('health>=88'), 'number', { hint: 'Health at least 88%' });
    chart('health', 'gauge', 'Machine health', rows('SELECT name label, health value FROM assets t WHERE $scope ORDER BY health,id').map(r => ({ ...r, target: 100, unit: '%', tone: r.value < 80 ? 'bad' : r.value < 88 ? 'warn' : 'good' })), { format: 'percent' });
  });
}
function shiftWorker(h) {
  resource(h, 'work_orders', ({ card, count, chart, statuses }) => {
    card('my_jobs', 'My open jobs', count("assignee_id=? AND status IN ('planned','released','in_progress')", h.user.id));
    chart('my_work', 'donut', 'My work by stage', statuses('status', 'assignee_id=?', h.user.id));
  });
  resource(h, 'tasks', ({ card, count }) => card('my_tasks', 'My open tasks', count("assignee_id=? AND status<>'done'", h.user.id)));
  attendance(h, true);
}

function homeCharts(user) {
  const kind = reports.homeKind(user);
  const day = today();
  const h = { user, day, kind, cards: [], charts: [], budget: purchasingBudget(user, day.slice(0, 7)) };
  const build = { decision: budgetItems, command, shift, close, release, replenishment, cashflow, people, dispatch, 'shift-worker': shiftWorker };
  build[kind](h);
  return { kind, cards: h.cards, charts: h.charts, budget: h.budget };
}

module.exports = { homeCharts };
