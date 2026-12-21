'use strict';
const lifecycle = require('./lifecycle');
const { KEYS } = require('./stages');
const db = require('./db');
const fx = require('./fx');
const { bad, forbidden, round3 } = require('./core');
const reasons = require('../config/reasons.json');

const roles = {
  managing_director: KEYS,
  quality_manager: ['materials', 'incoming', 'production', 'laboratory'],
  finance_head: ['order', 'budget', 'purchasing', 'laboratory', 'dispatch', 'billing'],
  site_manager: ['recommendation', 'assignment', 'materials', 'budget', 'purchasing', 'incoming', 'production', 'laboratory', 'dispatch']
};

/** The money block of an order: net revenue, tax, estimated and actual cost, and the margin the estimate leaves. */
function money(life) {
  const c = life.costs;
  if (!c) return {};
  const net = c.revenue?.net ?? null;
  const margin = net == null ? null : round3(net - c.estimated.total);
  return {
    net_revenue: net, excise: c.revenue?.excise ?? null, vat: c.revenue?.vat ?? null, estimated_cost: c.estimated.total, actual_cost: c.incurred.total,
    expected_margin: margin, margin_pct: margin == null || !net ? null : round3(margin / net * 100),
    invoiced: c.revenue?.invoiced ?? null, received: c.revenue?.received ?? null, outstanding: c.revenue?.outstanding ?? null
  };
}

