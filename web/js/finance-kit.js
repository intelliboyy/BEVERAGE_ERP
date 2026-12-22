// Shared parts of the finance and accounting pages: page header, period bar, status and tag chips, paid bar, and one table with sorting, paging and a grid view.
import { h, s, state, empty, format, short } from './ui.js';
import { t } from './i18n.js';

const raw = text => document.createTextNode(String(text ?? ''));
/** Names, numbers and notes people typed: shown as they are, never translated. */
export const plain = text => (text == null || text === '' ? '–' : raw(text));

const ICONS = {
  estimate: 'M6 3h8l4 4v14H6zM14 3v4h4M9 13h6M9 17h4', received: 'M4 13h5l1.500 3h3L15 13h5M4 13l3-8h10l3 8v6H4z', invoice: 'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6', bill: 'M6 3h12v18H6zM12 7v10M14.500 9.500c-.6-1-4.700-1.200-4.700.8 0 2.200 4.800 1.200 4.800 3.500 0 2-4.200 2-5 .7',
  income: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 8v8M8 12h8', expense: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M8 12h8', recurring: 'M8 20V5M4.500 8.500 8 5l3.500 3.500M16 4v15M12.500 15.500 16 19l3.500-3.500', payment: 'M3 7h18v11H3zM3 11h18M7 15h4', hours: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7v5l3 2',
  freight: 'M2 6h12v10H2zM14 10h4l4 3v3h-8M6 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4M18 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4', chart: 'M4 20V4M4 20h16M8 16v-5M12 16V8M16 16v-7', money: 'M3 6h18v12H3zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6', globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',
  tag: 'M3 12V4h8l10 10-8 8zM7.500 8h.01', truck: 'M2 6h12v10H2zM14 10h4l4 3v3h-8', box: 'M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8', gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6M12 3v3M12 18v3M3 12h3M18 12h3M5.600 5.600l2.100 2.100M16.300 16.300l2.100 2.100M5.600 18.400l2.100-2.100M16.300 7.700l2.100-2.100', people: 'M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6M3 20c0-4 3-6 6-6s6 2 6 6M16 5.500a3 3 0 0 1 0 5.500M18 14.500c2 .8 3 2.700 3 5.500',
  briefcase: 'M3 8h18v12H3zM9 8V5h6v3M3 13h18', plus: 'M12 5v14M5 12h14', left: 'm15 5-7 7 7 7', right: 'm9 5 7 7-7 7', down: 'm6 9 6 6 6-6', grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z', list: 'M4 6h16M4 12h16M4 18h16', calendar: 'M4 6h16v14H4zM4 10h16M8 3v5M16 3v5', home: 'M4 11 12 4l8 7v9H4z', check: 'm5 13 4 4L19 7', alert: 'M12 4 2.500 20h19zM12 10v4M12 17h.01', receipt: 'M6 3h12v18l-2-1.500L14 21l-2-1.500L10 21l-2-1.500L6 21zM9 8h6M9 12h6', bank: 'M4 10h16L12 4zM6 10v7M10 10v7M14 10v7M18 10v7M4 20h16'
};
export const icon = (name, size = 16) => s('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, s('path', { d: ICONS[name] || ICONS.invoice }));

/* ---------- status, tags, people ---------- */

const STATUS = {
  draft: ['Draft', 'grey'], sent: ['Sent', 'blue'], viewed: ['Viewed', 'violet'], accepted: ['Accepted', 'green'], rejected: ['Rejected', 'red'], expired: ['Expired', 'amber'], converted: ['Became an order', 'green'], waiting: ['Waiting', 'amber'],
  open: ['Not paid', 'blue'], partial: ['Partly paid', 'amber'], paid: ['Paid', 'green'], overdue: ['Overdue', 'red'], void: ['Void', 'grey'], mismatch: ['Does not match', 'red'], received: ['Received', 'green'], active: ['Active', 'green'], stopped: ['Stopped', 'grey'],
  billed: ['Billed', 'green'], on_time: ['On time', 'green'], late: ['Late', 'red'], approved: ['Approved', 'green'], to_deduct: ['To deduct', 'amber'], deducted: ['Deducted', 'green'], cancelled: ['Withdrawn', 'grey'], pending_finance: ['Awaiting Finance', 'amber'], pending_approval: ['Awaiting approval', 'amber'], 'not invoiced': ['Not invoiced', 'grey']
};
/** `own` renames a status for one page, for example an open billable hour is "To bill". */
export const statusLabel = (status, own = {}) => own[status] || STATUS[status]?.[0] || String(status ?? '–').replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());
export const statusChip = (status, own) => h('span', { class: `fk-status fk-${STATUS[status]?.[1] || 'grey'}` }, statusLabel(status, own));
export const tagChips = (tags = []) => (tags.length ? h('span', { class: 'fk-tags' }, tags.map(tag => h('span', { class: `fk-tag fk-${tag.color}` }, raw(tag.name)))) : null);

