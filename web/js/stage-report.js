import { api, h, format, dialog, nice, chip, table, tabUrl, tone, factsGrid, rate } from './ui.js';
import { metroLine, STAGES, dueText } from './metro.js';
import { withUnit, plantName } from './units.js';
import { t as translate } from './i18n.js';
import { donutOf } from './charts.js';
import { reasonField } from './reasons.js';

const STAGE = Object.fromEntries(STAGES);
const stageName = key => STAGE[key] || nice(key);
/** One vocabulary for where a step stands, taken from the order line's own look. */
export const LOOK_WORD = { done: 'Done', now: 'In progress', waiting: 'Waiting', problem: 'Problem', locked: 'Locked', not_needed: 'Not needed' };
export const lookChip = look => h('span', { class: 'chip ' + tone(look) }, LOOK_WORD[look]);

/** One fact as the screen shows it: status as a chip, plant as its short name, numbers with their unit, money in the shown currency. */
export const factValue = ([, value, type, unit]) => type === 'status' ? chip(value) : type === 'plant' ? plantName(value)
  : type === 'number' ? withUnit(value, unit, format(value, type)) : format(value, type, unit);

function figures(header) {
  const closed = header.closed_at;
  const tile = (label, value, small) => h('div', {}, h('dt', {}, label), h('dd', {}, value, small ? h('small', { class: 'mute' }, small) : null));
  const money = value => format(value, 'money', header.currency);
  const order = h('dl', { class: 'summary-figures' },
    tile('Customer', header.customer), tile('Plant', plantName(header.plant)),
    closed ? tile('Closed', format(closed, 'date')) : tile('Current step', header.at ? stageName(header.at) : 'All steps done'),
    tile('Due date', format(header.due_date, 'date'), closed || header.days_left == null ? null : dueText(header.days_left, null)),
    tile('Ordered', header.quantities.map(({ qty, uom }) => withUnit(qty, uom, format(qty, 'number'))).join(' / ')));
  if (header.order_value == null) return order;
  const cost = header.estimated_cost != null;
  const pct = header.margin_pct == null ? null : format(header.margin_pct, 'percent');
  return [order, h('dl', { class: 'summary-figures summary-money' },
    header.net_revenue != null && tile('Net revenue', money(header.net_revenue)), header.excise != null && tile('Excise', money(header.excise)), header.vat != null && tile('VAT', money(header.vat)),
    tile('Order value', money(header.order_value), 'with tax'),
    cost && tile('Estimated cost', money(header.estimated_cost)), cost && tile('Actual cost so far', money(header.actual_cost)),
    header.expected_margin != null && tile('Expected margin', money(header.expected_margin), pct),
    header.invoiced > 0 && tile('Invoiced', money(header.invoiced)), header.invoiced > 0 && tile('Received', money(header.received)), header.invoiced > 0 && tile('Outstanding', money(header.outstanding)))];
}

function section(s) {
  const { facts, table: detail, chart } = s;
  const title = s.heading || stageName(s.stage);
  // A step that cannot start yet is one line, with no owner and no time.
  if (s.look === 'locked' && !s.current) return h('div', { class: 'summary-locked', tabindex: -1 }, h('b', {}, title), lookChip('locked'),
    h('span', { class: 'mute' }, s.locked_by ? `Locked until ${s.locked_by}` : 'Locked until an earlier step is done'));
  const lead = s.current || (!facts.length && !detail && !chart) || (s.stage === 'budget' && facts.some(([key]) => key === 'Available'));
  return h('section', { class: `summary-card${s.current ? ' is-current' : ''}`, tabindex: -1, 'data-key': `card-${s.stage}` },
    h('div', { class: 'summary-heading' }, h('h4', {}, title), s.look && LOOK_WORD[s.look] ? lookChip(s.look) : chip(s.status), s.current ? h('span', { class: 'summary-now' }, 'Current step') : null,
      h('div', { class: 'summary-meta' }, s.by && h('span', {}, nice(s.by)), s.at && h('time', { datetime: s.at }, format(s.at, 'datetime')))),
    lead && s.summary && s.summary !== s.title && s.summary !== s.status && h('div', { class: s.current ? 'summary-say' : 'mute' }, s.summary),
    facts.length > 0 && factsGrid(facts.map(f => [f[0], factValue(f)]), 'summary-facts'),
    detail && table(detail.columns.map((label, key) => ({ label, key, type: detail.types[key] })), detail.rows, { currency: detail.currency }),
    chart && chart.rows.length > 1 && donutOf(chart.rows, ['', ''], n => format(n, 'money', chart.currency)),
    (s.files || []).map(f => h('a', { href: tabUrl(f.href) }, f.label)));
}

