// The finance dashboard's charts, drawn as SVG. Across the page one colour rule holds: blue is money coming in or added, orange is money going out or taken off.
// Widths are percentages and heights are pixels, so a chart fits any width and its text never stretches.
import { h, s, state, short, format, convert, shownCurrency } from './ui.js';
import { t } from './i18n.js';
import { plain } from './finance-kit.js';
import { monthLabel, topGroups, vizColor } from './viz.js';

const p = v => `${Math.round(v * 1000) / 1000}%`;
const sum = list => list.reduce((total, v) => total + v, 0);
const money = v => format(v, 'money');
/** "CDF 600.00 K" as "CDF 600 K", and "CDF 12.90 M" as "CDF 12.9 M". */
const trimmed = v => short(v).replace(/(\.\d*?)0+(?= )/, '$1').replace(/\.(?= )/, '');
/** Without the currency, for places where a heading already names it. */
export const compact = v => trimmed(v).replace(/^(₹|[A-Z]{3} )/, '');
/** Built as a text node: h() would read "CDF 2.67 B" as the amount 2.67 and round it. */
export const brief = v => plain(trimmed(v));
const signed = v => (v ? (v < 0 ? '−' : '+') + compact(Math.abs(v)) : '0');

/* ---------- exact figures on hover and on focus ---------- */

function show(box, i, tips) {
  const mark = box.querySelector(box.dataset.place === 'side' ? `.fd-hit[data-i="${i}"]` : `g[data-i="${i}"] rect:not(.fd-hit)`) || box.querySelector(`[data-i="${i}"]`);
  const tip = box.querySelector('.fd-tip');
  if (!mark || !tip) return;
  for (const el of box.querySelectorAll('[data-i]')) el.classList.toggle('is-on', el.dataset.i === String(i));
  box.classList.add('is-active');
  if (box.dataset.at === String(i)) return;
  box.dataset.at = i;
  const { title, rows = [], note } = tips(i);
  tip.replaceChildren(h('b', {}, title), h('dl', {}, rows.map(([label, value, key]) => h('div', {}, h('dt', {}, key ? h('i', { class: `fd-key k-${key}` }) : null, label), h('dd', {}, value)))), ...(note ? [h('p', {}, note)] : []));
  const area = box.getBoundingClientRect(), at = mark.getBoundingClientRect(), w = tip.offsetWidth, tall = tip.offsetHeight;
  const beside = box.dataset.place === 'side';
  const right = at.right - area.left + 8;
  const left = beside ? (right + w <= area.width ? right : at.left - area.left - w - 8) : at.left - area.left + at.width / 2 - w / 2;
  const above = at.top - area.top - tall - (box.classList.contains('is-wide') ? 26 : 8); // the standing steps carry their figure on top
  tip.style.left = `${Math.max(0, Math.min(left, area.width - w))}px`;
  tip.style.top = `${beside ? 0 : area.top + above > 60 ? above : at.bottom - area.top + 8}px`;
}
function hide(box) {
  box.classList.remove('is-active');
  delete box.dataset.at;
  for (const el of box.querySelectorAll('.is-on')) el.classList.remove('is-on');
}
/** Makes a chart answer to the pointer and to the arrow keys. Marks carry data-i; `tips(i)` gives {title, rows, note}.
 *  Handlers look things up from the event, because a redraw moves them onto the elements already in the page. */
function live(cls, label, count, tips, body, place = 'above') {
  const point = e => { const mark = e.target.closest('[data-i]'); if (mark) show(e.currentTarget, Number(mark.dataset.i), tips); };
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  return h('div', {
    class: `fd-chart ${cls}`, tabindex: 0, role: 'group', 'aria-label': label, 'data-place': place,
    onpointermove: point, onpointerdown: point, onpointerleave: e => hide(e.currentTarget), onblur: e => hide(e.currentTarget),
    onfocus: e => { if (e.currentTarget.matches(':focus-visible')) show(e.currentTarget, 0, tips); },
    onkeydown: e => {
      const box = e.currentTarget, now = Number(box.dataset.at ?? -1);
      if (e.key === 'Escape') return hide(box);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? count - 1 : step[e.key] ? Math.max(0, Math.min(count - 1, now + step[e.key])) : null;
      if (next == null) return;
      e.preventDefault();
      show(box, next, tips);
    }
  }, body, h('div', { class: 'fd-tip', 'aria-live': 'polite' }));
}
const drawing = (height, label, ...marks) => s('svg', { width: '100%', height, role: 'img', 'aria-label': label, focusable: 'false' }, marks);
const describe = (rows, value = money) => rows.map(r => `${t(r.label)}: ${value(r.value)}`).join(', ');

