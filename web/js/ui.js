// DOM builders, API client, formatting and shared widgets. No data is ever parsed as HTML.
export const state = { me: null };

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
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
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
export const tabUrl = url => `${url}${url.includes('?') ? '&' : '?'}tab=${tab}`;

export async function api(path, { method = 'GET', body, raw } = {}) {
  const headers = { 'x-erp-tab': tab };
  if (unclaimed) headers['x-erp-new-tab'] = '1';
  if (state.me) headers['x-csrf-token'] = state.me.csrf;
  if (body !== undefined && !raw) headers['content-type'] = 'application/json';
  const res = await fetch('/api' + path, { method, headers, body: raw ? body : body === undefined ? undefined : JSON.stringify(body) });
  unclaimed = false;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.me) location.reload();
    throw Object.assign(new Error(json.error?.message || `Request failed (${res.status})`), { status: res.status });
  }
  return json.data;
}

export const resource = key => state.me.resources.find(r => r.key === key);

let toastTimer;
export function toast(message, error) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.className = error ? 'on err' : 'on';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = ''), 4000);
}
/** Runs a user action and reports failure where the user can see it. */
export async function attempt(fn) {
  try { return await fn(); } catch (e) { toast(e.message, true); }
}

/* ---------- formatting ---------- */

export const nice = v => String(v ?? '').replaceAll('_', ' ');
const nf = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 3 });
const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });
export const short = v => (Math.abs(v) >= 1e7 ? `₹${(v / 1e7).toFixed(2)} Cr` : Math.abs(v) >= 1e5 ? `₹${(v / 1e5).toFixed(2)} L` : inr.format(v));
export const format = (v, type) => {
  if (v == null || v === '') return '–';
  if (type === 'money') return inr.format(v);
  if (type === 'number' || type === 'stock') return nf.format(v);
  if (type === 'percent') return nf.format(v) + '%';
  if (type === 'bool') return v ? 'Yes' : 'No';
  if (type === 'datetime') return new Date(v).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
  return String(v);
};

const TONE = {
  good: ['ordered', 'fulfilled', 'available', 'approved', 'paid', 'received', 'completed', 'dispatched', 'done', 'closed', 'pass', 'accepted', 'converted', 'present', 'ok'],
  bad: ['blocked', 'rejected', 'cancelled', 'fail', 'absent', 'failed'],
  warn: ['pending_approval', 'pending_finance', 'pending', 'quarantine', 'in_progress', 'investigating', 'part_received', 'partial', 'open', 'allocated', 'half_day', 'queued'],
  info: ['confirmed', 'released', 'planned', 'sent', 'leave']
};
export const tone = v => Object.keys(TONE).find(k => TONE[k].includes(v)) || '';
export const chip = v => h('span', { class: 'chip ' + tone(v) }, nice(v));

/* ---------- layout ---------- */

export const head = (title, sub, ...acts) => h('div', { class: 'head' },
  h('div', {}, h('h1', {}, title), sub ? h('p', { class: 'mute' }, sub) : null),
  h('div', { class: 'acts' }, acts));
export const card = (title, ...content) => h('section', { class: 'card' }, title ? h('h2', {}, title) : null, content);
export const empty = message => h('p', { class: 'mute' }, message);
/** A screen that only has something to say, such as "not found". */
export const notice = (title, message) => [head(title), empty(message)];

export const pills = (options, current, pick) => h('div', { class: 'pills' }, options.map(([value, label]) =>
  h('button', { class: 'pill', 'data-key': `pill-${value}`, 'aria-pressed': String(value === current), onclick: () => pick(value) }, label)));

export function table(columns, rows, { totals, href, sort, onSort } = {}) {
  const numeric = c => ['number', 'money', 'stock', 'percent'].includes(c.type);
  const cell = (row, c) => {
    const v = row._labels?.[c.key] ?? row[c.key];
    if (c.render) return c.render(row);
    if (c.type === 'status' || c.key === 'status') return v ? chip(v) : '–';
    return c.type === 'select' && v ? nice(v).replace(/^./, x => x.toUpperCase()) : format(v, c.type);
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
  const d = h('dialog', {}, h('form', {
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
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
  return d;
}