function report(ctx, orderId, stage) {
  if (!KEYS.includes(stage)) throw bad('Choose an order stage.');
  const role = Object.keys(roles).find(key => ctx.user.roles.some(r => r.key === key));
  if (!role) throw forbidden();
  const life = lifecycle.order(ctx, orderId);
  const { id, number, currency, customer, site, due_date, status, lines, total, uom } = life.order;
  const financial = ['managing_director', 'finance_head'].includes(role);
  const quality = role === 'quality_manager';
  const quantities = Object.values(Object.groupBy(lines, l => l.uom)).map(group => ({
    qty: round3(group.reduce((n, l) => n + l.qty, 0)), uom: group[0].uom
  }));
  const header = { number, customer, plant: site.name, due_date, status, quantities, days_left: life.order.days_left, closed_at: life.order.closed_at,
    at: life.stations.find(st => ['now', 'waiting', 'problem'].includes(st.look))?.key || null,
    ...(financial ? { currency, order_value: total, ...money(life) } : {}) };
  const stations = [];
  const sections = [];
  for (const st of life.stations) {
    const verdictOnly = role === 'finance_head' && st.key === 'laboratory';
    if ((!st.visible && !verdictOnly) || !roles[role].includes(st.key)) continue;
    const verdict = st.state === 'done' ? 'pass' : ['failed', 'blocked'].includes(st.state) || st.signoff?.result === 'fail' ? 'fail' : 'pending';
    // Show the route, but only attach details for stages preceding the decision.
    stations.push({ key: st.key, look: verdictOnly ? { pass: 'done', fail: 'problem', pending: 'waiting' }[verdict] : st.look });
    // The stage being opened gets its own card; stages after it are left out.
    if (KEYS.indexOf(st.key) > KEYS.indexOf(stage)) continue;
    const facts = [];
    const section = { stage: st.key, title: st.label, status: st.state, look: verdictOnly ? stations.at(-1).look : st.look, current: st.key === stage, by: null, at: null, summary: quality ? st.label : st.sentence, facts };
    sections.push(section);
    // A stage that cannot start yet is one line saying what it waits for, with no owner or time.
    if (st.look === 'locked' && !verdictOnly) {
      section.locked_by = quality ? null : st.locked_by?.label || null;
      section.summary = null;
      continue;
    }
    if (verdictOnly) {
      section.status = section.summary = verdict;
      continue;
    }
    if (role === 'site_manager' && st.key === 'budget') {
      section.summary = 'Budget decision: ' + st.state.replaceAll('_', ' ');
      continue;
    }
    if (section.current && st.holder && !quality) facts.push(['With', [st.holder.name, st.holder.role && `(${String(st.holder.role).replaceAll('_', ' ').toLowerCase()})`].filter(Boolean).join(' '), 'text']);
    section.by = st.signoff?.by || st.holder?.name || st.holder?.role || null;
    section.at = st.signoff?.at || st.completed_on || st.since;
    if (st.signoff?.result) facts.push(['Sign-off', st.signoff.result, 'status']);
    if (st.expected_on) facts.push(['Expected', st.expected_on, 'date']);
    if (st.key === 'order' || st.key === 'assignment') {
      if (st.completed_on) section.by = db.val(`SELECT u.name FROM audit_log a JOIN users u ON u.id=a.user_id
        WHERE a.entity='sales_orders' AND a.entity_id=? AND a.at=? AND a.action IN ('create','assign','confirm','set_plant') ORDER BY a.id DESC LIMIT 1`, id, st.completed_on) || null;
      if (st.key === 'order') {
        facts.push(['Order date', life.order.date, 'date'], ['Order value', total, 'money', currency]);
        section.table = { columns: ['Product', 'Ordered', 'Unit'], types: ['text', 'number', 'text'], rows: lines.map(l => [l.item, l.qty, l.uom]) };
      } else if (st.state === 'done') facts.push(['Plant', site.name, 'plant']);
    }
    if (st.key === 'recommendation' && st.state === 'done') {
      section.by = 'System';
      try {
        const advice = require('./plant-options').forOrder(ctx, id);
        if (advice.recommended) facts.push(['Recommended plant', advice.recommended.name, 'plant'], ['Plant chosen', site.name, 'plant']);
      } catch { /* the comparison is advisory; the card keeps its sentence */ }
    }
    const records = st.records.filter(r => r.entity !== 'sales_orders');
    if (st.key === 'laboratory' && role !== 'site_manager' && records.some(r => r.entity === 'inspections')) {
      section.table = { columns: ['Batch', 'Status', 'Brix (°Bx)', 'pH', 'CO₂ (vol)', 'Fill (ml)', 'Microbiology'],
        types: ['text', 'status', 'number', 'number', 'number', 'number', 'status'],
        rows: records.map(r => {
          if (r.entity !== 'inspections') return [r.label, r.status, null, null, null, null, null];
          const reading = db.get(`SELECT l.code, i.brix, i.ph, i.co2, i.fill_ml, i.micro FROM inspections i
            JOIN lots l ON l.id=i.lot_id WHERE i.id=?`, r.id);
          return [reading.code, r.status, reading.brix, reading.ph, reading.co2, reading.fill_ml, reading.micro];
        }) };
    } else if (records.length) {
      const qty = records.some(r => r.qty != null);
      const money = financial && records.some(r => r.amount != null);
      section.table = { columns: ['Record', 'Date', 'Status', ...(qty ? ['Quantity', 'Unit'] : []), ...(money ? ['Amount'] : [])],
        types: ['text', 'date', 'status', ...(qty ? ['number', 'text'] : []), ...(money ? ['money'] : [])], ...(money ? { currency } : {}),
        rows: records.map(r => [r.label, r.date, r.status, ...(qty ? [r.qty, r.qty == null ? null : r.uom || uom] : []), ...(money ? [r.amount] : [])]) };
    }
    if (st.key === 'materials') {
      const rows = db.all('SELECT i.name, i.uom, c.system_qty, c.counted_qty, u.name counted_by FROM stock_checks c JOIN items i ON i.id=c.item_id LEFT JOIN users u ON u.id=c.by WHERE sales_order_id=? ORDER BY c.id', id);
      if (rows.length) {
        section.by = rows.at(-1).counted_by;
        section.table = { columns: ['Material', 'Unit', 'System', 'Counted'], types: ['text', 'text', 'number', 'number'], rows: rows.map(r => [r.name, r.uom, r.system_qty, r.counted_qty]) };
      }
      for (const row of db.all('SELECT DISTINCT i.name,v.version_no FROM so_lines l JOIN recipe_versions v ON v.id=l.recipe_version_id JOIN items i ON i.id=v.product_id WHERE l.parent_id=?', id)) facts.push(['Recipe', row.name + ' v' + row.version_no, 'text']);
      if (life.order.recipe_request) facts.push(['Recipe request', life.order.recipe_request.status, 'status']);
    }
    if (st.key === 'budget' && financial) {
      const { budget } = require('./home-charts').homeCharts(ctx.user);
      const plant = budget?.plants.find(p => p.site_id === life.order.site.id);
      if (plant?.left != null) {
        const pending = (st.records || []).filter(r => r.entity === 'requests' && ['draft', 'pending_approval'].includes(r.status));
        const requested = pending.reduce((sum, r) => sum + fx.toBase(Math.round((r.amount || 0) * 100), fx.rate(currency)), 0) / 100;
        const left = plant.left - requested;
        facts.push(['Available', plant.left, 'money', budget.currency], ['Requested', requested, 'money', budget.currency], ['Left after', left, 'money', budget.currency]);
        section.summary = pending.length ? (left >= 0 ? 'The monthly budget covers the request.' : 'The request exceeds the monthly budget.') : 'No outstanding request.';
        const rows = [{ label: 'Requested', value: requested }, { label: 'Left after', value: Math.max(0, left) }].filter(r => r.value > 0);
        if (rows.length) section.chart = { type: 'donut', rows, currency: budget.currency };
      }
    }
    if (st.key === 'billing' && life.costs) {
      facts.push(['Cost incurred', life.costs.incurred.total, 'money', life.costs.currency]);
      if (financial) facts.push(['Invoiced', life.costs.revenue.invoiced, 'money', life.costs.currency], ['Received', life.costs.revenue.received, 'money', life.costs.currency], ['Outstanding', life.costs.revenue.outstanding, 'money', life.costs.currency]);
    }
    if (st.key === 'dispatch' && db.val("SELECT 1 FROM sqlite_master WHERE type='table' AND name='freight_estimates'")) {
      for (const r of db.all(`SELECT e.number,e.status,e.amount,e.qty,e.distance_km,l.name location,v.plate FROM freight_estimates e
        LEFT JOIN locations l ON l.id=e.location_id LEFT JOIN vehicles v ON v.id=e.vehicle_id WHERE e.sales_order_id=? ORDER BY e.id`, id)) {
        facts.push(['Freight estimate', r.number, 'text'], ['Status', r.status, 'status'], ['Delivery location', r.location, 'text'], ['Quantity', r.qty, 'number', uom],
          ['Vehicle', r.plate, 'text'], ['Distance', r.distance_km, 'number', 'km'], ['Amount', r.amount / 100, 'money', fx.base()]);
      }
    }
    if (role === 'managing_director') {
      const files = life.documents.filter(f => st.records?.some(r => r.entity === f.entity && r.id === f.entity_id));
      if (files.length) section.files = files.map(f => ({ label: f.name, href: '/api/files/' + f.id }));
    }
  }
  return { order: { id, number }, header, stations, stage, sections, decision: { kind: stage, reasons: roles[role].includes(stage) ? reasons.approve[stage] || [] : [] } };
}
module.exports = { report };
