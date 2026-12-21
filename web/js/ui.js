// DOM builders, API client, formatting and shared widgets. No data is ever parsed as HTML.
import { t, setAmountDisplay } from './i18n.js';
export const state = { currency: null, lang: 'en', usdRate: 2800, me: null, approvals: { visible: false, count: 0 } };
const options = { lang: ['en', 'fr'], currency: ['USD', 'INR', 'CDF'] };
const preferenceKey = key => 'erp-' + state.me.user.id + '-' + key;
export function loadPreferences() {
  for (const [key, allowed] of Object.entries(options)) {
    const saved = localStorage.getItem(preferenceKey(key));
    state[key] = allowed.includes(saved) ? saved : key === 'lang' ? 'en' : baseCurrency();
  }
}
export function savePreference(key, value) {
  if (!options[key]?.includes(value)) return;
  localStorage.setItem(preferenceKey(key), value);
  state[key] = value;
}
const COMMANDS = [];
export const registerCommand = command => COMMANDS.push(command);
/** The menu module sets `palette.source` to the places the search box may open for this person. */
export const palette = { source: null };

const SVG = 'http://www.w3.org/2000/svg';
/* Handlers live on the element, so an in-place refresh can swap them (see morph.js). */
export function relay(e) { return this.handlers?.[e.type]?.call(this, e); }

function build(el, props, children) {
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) {
      (el.handlers ||= {})[k.slice(2)] = v;
      el.addEventListener(k.slice(2), relay);
    } else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : (k === 'aria-label' || k === 'title' || k.startsWith('place')) ? t(v) : v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : t(String(c)));
  return el;
}
export function h(tag, props, ...children) {
  const el = build(document.createElement(tag), props, children);
  // Options only exist after children are added, so the value of a select is applied last.
  if (tag === 'select' && props?.value != null) el.value = props.value;
  return el;
}
export const s = (tag, props, ...children) => build(document.createElementNS(SVG, tag), props, children);

export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/* This tab's own sign-in: kept across a refresh, not shared with other tabs. */
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), b => b.toString(16).padStart(2, '0')).join('');
let tab = sessionStorage.getItem('erp-tab');
let unclaimed = !tab;
export function newTabSession() {
  tab = newId();
  unclaimed = false;
  sessionStorage.setItem('erp-tab', tab);
}
if (!tab) { tab = newId(); sessionStorage.setItem('erp-tab', tab); }
/** Adds this tab to an address the browser opens itself, such as a download. */
export const tabUrl = url => `${url}${url.includes('?') ? '&' : '?'}tab=${tab}&lang=${state.lang}&cur=${state.currency || baseCurrency()}`;

export async function api(path, { method = 'GET', body, raw } = {}) {
  const headers = { 'x-erp-tab': tab, lang: state.lang, cur: state.currency || baseCurrency() };
  if (unclaimed) headers['x-erp-new-tab'] = '1';
  if (state.me) headers['x-csrf-token'] = state.me.csrf;
  if (body !== undefined && !raw) headers['content-type'] = 'application/json';
  const res = await fetch('/api' + path, { method, headers, body: raw ? body : body === undefined ? undefined : JSON.stringify(body) });
  unclaimed = false;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.me) location.reload();
    throw Object.assign(new Error(t(json.error?.message || `Request failed (${res.status})`)), { status: res.status });
  }
  return json.data;
}

export function photoFallback(event) {
  const img = event.currentTarget;
  const match = /\/img\/(people|vehicles)\/(\w+)\.jpg$/.exec(img.src);
  if (match) img.src = '/img/' + match[1] + '-' + match[2] + '.png';
}
export const resource = key => state.me?.resources?.find(r => r.key === key);

let toastTimer;
export function toast(message, error) {
  const el = document.getElementById('toast');
  el.textContent = t(message);
  el.className = error ? 'on err' : 'on';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = ''), 4000);
}
/** Runs a user action and reports failure where the user can see it. */
export async function attempt(fn) {
  try { return await fn(); } catch (e) { toast(e.message, true); }
}

/* ---------- formatting ---------- */

