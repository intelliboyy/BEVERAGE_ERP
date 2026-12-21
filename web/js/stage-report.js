import { api, h, format, dialog, nice, chip, table, tabUrl } from './ui.js';
import { metroLine, STAGES } from './metro.js';
import { withUnit, plantName } from './units.js';
import { t as translate } from './i18n.js';
import { donutOf } from './charts.js';
import { reasonField } from './reasons.js';

const grid = (columns, rows, types = [], currency) => h('div', { class: 'table' }, h('table', {},
  h('thead', {}, h('tr', {}, columns.map(c => h('th', {}, c)))),
  h('tbody', {}, rows.map(row => h('tr', {}, row.map((cell, i) => h('td', {}, cell == null ? '—' : types[i] === 'status' ? nice(cell) : types[i] ? format(cell, types[i], currency) : cell)))))));

function figures(header) {
  const tile = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value));
  return h('dl', { class: 'summary-figures' },
    tile('Customer', header.customer), tile('Plant', plantName(header.plant)),
    tile('Due date', format(header.due_date, 'date')),
    tile('Ordered', header.quantities.map(({ qty, uom }) => withUnit(qty, uom, format(qty, 'number'))).join(' / ')),
    header.order_value != null && tile('Order value', format(header.order_value, 'money', header.currency)));
}

function section(s) {
  const { facts, table: detail, chart } = s;
  return h('section', { class: 'summary-card', tabindex: -1 },
    h('div', { class: 'summary-heading' }, h('h4', {}, s.stage === 'laboratory' ? 'Laboratory' : s.title), chip(s.status),
      h('div', { class: 'summary-meta' }, s.by && h('span', {}, nice(s.by)), s.at && h('time', { datetime: s.at }, format(s.at, 'datetime')))),
    (s.stage === 'recommendation' || (s.stage === 'budget' && facts.some(([key]) => key === 'Available'))) && h('div', { class: 'mute' }, s.summary),
    facts.length > 0 && h('dl', { class: 'summary-facts' }, facts.map(([label, value, type, unit]) =>
      h('div', {}, h('dt', {}, label), h('dd', {}, type === 'status' ? nice(value) : type === 'number'
        ? withUnit(value, unit, format(value, type)) : format(value, type, unit))))),
    detail && table(detail.columns.map((label, key) => ({ label, key, type: detail.types[key] })), detail.rows, { currency: detail.currency }),
    chart && donutOf(chart.rows, ['', ''], n => format(n, 'money', chart.currency)),
    (s.files || []).map(f => h('a', { href: tabUrl(f.href) }, f.label)));
}

function route(stations, cards) {
  const stops = STAGES.map(([key, label]) => ({ key, label: key === 'laboratory' ? 'Laboratory' : label,
    look: stations.find(st => st.key === key)?.look }));
  const line = metroLine({ stations: stops }, { onSelect: key => {
    const card = cards.get(key);
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'start' });
  } });
  for (const button of line.querySelectorAll('button')) {
    button.removeAttribute('aria-expanded');
    button.disabled = !cards.has(button.dataset.key.slice('stop-'.length));
  }
  return line;
}

async function printSummary(body, number) {
  const page = window.open('', '_blank');
  if (!page) return;
  page.opener = null;
  page.document.title = number + translate(' order summary');
  const styles = [...document.querySelectorAll('link[rel="stylesheet"]')].map(link => new Promise(resolve => {
    const copy = link.cloneNode();
    copy.onload = copy.onerror = resolve;
    page.document.head.append(copy);
  }));
  page.document.body.append(body.cloneNode(true));
  await Promise.all(styles);
  await page.document.fonts.ready;
  page.print();
}

export function stageReport(orderId, stage) {
  const node = h('section', { class: 'stage-report', 'aria-live': 'polite' }, 'Loading order summary…');
  if (!orderId || !stage) { node.textContent = translate('No linked order summary.'); return node; }
  api(`/orders/${orderId}/report?stage=${encodeURIComponent(stage)}`).then(r => {
    const cards = new Map(r.sections.map(s => [s.stage, section(s)]));
    const body = h('div', { class: 'order-summary' },
      h('div', { class: 'summary-heading' }, h('h3', {}, r.header.number), chip(r.header.status),
        h('button', { type: 'button', class: 'btn sm', onclick: () => printSummary(body, r.header.number) }, 'Download')),
      figures(r.header),
      h('div', { class: 'summary-layout' }, route(r.stations, cards),
        h('div', { class: 'summary-details' }, [...cards.values()], !cards.size && h('p', {}, 'No earlier stages to show.'))));
    node.replaceChildren(body);
  }).catch(() => { node.textContent = translate('Order summary unavailable.'); });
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