/* ---------- scales ---------- */

const FAR = 12;
/** The largest value a scale should cover. One figure many times bigger than all the others together would flatten them, so it is left out here and drawn cut. */
export function fairTop(values) {
  const list = values.map(Math.abs).filter(v => v > 0).sort((a, b) => b - a);
  while (list.length > 2 && list[0] > FAR * sum(list.slice(1))) list.shift();
  return list[0] || 0;
}
/** Round steps in the currency on screen, given back in the books' currency. */
function ticks(low, high) {
  const books = state.me?.base_currency || 'CDF', seen = shownCurrency();
  const [a, b] = [convert(low, books, seen), convert(high, books, seen)];
  const rough = (b - a) / 4 || 1, power = 10 ** Math.floor(Math.log10(rough));
  const size = [1, 2, 2.5, 5, 10].map(n => n * power).find(n => n >= rough);
  const out = [];
  for (let v = Math.floor(a / size) * size; v < b + size * 0.999; v += size) out.push(convert(v, seen, books));
  return out;
}

/* ---------- small line for a headline figure ---------- */

export function trend(values, label) {
  const low = Math.min(...values), high = Math.max(...values), span = high - low || 1;
  const x = i => 1.5 + (i / Math.max(1, values.length - 1)) * 95, y = v => 32 - ((v - low) / span) * 26;
  return s('svg', { class: 'fd-trend', width: '100%', height: 38, role: 'img', 'aria-label': `${t(label)}, ${t('last 12 months')}: ${values.map(money).join(', ')}` },
    low < 0 && high > 0 ? s('line', { class: 'fd-zero', x1: 0, x2: '100%', y1: y(0), y2: y(0) }) : null,
    values.slice(1).map((v, i) => s('line', { class: 'fd-line', x1: p(x(i)), y1: y(values[i]), x2: p(x(i + 1)), y2: y(v) })),
    s('circle', { class: 'fd-end', cx: p(x(values.length - 1)), cy: y(values.at(-1)), r: 4 }));
}

/* ---------- money in and out by month ---------- */