const LABELS = new Map([
  ['mrp', 'replenishment plan'], ['material requirements plan', 'replenishment plan'], ['bom', 'recipes'], ['bom lines', 'recipes'],
  ['lots', 'batches'], ['lot', 'batch'], ['journals', 'ledger entries'], ['journal', 'ledger entry'], ['receive goods', 'receive goods (GRN)']
]);
export const nice = v => {
  const value = String(v ?? '').replaceAll('_', ' ');
  return LABELS.get(value.toLowerCase()) || value;
};
const quantityFormats = { INR: new Intl.NumberFormat('en-IN', { maximumFractionDigits: 3 }), CDF: new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 }) };
const baseCurrency = () => state.me?.base_currency || 'INR';
const unitsPerDollar = () => ({ USD: 1, CDF: state.usdRate, INR: 83, AED: 83 / 22.7, GBP: 83 / 106.5 });
export function convert(value, from, to) {
  const rates = unitsPerDollar();
  return from === to ? Number(value) : Number(value) / rates[from] * rates[to];
}
/** The currency amounts are shown and typed in right now. */
export const shownCurrency = () => state.currency || baseCurrency();
/** A typed amount in the books' currency. */
export const typedToBase = value => (value === '' || value == null ? '' : convert(value, shownCurrency(), baseCurrency()));
export function moneyInput(valueInBase) {
  const currency = state.currency || baseCurrency();
  const initial = valueInBase == null || valueInBase === '' ? '' : convert(valueInBase, baseCurrency(), currency).toFixed(2);
  const input = h('input', { type: 'number', step: 'any', value: initial, 'aria-label': currency });
  input.readBase = () => input.value === initial ? valueInBase : input.value === '' ? null : convert(input.value, currency, baseCurrency());
  return input;
}
// Congolese francs are shown whole ("CDF 130,412"); the stored value keeps its cents.
const money = (v, currency) => currency === 'CDF'
  ? 'CDF ' + (Math.round(Number(v)) || 0).toLocaleString('en-US')
  : new Intl.NumberFormat(baseCurrency() === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency, maximumFractionDigits: 2 }).format(v);