const HUES = ['blue', 'violet', 'teal', 'amber', 'pink', 'green'];
const hue = name => HUES[[...String(name)].reduce((n, c) => (n * 31 + c.codePointAt(0)) % 997, 7) % HUES.length];
/** A round letter badge beside the name. `contact` is {kind, id, name} or a plain name. */
export function contactChip(contact) {
  const name = contact?.name ?? contact;
  if (!name) return '–';
  const words = String(name).split(/\s+/).filter(Boolean);
  return h('span', { class: 'fk-contact' }, h('span', { class: `fk-avatar fk-${hue(name)}`, 'aria-hidden': 'true' }, raw(((words[0]?.[0] || '') + (words.length > 1 ? words.at(-1)[0] : '')).toUpperCase())), h('span', {}, raw(name)));
}

export function paidBar(percent) {
  const share = Math.max(0, Math.min(100, Number(percent) || 0));
  return h('span', { class: 'fk-paid', role: 'img', 'aria-label': `${format(share, 'percent')} paid` }, h('span', { class: 'fk-paid-track' }, h('span', { class: `fk-paid-fill ${share >= 100 ? 'is-full' : ''}`, style: `width:${share}%` })), h('small', {}, format(share, 'percent')));
}
export const orderLink = row => (row.order_id ? h('a', { href: `#/order/${row.order_id}` }, raw(row.order_number || `#${row.order_id}`)) : '–');

/* ---------- page header ---------- */

/** crumbs: [[label, href], …]. The page's own name is added last. */
export const pageHead = (title, { crumbs = [], sub = null, actions = [] } = {}) => h('header', { class: 'fk-head' },
  h('div', {}, h('nav', { class: 'fk-crumbs', 'aria-label': 'Path' }, h('a', { href: '#/', 'aria-label': 'Home' }, icon('home', 14)), crumbs.map(([label, href]) => [icon('right', 11), href ? h('a', { href }, label) : h('span', {}, label)]), icon('right', 11), h('span', { 'aria-current': 'page' }, title)),
    h('h1', {}, title), sub ? h('p', { class: 'mute' }, sub) : null),
  h('div', { class: 'fk-actions' }, actions));

/* ---------- period ---------- */

const pad = n => String(n).padStart(2, '0');
const iso = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const UNITS = [['month', 'Month'], ['quarter', 'Quarter'], ['year', 'Year'], ['all', 'All time']];
const KEEP = 'erp-finance-period';
export function periodRange(unit, anchor) {
  const [y, m] = anchor.split('-').map(Number);
  if (unit === 'year') return { from: `${y}-01-01`, to: `${y}-12-31` };
  if (unit === 'quarter') { const first = Math.floor((m - 1) / 3) * 3; return { from: iso(new Date(y, first, 1)), to: iso(new Date(y, first + 3, 0)) }; }
  if (unit === 'month') return { from: iso(new Date(y, m - 1, 1)), to: iso(new Date(y, m, 0)) };
  return { from: '', to: '' };
}
/** The chosen period is kept for this tab, so every finance page shows the same dates. */
export function period(fallback = 'year') {
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem(KEEP)); } catch { /* an old or damaged value: start again */ }
  const unit = UNITS.some(([key]) => key === saved?.unit) ? saved.unit : fallback;
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(saved?.anchor || '') ? saved.anchor : iso(new Date());
  return { unit, anchor, ...periodRange(unit, anchor) };
}
export function periodBar(refresh, fallback = 'year') {
  const now = period(fallback);
  const save = next => { sessionStorage.setItem(KEEP, JSON.stringify({ unit: next.unit, anchor: next.anchor })); refresh(); };
  const step = way => { const [y, m] = now.anchor.split('-').map(Number); save({ unit: now.unit, anchor: iso(new Date(y, m - 1 + way * { month: 1, quarter: 3, year: 12, all: 0 }[now.unit], 1)) }); };
  const all = now.unit === 'all';
  return h('div', { class: 'fk-period', role: 'group', 'aria-label': 'Period' },
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Earlier', disabled: all, onclick: () => step(-1) }, icon('left', 14)),
    h('span', { class: 'fk-range' }, icon('calendar', 14), all ? 'All time' : [format(now.from, 'date'), ' – ', format(now.to, 'date')]),
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Later', disabled: all, onclick: () => step(1) }, icon('right', 14)),
    h('select', { 'aria-label': 'Period length', value: now.unit, onchange: e => save({ unit: e.target.value, anchor: iso(new Date()) }) }, UNITS.map(([value, label]) => h('option', { value }, label))));
}

/* ---------- table with sorting, pages and a grid ---------- */

const text = value => (value && typeof value === 'object' ? value.name ?? '' : value);
function compare(a, b) {
  const [x, y] = [text(a), text(b)];
  if (x == null || x === '') return 1;
  if (y == null || y === '') return -1;
  return typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
}
const SIZES = [10, 25, 50, 100];
const NUMERIC = new Set(['money', 'number', 'percent']);
const cell = (column, row) => (column.render ? column.render(row) : column.type ? format(row[column.key], column.type) : plain(text(row[column.key])));