const PLOT = 232, TOP = 16;
export function cashBars(flow, openMonth) {
  const top = fairTop(flow.flatMap(m => [m.in, m.out])), low = Math.max(Math.min(0, ...flow.map(m => m.net)), -top);
  const marks = ticks(low, top), floor = marks[0], ceiling = marks.at(-1);
  const y = v => TOP + ((ceiling - Math.max(floor, Math.min(ceiling, v))) / (ceiling - floor)) * (PLOT - TOP - 2);
  const slot = 100 / flow.length, mid = i => (i + 0.5) * slot, zero = y(0);
  const bar = (m, i, key, way) => {
    const cut = m[key] > ceiling, up = cut ? 0 : y(m[key]), x = way < 0 ? mid(i) - slot * 0.32 : mid(i) + slot * 0.02;
    return m[key] > 0 ? [s('rect', { class: `fd-${key}`, x: p(x), width: p(slot * 0.3), y: up, height: zero - up + 4, rx: 3 }),
      cut ? s('text', { class: 'fd-val', x: p(Math.max(6, Math.min(94, x + slot * 0.15))), y: 12, 'text-anchor': 'middle' }, compact(m[key])) : null] : null;
  };
  const chart = drawing(PLOT, `${t('Money in and out by month')}. ${flow.map(m => `${t(monthLabel(m.month, true))}: ${t('Money in')} ${money(m.in)}, ${t('Money out')} ${money(m.out)}`).join('; ')}`,
    marks.map(v => s('line', { class: Math.abs(v) < 1 ? 'fd-axis' : 'fd-grid', x1: 0, x2: '100%', y1: y(v), y2: y(v) })),
    flow.map((m, i) => s('g', { 'data-i': i, class: m.month === openMonth ? 'is-open' : null }, s('rect', { class: 'fd-hit', 'data-i': i, x: p(i * slot), width: p(slot), y: 0, height: PLOT }),
      s('svg', { x: 0, y: 0, width: '100%', height: zero }, bar(m, i, 'in', -1), bar(m, i, 'out', 1)))),
    flow.slice(1).map((m, i) => s('line', { class: 'fd-net', x1: p(mid(i)), y1: y(flow[i].net), x2: p(mid(i + 1)), y2: y(m.net) })),
    flow.map((m, i) => s('circle', { class: 'fd-net-dot', 'data-i': i, cx: p(mid(i)), cy: y(m.net), r: 4 })));
  const tips = i => { const m = flow[i]; return { title: monthLabel(m.month, true), rows: [['Money in', money(m.in), 'in'], ['Money out', money(m.out), 'out'], ['Left over', money(m.net), 'net'], ['In bank at the end', money(m.closing)]], note: m.month === openMonth ? 'This month is not finished yet.' : null }; };
  return h('div', { class: 'fd-cash' },
    h('div', { class: 'fd-ticks', 'aria-hidden': 'true' }, marks.map(v => h('span', { style: `top:${y(v)}px` }, Math.abs(v) < 1 ? '0' : compact(v)))),
    live('', 'Money in and out by month', flow.length, tips, [chart, h('div', { class: 'fd-months', 'aria-hidden': 'true' }, flow.map(m => h('span', {}, t(monthLabel(m.month, true)).split(' ')[0])))], 'side'));
}

/* ---------- from sales to profit ---------- */

/** Each step as the stretch it covers, starting where the step before it ended. */
export function floating(steps) {
  let at = 0;
  return steps.map(step => { const from = step.kind === 'total' ? 0 : at, to = step.kind === 'total' ? step.value : at + step.value; at = to; return { ...step, from, to, tone: step.kind === 'total' ? (step.value < 0 ? 'loss' : 'total') : step.value < 0 ? 'out' : 'in' }; });
}
export function waterfall(steps) {
  const rows = floating(steps), sales = steps[0]?.value || 0;
  const low = Math.min(0, ...rows.map(r => r.to)), high = Math.max(0, ...rows.map(r => r.to)), span = high - low || 1;
  const tips = i => ({ title: rows[i].label, rows: [['Amount', money(rows[i].value), rows[i].tone], ...(i && rows[i].kind !== 'total' ? [['Left after this step', money(rows[i].to)]] : []), ...(i && sales > 0 ? [['Share of sales', format(Math.abs(rows[i].value) / sales * 100, 'percent')]] : [])] });
  const value = r => (r.kind === 'total' ? (r.value < 0 ? '−' : '') + compact(Math.abs(r.value)) : r === rows[0] ? compact(r.value) : signed(r.value));
  const label = `${t('From sales to profit')}. ${describe(rows)}`;
  return [standing(rows, { low, span, tips, value, label }), lying(rows, { low, span, tips, value, label })];
}
function standing(rows, { low, span, tips, value, label }) {
  const H = 226, slot = 100 / rows.length, y = v => 22 + ((low + span - v) / span) * (H - 24);
  return live('fd-fall is-wide', 'From sales to profit', rows.length, tips, [drawing(H, label,
    s('line', { class: 'fd-axis', x1: 0, x2: '100%', y1: y(0), y2: y(0) }),
    rows.map((r, i) => { const top = y(Math.max(r.from, r.to)); return [
      i < rows.length - 1 ? s('line', { class: 'fd-join', x1: p((i + 0.2) * slot), x2: p((i + 1.8) * slot), y1: y(r.to), y2: y(r.to) }) : null,
      s('g', { 'data-i': i }, s('rect', { class: 'fd-hit', 'data-i': i, x: p(i * slot), width: p(slot), y: 0, height: H }),
        s('rect', { class: `fd-${r.tone}`, x: p((i + 0.2) * slot), width: p(slot * 0.6), y: top, height: r.value ? Math.max(3, Math.abs(y(r.from) - y(r.to))) : 0, rx: 3 }),
        s('text', { class: `fd-val ${r.kind === 'total' ? 'is-total' : ''}`, x: p((i + 0.5) * slot), y: top - 7, 'text-anchor': 'middle' }, value(r)))]; })),
    h('div', { class: 'fd-steps', 'aria-hidden': 'true' }, rows.map(r => h('span', { class: r.kind === 'total' ? 'is-total' : null }, r.label)))]);
}
/** The same steps lying down, for a phone, where seven columns would leave no room for their names. */
function lying(rows, { low, span, tips, value, label }) {
  const x = v => ((v - low) / span) * 100;
  return live('fd-fall is-narrow', 'From sales to profit', rows.length, tips, h('div', { role: 'img', 'aria-label': label }, rows.map((r, i) => h('div', { class: `fd-row ${r.kind === 'total' ? 'is-total' : ''}`, 'data-i': i },
    h('span', {}, r.label), h('b', {}, value(r)),
    s('svg', { width: '100%', height: 14, 'aria-hidden': 'true' }, s('line', { class: 'fd-grid', x1: 0, x2: '100%', y1: 7, y2: 7 }), s('rect', { class: `fd-${r.tone}`, x: p(Math.min(x(r.from), x(r.to), 99)), width: p(r.value ? Math.max(1, Math.abs(x(r.to) - x(r.from))) : 0), y: 1, height: 12, rx: 3 }))))));
}

