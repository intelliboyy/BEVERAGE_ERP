// Panels above or beside the accounting tables: offers side by side, hours ready to bill, the history timeline, spending charts.
import { h, api, empty, format, short } from './ui.js';
import { plain, icon } from './finance-kit.js';

/* ---------- compare offers ---------- */

const CLOSED = new Set(['fulfilled', 'cancelled', 'closed']);
const vs = pct => (pct == null ? null : pct === 0 ? 'Same as standard price' : [format(Math.abs(pct), 'percent'), pct < 0 ? ' cheaper than standard' : ' dearer than standard']);

function offer(q) {
  return h('div', { class: `ac-offer ${q.best ? 'is-best' : ''}`, 'data-key': `q${q.id}` },
    h('div', { class: 'ac-offer-top' }, h('b', {}, plain(q.supplier)), q.best ? h('span', { class: 'ac-best' }, icon('check', 12), 'Best price') : null, q.status === 'accepted' ? h('span', { class: 'fk-tag fk-blue' }, 'Chosen') : null),
    h('div', { class: 'ac-offer-price' }, format(q.unit_price, 'money'), h('small', {}, ' per unit')),
    h('small', {}, ['Total ', format(q.total, 'money')]), h('small', {}, [format(q.lead_days, 'number'), q.lead_days === 1 ? ' day' : ' days', ' to deliver']), q.vs_standard_pct == null ? null : h('small', { class: q.vs_standard_pct > 0 ? 'ac-dear' : 'ac-cheap' }, vs(q.vs_standard_pct)));
}
export function comparePanel(requests = []) {
  const open = requests.filter(r => !CLOSED.has(r.request_status));
  const list = (open.length ? open : requests.slice(0, 3)).filter(r => r.quotes?.length);
  if (!list.length) return null;
  return h('section', { class: 'card ac-compare' }, h('h2', {}, 'Compare offers'),
    h('p', { class: 'mute' }, open.length ? 'Requests not supplied yet, with every offer side by side.' : 'The latest requests, with every offer side by side.'),
    list.map(r => h('div', { class: 'ac-request', 'data-key': `r${r.request_id}` },
      h('div', { class: 'ac-request-head' }, h('a', { href: `#/r/requests/${r.request_id}` }, h('b', {}, plain(r.request))), h('span', {}, [plain(r.item), ' · ', format(r.qty, 'number'), ' ', r.uom || '']),
        r.can_choose ? h('a', { class: 'btn pri sm', href: `#/r/requests/${r.request_id}` }, 'Choose a supplier') : null),
      h('div', { class: 'ac-offers' }, r.quotes.map(offer)))));
}

/* ---------- hours ready to bill ---------- */

export function readyToBill(list = [], refresh, billHours) {
  if (!list.length) return null;
  return h('section', { class: 'card ac-compare' }, h('h2', {}, 'Ready to bill'),
    h('div', { class: 'ac-offers' }, list.map(c => h('div', { class: 'ac-offer', 'data-key': `c${c.customer_id}` }, h('b', {}, plain(c.customer)),
      h('div', { class: 'ac-offer-price' }, format(c.amount, 'money')), h('small', {}, [format(c.hours, 'number'), ' hours · ', format(c.entries, 'number'), c.entries === 1 ? ' entry' : ' entries']),
      h('button', { type: 'button', class: 'btn pri sm', onclick: () => billHours(refresh, c.customer_id) }, 'Create invoice')))));
}

/* ---------- history ---------- */

const VERBS = { create: 'created', created: 'created', send: 'sent', sent: 'sent', issue: 'issued', settle: 'settled', payment: 'recorded a payment on', tag: 'changed the tags of', tags: 'changed the tags of', update: 'changed', edit: 'changed', delete: 'deleted',
  print: 'printed', receipt: 'gave a receipt for', view: 'viewed', approve: 'approved', approved: 'approved', reject: 'rejected', rejected: 'rejected', accept: 'accepted', void: 'cancelled', convert: 'turned into an order', bill: 'billed', deduct: 'deducted',
  freight_approved: 'approved the freight of', freight_deducted: 'deducted the freight of', freight_cancelled: 'withdrew the freight of', submit: 'submitted', pay: 'paid', stop: 'stopped', resume: 'restarted', attach: 'attached a file to' };