setAmountDisplay(n => { const to = state.currency || baseCurrency(); return !Number.isFinite(n) ? null : money(convert(n, 'CDF', to), to); });
/** A unit rate such as 3,200 CDF/L: converted to the shown currency, keeping its decimals. */
export function rate(value, unit) {
  const m = /^([A-Z]{3})\/(.+)$/.exec(unit || '');
  if (!m) return [format(value, 'number'), unit].filter(Boolean).join(' ');
  const to = state.currency || baseCurrency();
  const n = convert(value, m[1], to);
  return `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(n)} ${to}/${m[2]}`;
}
export const short = (v, from = baseCurrency()) => {
  const currency = state.currency || baseCurrency();
  v = convert(v, from, currency);
  const scales = currency === 'INR' ? [[1e7, 'Cr'], [1e5, 'L']] : [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
  for (const [scale, suffix] of scales) {
    if (Math.abs(v) >= scale) return (currency === 'INR' ? '₹' : currency + ' ') + (v / scale).toFixed(2) + ' ' + suffix;
  }
  return money(v, currency);
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** A calendar date as people say it (9 Oct 2026). Read from the text, so no time zone can move it. */
const day = v => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v)); return m && +m[2] >= 1 && +m[2] <= 12 ? `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}` : String(v); };
export const format = (v, type, currency = baseCurrency()) => {
  if (v == null || v === '') return '–';
  if (type === 'money') return money(convert(v, currency, state.currency || currency), state.currency || currency);
  if (type === 'number' || type === 'stock') return quantityFormats[baseCurrency()].format(v);
  if (type === 'percent') return new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(v) + '%';
  if (type === 'bool') return v ? 'Yes' : 'No';
  if (type === 'date') return day(v);
  // A date that came without a time is stored at midnight UTC; it is shown as a date, not as a made-up time of day.
  if (type === 'datetime' && /T00:00:00(\.000)?Z$/.test(String(v))) return day(v);
  if (type === 'datetime') return new Date(v).toLocaleString(baseCurrency() === 'INR' ? 'en-IN' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  return String(v);
};

const TONE = {
  good: ['ordered', 'fulfilled', 'available', 'approved', 'paid', 'received', 'completed', 'dispatched', 'done', 'closed', 'pass', 'accepted', 'converted', 'present', 'ok'],
  bad: ['blocked', 'rejected', 'cancelled', 'fail', 'absent', 'failed', 'problem'],
  warn: ['waiting', 'pending_approval', 'pending_finance', 'pending', 'quarantine', 'in_progress', 'investigating', 'part_received', 'part_dispatched', 'partial', 'open', 'allocated', 'half_day', 'queued'],
  info: ['now', 'confirmed', 'released', 'planned', 'sent', 'leave']
};
export const tone = v => Object.keys(TONE).find(k => TONE[k].includes(v)) || '';
export const chip = v => h('span', { class: 'chip ' + tone(v) }, nice(v));
/** Label/value pairs as an aligned grid: `rows` is [label, value] where value is text or a node. Empty values are left out. */
export const factsGrid = (rows, className = '') => h('dl', { class: `facts ${className}`.trim() },
  rows.filter(([, value]) => value != null && value !== '' && value !== false).map(([label, value]) => h('div', {}, h('dt', {}, label), h('dd', {}, value))));

/* ---------- layout ---------- */

export const head = (title, sub, ...acts) => h('div', { class: 'head' },
  h('div', {}, h('h1', {}, title), sub ? h('p', { class: 'mute' }, sub) : null),
  h('div', { class: 'acts' }, acts));
export const card = (title, ...content) => h('section', { class: 'card' }, title ? h('h2', {}, title) : null, content);
export const empty = message => h('p', { class: 'mute empty-state' }, message);
/** A screen that only has something to say, such as "not found". */
export const notice = (title, message) => [head(title), empty(message)];

export const pills = (options, current, pick) => h('div', { class: 'pills' }, options.map(([value, label]) =>
  h('button', { class: 'pill', 'data-key': `pill-${value}`, 'aria-pressed': String(value === current), onclick: () => pick(value) }, label)));

export const segmented = (options, current, pick) => h('div', { class: 'segmented', role: 'tablist' }, options.map(([value, label]) =>
  h('button', { type: 'button', role: 'tab', 'aria-selected': String(value === current), onclick: () => pick(value) }, label)));

export function sparkline(data = [], color = 'var(--blue)', formatType = 'number') {
  if (!data.length) return empty('No trend yet.');
  const max = Math.max(1, ...data.map(d => Number(d.value) || 0));
  const n = Math.max(1, data.length - 1);
  const points = data.map((d, i) => `${(i / n) * 100},${28 - ((Number(d.value) || 0) / max) * 24}`).join(' ');
  const current = Number(data.at(-1)?.value || 0);
  const first = Number(data[0]?.value || 0);
  const delta = current - first;
  return h('div', { class: 'spark', role: 'img', 'aria-label': data.map(d => `${d.label}: ${d.value}`).join(', ') },
    s('svg', { viewBox: '0 0 100 30', preserveAspectRatio: 'none' }, s('polyline', { points, fill: 'none', stroke: color, 'stroke-width': 2.4, 'vector-effect': 'non-scaling-stroke' })),
    h('div', { class: 'spark-labels' }, h('span', {}, data[0].label), h('span', {}, data.at(-1).label)),
    h('div', { class: 'spark-meta' }, h('span', {}, `Now ${format(current, formatType)}`), h('span', {}, `${delta >= 0 ? '+' : ''}${format(delta, formatType)} over period`)));
}

export function bullet(value, target, label = 'Target') {
  const max = Math.max(1, value, target || 0);
  return h('div', { class: 'bullet', role: 'img', 'aria-label': `${format(value, 'number')} against ${label} ${format(target, 'number')}` },
    h('span', { class: 'bullet-track' }, h('i', { style: `width:${Math.min(100, value / max * 100)}%` }), h('b', { style: `left:${Math.min(100, target / max * 100)}%` })),
    h('small', {}, `${format(value, 'number')} / ${format(target, 'number')}`));
}

export function lane(title, rows = [], render = row => h('div', { class: 'lane-item' }, h('b', {}, row.title || row.name || `#${row.id}`), row.sub ? h('small', {}, row.sub) : null, row.status ? chip(row.status) : null)) {
  return h('section', { class: 'lane' }, h('h3', {}, title, h('span', { class: 'count soft' }, rows.length)), rows.length ? rows.map(render) : h('p', { class: 'mute' }, 'Nothing here.'));
}

export const timeline = (rows = []) => h('ol', { class: 'timeline' }, rows.length ? rows.map(r => h('li', {}, h('i', {}), h('div', {}, h('b', {}, r.title || r.name), r.sub ? h('small', {}, r.sub) : null, r.date ? h('small', { class: 'mute' }, r.date) : null))) : h('li', { class: 'mute' }, 'No exceptions.'));
export const stepper = (steps = []) => h('ol', { class: 'stepper' }, steps.map(s => h('li', { class: s.state || '' }, h('i', {}), h('div', {}, h('b', {}, s.label), s.note ? h('small', {}, nice(s.note)) : null))));
export const heatStrip = (rows = [], days = []) => h('div', { class: 'heat' }, rows.length ? rows.map(row => h('div', { class: 'heat-row' }, h('span', {}, row.label), h('div', {}, days.map(day => h('i', { class: row.values?.[day] || 'empty', title: `${row.label} ${day}` })))) ) : empty('No attendance data.'));

export function sheet(title, content, actions = null) {
  const d = h('dialog', { class: 'sheet' }, h('form', { method: 'dialog' }, h('div', { class: 'sheet-head' }, h('h2', {}, title), h('button', { class: 'icon-btn', value: 'cancel', 'aria-label': 'Close' }, '×')), content, actions ? h('div', { class: 'sheet-actions' }, actions) : null));
  d.addEventListener('close', () => d.remove());
  document.body.append(d); d.showModal(); return d;
}

export function popover(anchor, content) {
  const p = h('div', { class: 'popover', role: 'dialog' }, content);
  document.body.append(p);
  const box = anchor.getBoundingClientRect();
  p.style.top = `${box.bottom + 8}px`; p.style.left = `${Math.min(box.left, innerWidth - p.offsetWidth - 12)}px`;
  const close = e => { if (!p.contains(e.target) && e.target !== anchor) { p.remove(); removeEventListener('click', close); } };
  setTimeout(() => addEventListener('click', close), 0); return p;
}

export const inspector = (title, content) => sheet(title, content);

export function commandPalette() {
  const resources = (state.me?.resources || []).filter(r => r.can?.view || r.can?.create);
  const focused = palette.source?.();
  const entries = focused ? [...focused, ...COMMANDS.filter(command => !command.show || command.show())] : [
    { label: 'Go to home', path: '#/' }, { label: 'Open reports', path: '#/reports' }, { label: 'Open approvals', path: '#/approvals' },
    ...resources.map(r => ({ label: `Open ${nice(r.label)}`, path: `#/r/${r.key}` })),
    ...resources.filter(r => r.can?.create).map(r => ({ label: `New ${nice(r.label)}`, path: `#/r/${r.key}?new=1` })),
    ...COMMANDS.filter(command => !command.show || command.show())
  ];
  const input = h('input', { type: 'search', placeholder: 'Search commands or records', autofocus: true });
  const list = h('div', { class: 'palette-list' });
  const draw = () => {
    const q = input.value.toLowerCase();
    list.replaceChildren(...entries.filter(e => e.label.toLowerCase().includes(q)).slice(0, 12).map(e => h('button', { class: 'palette-item', onclick: () => { d.close(); e.run ? e.run() : location.hash = e.path; } }, e.label)));
  };
  input.addEventListener('input', draw);
  const d = sheet('Command palette', h('div', { class: 'palette' }, input, list));
  draw(); input.focus(); return d;
}

export function table(columns, rows, { totals, href, sort, onSort, currency } = {}) {
  const numeric = c => ['number', 'money', 'stock', 'percent'].includes(c.type);
  const cell = (row, c) => {
    const v = row._labels?.[c.key] ?? row[c.key];
    if (c.render) return c.render(row);
    if (typeof v === 'string' && (row._labels?.[c.key] != null || ['text', 'textarea', 'email'].includes(c.type))) return document.createTextNode ? document.createTextNode(v) : v;
    if (c.type === 'status' || c.key === 'status') return v ? chip(v) : '–';
    return c.type === 'select' && v ? nice(v).replace(/^./, x => x.toUpperCase()) : format(v, c.type, currency || row.currency || baseCurrency());
  };
  return h('div', { class: 'table' }, h('table', {},
    h('thead', {}, h('tr', {}, columns.map(c => h('th', { class: numeric(c) ? 'num' : null },
      onSort && c.label ? h('button', { onclick: () => onSort(c.key) }, c.label, sort?.key === c.key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '') : c.label)))),
    h('tbody', {}, rows.length ? rows.map(row => {
      const link = href?.(row);
      return h('tr', {
        'data-key': row.id,
        'data-href': link,
        tabindex: link ? 0 : null,
        onclick: link ? e => { if (!e.target.closest('button,a,input')) location.hash = link; } : null,
        onkeydown: link ? e => { if (e.key === 'Enter' && e.target.tagName === 'TR') location.hash = link; } : null
      }, columns.map(c => h('td', { class: numeric(c) ? 'num' : null, 'data-label': c.label || '' }, cell(row, c))));
    }) : h('tr', {}, h('td', { colspan: columns.length, class: 'mute' }, 'Nothing here yet.'))),
    totals && rows.length ? h('tfoot', {}, h('tr', {}, columns.map(c => h('td', { class: numeric(c) ? 'num' : null, 'data-label': c.label || '' }, totals[c.key] == null ? '' : format(totals[c.key], c.type))))) : null));
}

/** Modal dialog. `submit` may throw to keep the dialog open and show the message. */
export function dialog(title, content, submit, label = 'Save') {
  const error = h('p', { class: 'error', hidden: true });
  const ok = submit && h('button', { class: 'btn pri' }, label);
  const d = h('dialog', { class: 'sheet' }, h('form', {
    onsubmit: async e => {
      e.preventDefault();
      ok.disabled = true;
      try {
        await submit();
        d.close();
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      }
      ok.disabled = false;
    }
  }, h('h2', {}, title), content, error,
    h('div', { class: 'acts' }, h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, submit ? 'Cancel' : 'Close'), ok)));
  // The order summary is background: it sits under the form, folded away.
  for (const fold of d.querySelectorAll?.('.summary-fold') || []) error.before(fold);
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
  return d;
}