/** columns: {key, label, type?, render?, sort? (false to switch off, or row => value)}. `view` is the page's own ctx.state object: it keeps sort, page, size and layout.
 *  gridCard(row) draws one card of the grid view; leave it out and only the list is offered. */
export function dataTable(view, refresh, { columns, rows, href, gridCard, emptyText = 'Nothing in this period yet.', totals = null, tools = null }) {
  const own = (view.table ??= { sort: null, dir: 'desc', page: 1, size: 10, layout: 'list' });
  const sorting = columns.find(c => c.key === own.sort);
  const pick = typeof sorting?.sort === 'function' ? sorting.sort : row => row[own.sort];
  const sorted = sorting ? [...rows].sort((a, b) => compare(pick(a), pick(b)) * (own.dir === 'asc' || [pick(a), pick(b)].some(v => text(v) == null || text(v) === '') ? 1 : -1)) : rows;
  const pages = Math.max(1, Math.ceil(sorted.length / own.size));
  const page = Math.min(own.page, pages), start = (page - 1) * own.size;
  const shown = sorted.slice(start, start + own.size);
  const go = patch => { Object.assign(own, patch); refresh(); };
  const sortBy = key => go({ sort: key, dir: own.sort === key && own.dir === 'asc' ? 'desc' : 'asc', page: 1 });
  const open = link => e => { if (link && !e.target.closest('a, button, input, select')) location.hash = link; };
  const list = () => h('div', { class: 'fk-scroll' }, h('table', { class: 'fk-table' },
    h('thead', {}, h('tr', {}, columns.map(c => h('th', { class: NUMERIC.has(c.type) ? 'num' : null, 'aria-sort': own.sort === c.key ? (own.dir === 'asc' ? 'ascending' : 'descending') : null }, c.sort === false || !c.label ? c.label
      : h('button', { type: 'button', onclick: () => sortBy(c.key) }, c.label, h('i', { 'aria-hidden': 'true' }, own.sort === c.key ? (own.dir === 'asc' ? '↑' : '↓') : '↕')))))),
    h('tbody', {}, shown.map(row => { const link = href?.(row); return h('tr', { 'data-key': `${row.entity || ''}${row.id}`, tabindex: link ? 0 : null, class: link ? 'is-link' : null, onclick: open(link), onkeydown: link ? e => { if (e.key === 'Enter' && e.target.tagName === 'TR') location.hash = link; } : null },
      columns.map(c => h('td', { class: NUMERIC.has(c.type) ? 'num' : null, 'data-label': c.label ? t(c.label) : null }, cell(c, row)))); })),
    totals ? h('tfoot', {}, h('tr', {}, columns.map((c, i) => h('td', { class: NUMERIC.has(c.type) ? 'num' : null }, i === 0 && totals[c.key] == null ? 'Total' : totals[c.key] == null ? '' : format(totals[c.key], c.type))))) : null));
  const grid = () => h('div', { class: 'fk-grid' }, shown.map(row => { const link = href?.(row); return h('article', { class: `fk-card ${link ? 'is-link' : ''}`, 'data-key': `g${row.entity || ''}${row.id}`, onclick: open(link) }, gridCard(row)); }));
  const layout = (key, label) => h('button', { type: 'button', class: 'icon-btn', 'aria-label': label, title: label, 'aria-pressed': String(own.layout === key), onclick: () => go({ layout: key }) }, icon(key));
  return h('section', { class: 'card fk-data' },
    tools || gridCard ? h('div', { class: 'fk-tools' }, tools, gridCard ? h('span', { class: 'fk-layout' }, layout('grid', 'Grid view'), layout('list', 'List view')) : null) : null,
    !rows.length ? empty(emptyText) : own.layout === 'grid' && gridCard ? grid() : list(),
    rows.length ? h('div', { class: 'fk-pager' },
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Previous page', disabled: page <= 1, onclick: () => go({ page: page - 1 }) }, icon('left', 14)), h('span', {}, `${page} / ${pages}`),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Next page', disabled: page >= pages, onclick: () => go({ page: page + 1 }) }, icon('right', 14)),
      h('select', { 'aria-label': 'Rows per page', value: String(own.size), onchange: e => go({ size: Number(e.target.value), page: 1 }) }, SIZES.map(n => h('option', { value: String(n) }, String(n)))),
      h('span', { class: 'mute' }, `${start + 1} – ${start + shown.length} / ${rows.length}`)) : null);
}

/** One headline figure. */
export const figure = (label, value, { note = null, tone = '', href = null, type = 'money' } = {}) => h(href ? 'a' : 'div', { class: `fk-figure ${tone}`, href }, h('span', {}, label), h('b', { title: type === 'money' ? format(value, 'money') : null }, type === 'money' ? short(value) : format(value, type)), note ? h('small', {}, note) : null);
export const mayFinance = () => Boolean(state.me?.can?.finance);