/* ---------- where the money goes ---------- */

/** `name` and `share` let another page draw its own parts of a whole, such as sales by product. */
export function spendRing(list, { name = 'Where the money goes', share: shareName = 'Share of spending' } = {}) {
  const parts = topGroups(list, 6).map((d, i) => ({ ...d, label: d.label === 'Other' ? 'Others' : d.label, color: d.color || vizColor(i) }));
  const total = sum(parts.map(d => d.value)), share = d => d.value / total * 100;
  const tips = i => ({ title: parts[i].label, rows: [['Amount', money(parts[i].value)], [shareName, format(share(parts[i]), 'percent')]] });
  let done = 0;
  return live('fd-spend', name, parts.length, tips, [
    s('svg', { class: 'fd-ring', viewBox: '0 0 180 180', role: 'img', 'aria-label': describe(parts) },
      s('g', { transform: 'rotate(-90 90 90)' }, parts.map((d, i) => { const size = share(d), at = done; done += size; return s('circle', { 'data-i': i, cx: 90, cy: 90, r: 72, fill: 'none', pathLength: 100, style: `stroke:${d.color}`, 'stroke-dasharray': `${Math.max(0.3, size - (parts.length > 1 ? 0.6 : 0))} 100`, 'stroke-dashoffset': -at }); })),
      s('text', { class: 'fd-ring-total', x: 90, y: 92, 'text-anchor': 'middle' }, compact(total)), s('text', { class: 'fd-ring-note', x: 90, y: 111, 'text-anchor': 'middle' }, shownCurrency())),
    h('ul', { class: 'fd-parts' }, parts.map((d, i) => h('li', { 'data-i': i }, h('i', { style: `background:${d.color}` }), h('span', {}, d.label), h('b', {}, compact(d.value)), h('small', {}, format(Math.round(share(d)), 'percent')))))]);
}

/* ---------- budget ---------- */

