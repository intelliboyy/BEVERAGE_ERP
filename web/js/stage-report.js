import { api, h, format, dialog, nice } from './ui.js';
import { t as translate } from './i18n.js';
import { donutOf } from './charts.js';
import { reasonField } from './reasons.js';

const grid = (columns, rows, types = [], currency) => h('div', { class: 'table' }, h('table', {},
  h('thead', {}, h('tr', {}, columns.map(c => h('th', {}, c)))),
  h('tbody', {}, rows.map(row => h('tr', {}, row.map((cell, i) => h('td', {}, cell == null ? '—' : types[i] === 'status' ? nice(cell) : types[i] ? format(cell, types[i], currency) : cell)))))));

function section(s) {
  return h('section', {}, h('h4', {}, s.title), h('p', {}, s.summary, ' · ', nice(s.status)),
    (s.facts || []).map(([label, value, type]) => h('p', {}, label, ' · ', type ? format(value, type) : value)),
    s.table && grid(s.table.columns, s.table.rows, s.table.types, s.table.currency),
    s.chart && donutOf(s.chart.rows, ['', ''], n => format(n, 'money')),
    (s.files || []).map(f => h('a', { href: f.href }, f.label)));
}

export function stageReport(orderId, stage) {
  const node = h('section', { class: 'stage-report', 'aria-live': 'polite' }, 'Loading order report…');
  if (!orderId || !stage) { node.textContent = translate('No linked order report.'); return node; }
  api(`/orders/${orderId}/report?stage=${encodeURIComponent(stage)}`).then(r => {
    const body = h('div', {}, h('h3', {}, 'Order report · ', r.order.number), (r.sections || []).map(section),
      !r.sections?.length && h('p', {}, 'No earlier stages to show.'));
    const print = () => {
      const page = window.open('', '_blank');
      if (!page) return;
      page.opener = null;
      page.document.title = r.order.number + ' order report';
      page.document.body.append(body.cloneNode(true));
      page.print();
    };
    node.replaceChildren(body, h('button', { type: 'button', class: 'btn sm', onclick: print }, 'Download'));
  }).catch(() => { node.textContent = translate('Order report unavailable.'); });
  return node;
}

export const approvalStage = entity => ({ sales_orders: 'assignment', requests: 'budget', purchase_orders: 'purchasing', freight_estimates: 'dispatch' }[entity] || 'billing');

export function approvalDialog(row, decision, save) {
  const stage = row.stage || approvalStage(row.entity);
  const field = reasonField(stage, decision);
  const label = decision === 'approved' ? 'Approve' : 'Reject';
  dialog(row.title ? label + ' · ' + row.title : label, h('div', {}, stageReport(row.sales_order_id, stage), stage === 'budget' && row.sales_order_id ? budgetCoverage(row.sales_order_id) : null, field.node), () => save(field.read()), label);
}

export function freightPanel(ctx, id, result) {
  const node = h('section', {}, h('h3', {}, 'Freight'));
  if (!result?.data) return h('p', {}, 'Freight details unavailable.');
  const { estimates = [], can = {}, destinations = [] } = result.data;
  const action = (label, path, decision = 'approved') => h('button', { type: 'button', class: 'btn sm', onclick: () => {
    const field = reasonField('dispatch', decision);
    const estimate = path.endsWith('/estimate');
    const place = estimate && destinations.length ? h('select', { 'aria-label': 'Delivery location', value: (destinations.find(d => !d.open) || destinations[0]).location_id },
      destinations.map(d => h('option', { value: d.location_id }, document.createTextNode(`${d.name} · ${format(d.left, 'number')}`)))) : null;
    dialog(label, h('div', {}, stageReport(id, 'dispatch'), place ? h('label', { class: 'fld' }, 'Delivery location', place) : null, !estimate && field.node), async () => {
      await api(path, { method: 'POST', body: estimate ? (place ? { location_id: Number(place.value) } : {}) : path.endsWith('/forward') ? { note: field.read() } : { decision, note: field.read() } });
      await ctx.refresh();
    }, label);
  } }, label);
  for (const e of estimates) {
    const v = e.vehicle && typeof e.vehicle === 'object' ? e.vehicle : e;
    node.append(h('article', {}, h('h4', {}, e.number, ' · ', nice(e.status)),
      e.location && h('p', {}, 'Delivery location', ' · ', document.createTextNode(e.location), ' · ', format(e.qty, 'number')),
      v.photo && h('img', { src: v.photo, alt: v.name || 'Vehicle', width: 160 }),
      h('p', {}, [v.plate, v.condition_pct != null ? v.condition_pct + '% condition' : null].filter(Boolean).join(' · ')),
      grid(['Item', 'Basis', 'Amount', 'Calculation'], (e.breakdown || []).map(b => [b.label, [typeof b.value === 'number' ? format(b.value, 'number') : b.value, b.unit].join(' '), format(b.amount, 'money'), b.how])),
      h('p', {}, 'Total · ', format(e.amount, 'money')),
      e.note && h('p', { class: 'mute' }, 'Note', ' · ', document.createTextNode(e.note)),
      can.forward && e.status === 'draft' && action('Forward to Finance', `/freight/${e.id}/forward`),
      can.decide && e.status === 'pending_approval' && ['approved','rejected'].map(d => action(d === 'approved' ? 'Approve' : 'Reject', `/freight/${e.id}/decide`, d))));
  }
  if (can.estimate) node.append(action('Estimate freight', `/orders/${id}/freight/estimate`));
  if (!estimates.length) node.append(h('p', {}, 'No freight estimate yet.'));
  return node;
}

export function decorateOrderForm(orderId, stage) {
  if (!orderId || !stage) return;
  const form = document.querySelector('dialog[open] form');
  if (!form) return;
  form.querySelector('h2')?.after(stageReport(orderId, stage));
  for (const input of form.querySelectorAll('[name="note"], [name="reason"]')) {
    const field = reasonField(stage, 'approved', input);
    input.before(field.node);
    const result = form.querySelector('[name="result"]');
    const sync = () => field.setDecision(['fail', 'rejected'].includes(result?.value) ? 'rejected' : 'approved');
    result?.addEventListener('change', sync);
    sync();
  }
}

export function budgetCoverage(orderId) {
  const node = h('section', { 'aria-live': 'polite' }, 'Loading monthly purchasing cover…');
  // The purchasing-stage report contains the budget section. Only its advisory figures belong in the decision window.
  api(`/orders/${orderId}/report?stage=purchasing`).then(report => {
    const budget = (report.sections || []).find(s => s.stage === 'budget');
    if (!budget?.facts.some(([label]) => label === 'Available')) throw new Error();
    node.replaceChildren(section({ ...budget, title: 'Monthly purchasing cover', table: null }));
  }).catch(() => { node.textContent = translate('Monthly purchasing cover unavailable.'); });
  return node;
}