function route(stations, cards) {
  const seen = new Set(stations.map(st => st.key));
  const stops = STAGES.map(([key, label]) => ({ key, label, look: stations.find(st => st.key === key)?.look }));
  const line = metroLine({ stations: stops }, { onSelect: key => {
    const card = cards.get(key);
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'start' });
  } });
  for (const button of line.querySelectorAll('button')) {
    const key = button.dataset.key.slice('stop-'.length);
    button.removeAttribute('aria-expanded');
    button.disabled = !cards.has(key);
    // A muted stop says why, so it does not look broken.
    if (button.disabled) button.setAttribute('title', translate(seen.has(key) ? 'Comes after this step' : 'Not in your view'));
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
    // The step being opened leads; the rest follow in order.
    const shown = [...cards.entries()].sort(([a], [b]) => (b === r.stage) - (a === r.stage)).map(([, card]) => card);
    const body = h('div', { class: 'order-summary' },
      h('div', { class: 'summary-heading' }, h('h3', {}, r.header.number), chip(r.header.status),
        h('button', { type: 'button', class: 'btn sm', onclick: () => printSummary(body, r.header.number) }, 'Download')),
      figures(r.header),
      h('div', { class: 'summary-layout' }, route(r.stations, cards),
        h('div', { class: 'summary-details' }, shown, !cards.size && h('p', {}, 'No steps to show.'))));
    node.replaceChildren(body);
  }).catch(() => { node.textContent = translate('Order summary unavailable.'); });
  return node;
}

/** The order summary as a folded section under a form; it is read from the server only when opened. */
export function summaryFold(orderId, stage, { open = false } = {}) {
  const body = h('div', { class: 'summary-fold-body' });
  const node = h('details', { class: 'summary-fold', open }, h('summary', {}, 'Show order summary'), body);
  const load = () => { if (node.open && !body.firstChild) body.append(stageReport(orderId, stage)); };
  node.addEventListener('toggle', load);
  if (open) body.append(stageReport(orderId, stage));
  return node;
}

export const approvalStage = entity => ({ sales_orders: 'assignment', requests: 'budget', purchase_orders: 'purchasing', freight_estimates: 'dispatch' }[entity] || 'billing');

/** What a freight estimate asks the decider to approve, as label/value pairs. */
export const decisionFacts = (e, uom = e.uom) => [
  ['Delivery location', e.location], ['Quantity', e.qty == null ? null : withUnit(e.qty, uom, format(e.qty, 'number'))],
  ['Vehicle', e.plate], ['Condition', e.condition_pct == null ? null : format(e.condition_pct, 'percent')],
  ['Distance', e.distance_km == null ? null : `${format(e.distance_km, 'number')} km`], ['Estimate', e.amount == null ? null : format(e.amount, 'money')]];

/** The short card a decision opens with: the thing being approved, not the order's history. */
export const decisionCard = (e, uom = e.uom) => h('section', { class: 'decision-card', 'data-key': 'decision' },
  h('div', { class: 'summary-heading' }, h('h3', {}, 'Freight', ' ', e.number), chip(e.status)), factsGrid(decisionFacts(e, uom), 'summary-facts'));

export function approvalDialog(row, decision, save) {
  const stage = row.stage || approvalStage(row.entity);
  const field = reasonField(stage, decision);
  const label = decision === 'approved' ? 'Approve' : 'Reject';
  const slot = h('div', {});
  if (stage === 'dispatch' && row.sales_order_id) api(`/orders/${row.sales_order_id}/freight`).then(r => {
    const e = (r.estimates || []).find(x => x.status === 'pending_approval');
    if (e) slot.replaceChildren(decisionCard(e, e.uom));
  }).catch(() => {});
  dialog(row.title ? label + ' · ' + row.title : label, h('div', {}, slot, stage === 'budget' && row.sales_order_id ? budgetCoverage(row.sales_order_id) : null, field.node,
    summaryFold(row.sales_order_id, stage)), () => save(field.read()), label);
}