const budgetWords = r => (r.left < 0 ? ['Over by', ' ', brief(-r.left)] : [format(Math.round(r.used_pct), 'percent'), ' ', 'used']);
/** The pale bar is the budget, the solid bar is what was spent, and the upright line marks where the budget ends. */
export function budgetBars(list) {
  const top = fairTop(list.flatMap(r => [r.budget, r.actual])), x = v => Math.min(100, v / top * 99.4);
  const tips = i => { const r = list[i]; return { title: r.label, rows: [['Spent', money(r.actual)], ['Budget', money(r.budget)], [r.left < 0 ? 'Over budget by' : 'Left', money(Math.abs(r.left))]] }; };
  return live('fd-budget', 'Budget this month', list.length, tips, h('div', { role: 'img', 'aria-label': list.map(r => `${t(r.label)}: ${money(r.actual)} / ${money(r.budget)}`).join('; ') }, list.map((r, i) => {
    const over = r.left < 0;
    return h('div', { class: `fd-line-row ${over ? 'is-over' : ''}`, 'data-i': i, 'data-key': `b${r.code}` }, h('span', {}, r.label),
      s('svg', { width: '100%', height: 20, 'aria-hidden': 'true' }, s('rect', { class: 'fd-band', x: 0, width: p(x(r.budget)), y: 1, height: 18, rx: 3 }),
        s('rect', { class: 'fd-spent', x: 0, width: p(x(Math.min(r.actual, r.budget))), y: 6, height: 8, rx: 2 }),
        over ? s('rect', { class: 'fd-excess', x: p(x(r.budget)), width: p(x(r.actual) - x(r.budget)), y: 6, height: 8, rx: 2 }) : null,
        s('rect', { class: 'fd-mark', x: p(x(r.budget)), y: 0, width: 2, height: 20 })),
      h('b', {}, over ? h('i', { 'aria-hidden': 'true' }, '▲ ') : null, budgetWords(r)));
  })));
}

/* ---------- who owes whom ---------- */

/** Both bars share one scale. A part too large for it is drawn cut, with a break in it, and its true figure is written on it. */
export function ageingBars(sides) {
  const usual = fairTop(sides.flatMap(side => side.ageing.map(a => a.value)));
  const isCut = a => a.value > usual;
  const cuts = side => side.ageing.filter(isCut).length;
  const CUT = 32, GAP = 0.6;
  const scale = Math.min(...sides.map(side => (100 - CUT * cuts(side) - 2) / (sum(side.ageing.filter(a => !isCut(a)).map(a => a.value)) || 1)));
  const all = sides.flatMap(side => { let at = 0; return side.ageing.map((a, k) => { const width = isCut(a) ? CUT : a.value * scale, x = at; if (a.value > 0) at += width; return { ...a, side, k, x, width, cut: isCut(a) }; }); }).filter(a => a.value > 0);
  const tips = i => { const a = all[i]; return { title: a.side.label, rows: [[a.label, money(a.value)], ['Share', a.value / a.side.total < 0.001 ? 'Under 0.1%' : format(a.value / a.side.total * 100, 'percent')]], note: a.cut ? 'Drawn shorter than its true length.' : null }; };
  const body = sides.map(side => h('div', { class: 'fd-owed-row' }, h('div', { class: 'fd-owed-head' }, h('a', { href: side.href }, side.label), h('b', { title: money(side.total) }, brief(side.total))),
    side.total > 0 ? drawing(26, `${t(side.label)}. ${describe(side.ageing)}`, all.map((a, i) => (a.side !== side ? null : s('g', { 'data-i': i },
      s('rect', { class: `fd-age-${a.k}`, x: p(a.x), width: p(Math.max(0.5, a.width - GAP)), y: 0, height: 26, rx: 4 }),
      a.cut ? s('svg', { x: p(a.x + a.width * 0.8), y: 0, width: 16, height: 26 }, s('path', { class: 'fd-break', d: 'M9 -2 L3 9 L9 16 L3 28 M14 -2 L8 9 L14 16 L8 28' })) : null,
      a.cut ? s('text', { class: 'fd-on', x: p(a.x + a.width * 0.4), y: 17, 'text-anchor': 'middle' }, compact(a.value)) : null)))) : h('p', { class: 'mute' }, 'Nothing is owed.')));
  return { node: live('fd-owed', 'Owed to us and owed by us', all.length, tips, body), cut: all.filter(a => a.cut) };
}
