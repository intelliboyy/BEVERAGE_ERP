import { api, h } from './ui.js';
import { t as translate } from './i18n.js';

const clean = value => String(value || '').toLowerCase().replace(/\s+/g, '');
export function pickValue(text, rows, allowNew) {
  const name = text.trim();
  const row = rows.find(r => name && clean(r.label) === clean(name));
  return { id: row?.id ?? null, name: row?.label ?? name, isNew: !!(allowNew && name && !row), row: row ?? null };
}

let seq = 0;
export function pickBox({ kind, name, label, value = '', allowNew = false, onPick, onEdit, placeholder, options, search }) {
  let selected = typeof value === 'object' && value ? value : null;
  const key = 'pick-' + ++seq;
  const input = h('input', { name, placeholder, value: selected?.label || value || '', autocomplete: 'off', role: 'combobox', 'aria-label': label, 'aria-controls': key, 'aria-expanded': 'false' });
  const list = h('div', { id: key, class: 'pick-list', role: 'listbox', hidden: true });
  const node = h('div', { class: 'pick-box', 'data-key': key + '-box' }, input, list);
  let rows = [], active = -1, page = 0, total = 0, ticket = 0, busy = false, timer, query = '';
  const read = () => selected && selected.label === input.value ? { id: selected.id, name: selected.label, row: selected, isNew: false } : pickValue(input.value, options || rows, allowNew);
  const close = () => { clearTimeout(timer); ticket++; busy = false; list.hidden = true; input.setAttribute('aria-expanded', 'false'); };
  function choose(row, silent = false) {
    selected = row;
    input.value = row.label;
    close();
    if (!silent) { onPick?.(read()); node.dispatchEvent(new Event('change', { bubbles: true })); }
  }
  function draw() {
    const first = Math.max(0, Math.floor(list.scrollTop / 40) - 2);
    const spacer = count => h('div', { style: 'height:' + count * 40 + 'px' });
    const slice = rows.slice(first, first + 12);
    list.replaceChildren(spacer(first), ...slice.map((r, i) => h('button', { type: 'button', tabindex: -1, role: 'option', 'aria-selected': String(first + i === active), onmousedown: e => e.preventDefault(), onclick: () => choose(r) }, r.label, r.sub ? h('small', {}, r.sub) : null)), spacer(Math.max(0, rows.length - first - slice.length)));
  }
  async function more() {
    if (busy || (page && rows.length >= total)) return;
    busy = true;
    const id = ticket;
    try {
      let data;
      if (search) data = await search(query, page + 1);
      else if (options) {
        const matches = options.filter(r => clean(r.label + ' ' + (r.sub || '')).includes(clean(query)));
        data = { rows: matches.slice(page * 20, (page + 1) * 20), total: matches.length };
      } else data = await api('/search/' + kind + '?' + new URLSearchParams({ q: query, page: page + 1, size: 20 }));
      if (id !== ticket) return;
      const next = data?.rows || [];
      rows.push(...next); total = next.length ? Number(data.total) || rows.length : rows.length; page++;
      draw();
      if (!rows.length) list.textContent = translate(allowNew && query ? 'No matches. What you typed will be used.' : 'No matches');
    } catch { if (id === ticket) list.textContent = translate('Search is unavailable.'); }
    finally { if (id === ticket) busy = false; }
  }
  function open(delay) {
    close(); query = selected ? '' : input.value.trim(); rows = []; page = total = 0; active = -1;
    list.scrollTop = 0; list.textContent = translate('Searching…'); list.hidden = false;
    input.setAttribute('aria-expanded', 'true'); timer = setTimeout(more, delay);
  }
  // A window puts the cursor in its first field: a box that already has its answer stays closed until it is clicked.
  input.addEventListener('focus', () => { if (!selected) open(0); });
  input.addEventListener('click', () => { if (list.hidden) open(0); });
  input.addEventListener('input', () => { selected = null; open(180); onEdit?.(read()); });
  input.addEventListener('blur', close);
  list.addEventListener('scroll', () => { if (rows.length) draw(); if (list.scrollTop + list.clientHeight >= list.scrollHeight - 80) more(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'Escape') return close();
    if (e.key === 'Enter' && !list.hidden && active >= 0) { e.preventDefault(); choose(rows[active]); }
    if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    if (list.hidden) return open(0);
    active = Math.min(rows.length - 1, Math.max(0, active + (e.key === 'ArrowDown' ? 1 : -1)));
    list.scrollTop = Math.max(0, active * 40 - 80); draw();
    if (active >= rows.length - 2) more();
  });
  return { node, input, read, choose };
}