const basis = b => typeof b.value !== 'number' ? [b.value, b.unit].filter(Boolean).join(' ') : /^[A-Z]{3}\//.test(b.unit || '') ? rate(b.value, b.unit) : [format(b.value, 'number'), b.unit].filter(Boolean).join(' ');

export function freightPanel(ctx, id, result, orderUom) {
  const node = h('section', { class: 'freight-panel' }, h('h3', {}, 'Freight'));
  if (!result?.data) return h('p', {}, 'Freight details unavailable.');
  const { estimates = [], can = {}, destinations = [] } = result.data;
  const uom = orderUom || estimates[0]?.uom;
  const action = (label, path, decision = 'approved', e = null) => h('button', { type: 'button', class: 'btn sm', onclick: () => {
    const field = reasonField('dispatch', decision);
    const estimate = path.endsWith('/estimate');
    const place = estimate && destinations.length ? h('select', { 'aria-label': 'Delivery location', value: (destinations.find(d => !d.open) || destinations[0]).location_id },
      destinations.map(d => h('option', { value: d.location_id }, document.createTextNode(`${d.name} · ${withUnit(d.left, uom, format(d.left, 'number'))}`)))) : null;
    dialog(e ? h('span', {}, label, ' · ', e.number) : label, h('div', {}, e && !estimate ? decisionCard(e, uom) : null, place ? h('label', { class: 'fld' }, 'Delivery location', place) : null, !estimate && field.node, summaryFold(id, 'dispatch')), async () => {
      await api(path, { method: 'POST', body: estimate ? (place ? { location_id: Number(place.value) } : {}) : path.endsWith('/forward') ? { note: field.read() } : { decision, note: field.read() } });
      await ctx.refresh();
    }, label);
  } }, label);
  for (const e of estimates) {
    const v = e.vehicle && typeof e.vehicle === 'object' ? e.vehicle : e;
    node.append(h('article', { class: 'freight-estimate' },
      h('div', { class: 'freight-head' }, h('div', {}, h('div', { class: 'summary-heading' }, h('h4', {}, e.number), chip(e.status)), factsGrid(decisionFacts({ ...e, plate: v.plate, condition_pct: v.condition_pct }, uom), 'summary-facts')),
        v.photo && h('img', { src: v.photo, alt: v.name || 'Vehicle', width: 96 })),
      (e.breakdown || []).length > 0 && table([{ key: 'label', label: 'Item' }, { key: 'basis', label: 'Basis', type: 'number', render: row => basis(row) },
        { key: 'amount', label: 'Amount', type: 'money', render: row => row.amount ? format(row.amount, 'money') : '–' }, { key: 'how', label: 'Calculation' }],
      e.breakdown.map(b => ({ ...b, id: b.key || b.label })), { totals: { label: 'Total', amount: e.amount } }),
      e.note && h('p', { class: 'mute' }, 'Note', ' · ', document.createTextNode(e.note)),
      h('div', { class: 'acts freight-acts' },
        can.forward && e.status === 'draft' && action('Forward to Finance', `/freight/${e.id}/forward`, 'approved', e),
        can.decide && e.status === 'pending_approval' && ['approved', 'rejected'].map(d => action(d === 'approved' ? 'Approve' : 'Reject', `/freight/${e.id}/decide`, d, e)))));
  }
  // A new estimate is offered only while none is waiting for a decision.
  if (can.estimate && !estimates.some(e => e.status === 'pending_approval')) node.append(h('div', { class: 'acts freight-acts' }, action('Estimate freight', `/orders/${id}/freight/estimate`)));
  if (!estimates.length) node.append(h('p', { class: 'mute' }, 'No freight estimate yet.'));
  return node;
}

export function decorateOrderForm(orderId, stage) {
  if (!orderId || !stage) return;
  const form = document.querySelector('dialog[open] form');
  if (!form) return;
  const fold = summaryFold(orderId, stage);
  const acts = form.querySelector('.acts');
  if (acts) acts.before(fold); else form.append(fold);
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
    node.replaceChildren(section({ ...budget, current: false, heading: 'Monthly purchasing cover', title: 'Monthly purchasing cover', table: null }));
  }).catch(() => { node.textContent = translate('Monthly purchasing cover unavailable.'); });
  return node;
}