const verb = action => VERBS[action] || `${String(action).replaceAll('_', ' ')} on`;
const dayOf = at => String(at).slice(0, 10);

export async function historyView(ctx, kind) {
  const rows = await api(`/finance/accounting/${kind}/history`).catch(() => null);
  if (!rows) return empty('The history is not available to you.');
  if (!rows.length) return empty('Nothing has been done on these yet.');
  const limit = ctx.state.histLimit || 60;
  const days = Object.entries(Object.groupBy(rows.slice(0, limit), r => dayOf(r.at)));
  return h('section', { class: 'card ac-history' }, days.map(([day, list]) => h('div', { class: 'ac-day', 'data-key': day }, h('h3', {}, format(day, 'date')),
    h('ol', {}, list.map(r => h('li', { 'data-key': `h${r.id}` }, h('i', { 'aria-hidden': 'true' }), h('div', {}, h('b', {}, plain(r.user)), ' ', verb(r.action), ' ', r.href ? h('a', { href: r.href }, plain(r.number)) : plain(r.number)),
      h('time', { datetime: r.at }, new Date(r.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }))))))),
    rows.length > limit ? h('button', { type: 'button', class: 'btn sm', onclick: () => { ctx.state.histLimit = limit + 60; ctx.refresh(); } }, 'Show more') : null);
}

/* ---------- expense charts ---------- */

const COLORS = ['var(--viz-1)', 'var(--viz-2)', 'var(--viz-3)', 'var(--viz-4)', 'var(--viz-5)', 'var(--viz-6)', 'var(--viz-other)'];

/** Horizontal bars. One very large item would flatten the rest, so the scale follows the second largest and the big bar is marked as cut. */
function bars(rows) {
  const top = rows.slice(0, 8);
  const [first, second] = top.map(r => r.value);
  const cut = second > 0 && first > second * 50;
  const scale = cut ? second * 1.15 : first || 1;
  return h('div', { class: 'ac-bars', role: 'img', 'aria-label': `Spending by category: ${top.map(r => `${r.label} ${short(r.value)}`).join(', ')}` }, top.map((r, i) =>
    h('div', { class: 'ac-bar', 'data-key': `b${r.label}` }, h('span', {}, plain(r.label)), h('i', { class: cut && i === 0 ? 'is-cut' : '' }, h('u', { style: `width:${Math.max(2, Math.min(100, r.value / scale * 100))}%;background:${COLORS[i % 6]}` })), h('b', { title: format(r.value, 'money') }, short(r.value)))));
}
function stacked(rows) {
  const total = rows.reduce((n, r) => n + r.value, 0) || 1;
  const parts = rows.map((r, i) => ({ ...r, color: COLORS[Math.min(i, 6)], share: r.value / total * 100 }));
  return [h('div', { class: 'ac-stack', role: 'img', 'aria-label': `Spending by step: ${parts.map(p => `${p.label} ${format(p.share, 'percent')}`).join(', ')}` }, parts.map(p => h('i', { style: `flex:${p.value} 1 0;background:${p.color}`, title: `${p.label}: ${short(p.value)}` }))),
    h('ul', { class: 'ac-legend' }, parts.map(p => h('li', { 'data-key': `s${p.label}` }, h('i', { style: `background:${p.color}`, 'aria-hidden': 'true' }), h('span', {}, plain(p.label)), h('b', {}, short(p.value)), h('small', {}, format(p.share, 'percent')))))];
}
export function spendCharts(data) {
  if (!data.by_category?.length) return null;
  return h('div', { class: 'ac-charts' },
    h('section', { class: 'card' }, h('h2', {}, 'By category'), bars(data.by_category)),
    h('section', { class: 'card' }, h('h2', {}, 'By step of the order'), stacked(data.by_stage || [])));
}
