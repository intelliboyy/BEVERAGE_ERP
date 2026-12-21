'use strict';
const lifecycle = require('./lifecycle');
const { KEYS } = require('./stages');
const db = require('./db');
const fx = require('./fx');
const { bad, forbidden } = require('./core');
const reasons = require('../config/reasons.json');

const roles = {
  managing_director: KEYS,
  quality_manager: ['materials', 'incoming', 'production', 'laboratory'],
  finance_head: ['order', 'budget', 'purchasing', 'laboratory', 'dispatch', 'billing'],
  site_manager: ['recommendation', 'assignment', 'materials', 'budget', 'purchasing', 'incoming', 'production', 'laboratory', 'dispatch']
};

function report(ctx, orderId, stage) {
  if (!KEYS.includes(stage)) throw bad('Choose an order stage.');
  const role = Object.keys(roles).find(key => ctx.user.roles.some(r => r.key === key));
  if (!role) throw forbidden();
  const life = lifecycle.order(ctx, orderId);
  const { id, number, currency } = life.order;
  const financial = ['managing_director', 'finance_head'].includes(role);
  const quality = role === 'quality_manager';
  const sections = [];
  for (const st of life.stations.slice(0, KEYS.indexOf(stage))) {
    if ((!st.visible && !(role === 'finance_head' && st.key === 'laboratory')) || !roles[role].includes(st.key)) continue;
    const facts = [];
    const section = { stage: st.key, title: st.label, status: st.state, summary: quality ? st.label : st.sentence, facts };
    sections.push(section);
    if (role === 'finance_head' && st.key === 'laboratory') {
      section.status = st.state === 'done' ? 'pass' : ['failed', 'blocked'].includes(st.state) || st.signoff?.result === 'fail' ? 'fail' : 'pending';
      section.summary = section.status;
      continue;
    }
    if (role === 'site_manager' && st.key === 'budget') {
      section.summary = 'Budget decision: ' + st.state.replaceAll('_', ' ');
      continue;
    }
    if (st.completed_on) facts.push(['Completed', st.completed_on, 'date']);
    if (st.signoff?.result) facts.push(['Sign-off', st.signoff.result]);
    if (st.key === 'order') facts.push(['Product', life.order.product], ['Ordered', life.order.qty, 'number'], ['Order value', fx.toBase(Math.round(life.order.total * 100), fx.rate(currency)) / 100, 'money']);
    if (st.records?.length) {
      const includeMoney = financial && st.records.some(r => r.amount != null);
      section.table = { columns: ['Record', 'Status', 'Quantity', ...(includeMoney ? ['Amount'] : [])], types: [null, 'status', 'number', ...(includeMoney ? ['money'] : [])], ...(includeMoney ? { currency } : {}),
        rows: st.records.map(r => [r.label, r.status, r.qty, ...(includeMoney ? [r.amount] : [])]) };
    }
    if (st.key === 'materials') {
      const rows = db.all('SELECT i.name, i.uom, c.system_qty, c.counted_qty FROM stock_checks c JOIN items i ON i.id=c.item_id WHERE sales_order_id=? ORDER BY c.id', id);
      if (rows.length) section.table = { columns: ['Material', 'Unit', 'System', 'Counted'], types: [null, null, 'number', 'number'], rows: rows.map(r => [r.name, r.uom, r.system_qty, r.counted_qty]) };
      for (const row of db.all('SELECT DISTINCT i.name,v.version_no FROM so_lines l JOIN recipe_versions v ON v.id=l.recipe_version_id JOIN items i ON i.id=v.product_id WHERE l.parent_id=?', id)) facts.push(['Recipe', row.name + ' v' + row.version_no]);
      if (life.order.recipe_request) facts.push(['Recipe request', life.order.recipe_request.status]);
    }
    if (st.key === 'laboratory' && role !== 'site_manager') {
      for (const record of st.records || []) {
        if (record.entity !== 'inspections') continue;
        const test = db.get('SELECT brix,ph,co2,fill_ml,micro,result FROM inspections WHERE id=?', record.id);
        for (const [key, value] of Object.entries(test)) if (value != null) facts.push([record.label + ' · ' + key, value]);
      }
    }
    if (st.key === 'budget' && financial) {
      const { budget } = require('./home-charts').homeCharts(ctx.user);
      const plant = budget?.plants.find(p => p.site_id === life.order.site.id);
      if (plant?.left != null) {
        const pending = (st.records || []).filter(r => r.entity === 'requests' && ['draft', 'pending_approval'].includes(r.status));
        const requested = pending.reduce((sum, r) => sum + fx.toBase(Math.round((r.amount || 0) * 100), fx.rate(currency)), 0) / 100;
        const left = plant.left - requested;
        facts.push(['Available', plant.left, 'money'], ['Requested', requested, 'money'], ['Left after', left, 'money']);
        section.summary += ' ' + (pending.length ? (left >= 0 ? 'The monthly budget covers the request.' : 'The request exceeds the monthly budget.') : 'No outstanding request.');
        const rows = [{ label: 'Requested', value: requested }, { label: 'Left after', value: Math.max(0, left) }].filter(r => r.value > 0);
        if (rows.length) section.chart = { type: 'donut', rows };
      }
    }
    if (st.key === 'billing' && life.costs) facts.push(['Cost incurred', life.costs.incurred.total, 'money']);
    if (st.key === 'dispatch' && db.val("SELECT 1 FROM sqlite_master WHERE type='table' AND name='freight_estimates'")) {
      for (const r of db.all('SELECT number,status,amount FROM freight_estimates WHERE sales_order_id=? ORDER BY id', id)) {
        facts.push([r.number, r.status], ['Freight estimate', r.amount / 100, 'money']);
      }
    }
    if (role === 'managing_director') {
      const files = life.documents.filter(f => st.records?.some(r => r.entity === f.entity && r.id === f.entity_id));
      if (files.length) section.files = files.map(f => ({ label: f.name, href: '/api/files/' + f.id }));
    }
  }
  return { order: { id, number }, stage, sections, decision: { kind: stage, reasons: roles[role].includes(stage) ? reasons.approve[stage] || [] : [] } };
}
module.exports = { report };
