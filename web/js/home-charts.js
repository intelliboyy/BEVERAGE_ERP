// Cards and charts for the role homes. Every figure comes from GET /api/home/charts; nothing is typed in here.
import { h, s, api, format, short } from './ui.js';
import { controlChart } from './viz.js';
import { barsColumns, barsRows, donutOf, figure, tableView, message, clip, fold } from './charts.js';

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const list = v => (Array.isArray(v) ? v : []);
const noCdf = text => String(text).replace(/^[A-Z]{3} /, '');

/** 2026-12-19 reads 19 Dec, 2026-12 reads Dec. Anything else stays as it is. */
export function dateLabel(label) {
  const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(label));
  if (day && +day[2] >= 1 && +day[2] <= 12) return `${+day[3]} ${MON[+day[2] - 1]}`;
  const month = /^(\d{4})-(\d{2})$/.exec(String(label));
  return month && +month[2] >= 1 && +month[2] <= 12 ? MON[+month[2] - 1] : String(label ?? '');
}
const fullLabel = label => (/^\d{4}-\d{2}-\d{2}/.test(String(label)) ? format(label, 'date') : /^(\d{4})-(\d{2})$/.test(String(label)) ? `${dateLabel(label)} ${String(label).slice(0, 4)}` : String(label ?? ''));

/** One way to say a number for each format the server uses. */
const writer = (type, currency) => {
  const full = v => (num(v) == null ? 'Not available' : type === 'money' ? format(v, 'money', currency) : format(v, type === 'percent' ? 'percent' : 'number'));
  const brief = v => (type === 'money' ? noCdf(short(v, currency)) : full(v));
  return { full, brief };
};

/* ---------- loading ---------- */

/** A failed request gives null, so the home never breaks because of this section. */
export async function loadHomeCharts() {
  try {
    const data = await api('/home/charts');
    return data && typeof data === 'object' ? data : null;
  } catch { return null; }
}

/* ---------- cards ---------- */

function cardOf(c, currency) {
  const { full } = writer(c.format, currency);
  const value = num(c.value);
  const series = list(c.series).filter(p => num(p?.value) != null);
  const tone = ['good', 'warn', 'bad', 'info'].includes(c.tone) ? c.tone : 'info';
  const body = [
    h('span', { class: 'hc-label' }, h('i', { class: 'hc-dot', 'aria-hidden': 'true' }), String(c.label ?? '')),
    h('b', { class: value == null ? 'hc-value none' : 'hc-value' }, full(value).replace(/^([A-Z]{3}) /, '$1\u00a0')),
    c.hint ? h('small', { class: 'hc-hint' }, c.hint) : null,
    series.length > 1 ? trend(series) : null
  ];
  return h(c.href ? 'a' : 'div', { class: `hc-card tone-${tone}`, 'data-key': `hc-card-${c.key}`, href: c.href || null }, body);
}

/** A small line of the real history. The first and last points are named for people who cannot see it. */
function trend(series) {
  const max = Math.max(...series.map(p => p.value)), min = Math.min(0, ...series.map(p => p.value)), span = max - min || 1;
  const x = i => (i / (series.length - 1)) * 100, y = v => 26 - ((v - min) / span) * 22;
  const line = series.map((p, i) => `${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  return h('div', { class: 'hc-trend', role: 'img', 'aria-label': `From ${dateLabel(series[0].label)} to ${dateLabel(series.at(-1).label)}` },
    s('svg', { viewBox: '0 0 100 30', preserveAspectRatio: 'none', 'aria-hidden': 'true', focusable: 'false' },
      s('polygon', { points: `0,30 ${line} 100,30`, class: 'hc-area' }),
      s('polyline', { points: line, class: 'hc-line', fill: 'none', 'vector-effect': 'non-scaling-stroke' })));
}

/* ---------- the purchasing budget ---------- */

const monthName = key => { const m = /^(\d{4})-(\d{2})$/.exec(String(key)); return m && +m[2] >= 1 && +m[2] <= 12 ? `${FULL[+m[2] - 1]} ${m[1]}` : ''; };
const TONE_VAR = { good: 'var(--viz-3)', warn: 'var(--viz-4)', bad: 'var(--red)' };

/** The ring covers the whole budget: used, then what waits for approval, then what is free. Waiting sits inside "left". */
export function budgetParts(b) {
  const budget = Math.max(0, num(b.budget) ?? 0), used = Math.max(0, num(b.used) ?? 0), left = num(b.left) ?? budget - used;
  const waiting = Math.max(0, num(b.waiting) ?? 0);
  const total = budget > 0 ? budget : Math.max(used, 1);
  const usedLen = Math.min(100, (used / total) * 100);
  const waitLen = Math.min(Math.max(left, 0), waiting) / total * 100;
  const freeLen = Math.max(0, left) / total * 100 - waitLen;
  return { budget, used, left, waiting, over: left < 0 ? -left : 0, usedLen, waitLen, freeLen: Math.max(0, freeLen) };
}

function budgetCard(b, tone, currency, link) {
  const p = budgetParts(b);
  const money = v => format(v, 'money', currency);
  const colour = TONE_VAR[tone] || (p.over ? TONE_VAR.bad : p.budget > 0 && p.left < p.budget * 0.2 ? TONE_VAR.warn : TONE_VAR.good);
  const centre = format(p.left, 'money', currency).replace(/^[A-Z]{3} /, '').replace(/^-?/, p.left < 0 ? '-' : '');
  const size = Math.min(12, 78 / (Math.max(centre.length, 6) * 0.6)).toFixed(1);
  const seg = (key, start, len, extra) => s('circle', { cx: 60, cy: 60, r: 47, fill: 'none', 'stroke-width': 13, pathLength: 100, transform: 'rotate(-90 60 60)', 'data-key': `hc-b-${key}`,
    class: 'hc-seg ' + key, style: `stroke-dasharray:${len.toFixed(3)} ${(100 - len).toFixed(3)};stroke-dashoffset:${(-start).toFixed(3)};${extra}` });
  const svg = s('svg', { viewBox: '0 0 120 120', class: 'hc-ring', role: 'img', focusable: 'false',
    'aria-label': `Purchasing budget ${money(p.budget)}: used ${money(p.used)}, left ${money(p.left)}, waiting for approval ${money(p.waiting)}.` },
    s('circle', { cx: 60, cy: 60, r: 47, fill: 'none', 'stroke-width': 13, class: 'hc-track' }),
    seg('used', 0, p.usedLen, `stroke:${p.over ? 'var(--red)' : 'var(--viz-1)'}`),
    seg('wait', p.usedLen, p.waitLen, `stroke:${colour};opacity:.4`),
    seg('free', p.usedLen + p.waitLen, p.freeLen, `stroke:${colour}`),
    s('text', { x: 60, y: 59, 'text-anchor': 'middle', class: 'hc-centre', style: `font-size:${size}px` }, centre),
    s('text', { x: 60, y: 74, 'text-anchor': 'middle', class: 'hc-centre-sub' }, p.over ? 'Over budget' : 'Left'));
  const line = (cls, swatch, name, value, note) => h('li', { class: cls }, h('i', { class: swatch, 'aria-hidden': 'true', style: swatch === 'free' ? `background:${colour}` : swatch === 'wait' ? `background:${colour};opacity:.4` : null }),
    h('span', {}, name, note ? h('small', {}, note) : null), h('b', {}, value));
  const plants = list(b.plants).filter(x => x && x.plant);
  const rows = [['All plants', b]].concat(plants.length > 1 ? plants.map(x => [x.plant, x]) : []);
  const table = tableView(['Plant', 'Budget', 'Used', 'Left', 'Waiting'], rows.map(([name, x]) => [name, ...(num(x.budget) == null ? ['No budget set', '', '', ''] : [money(x.budget), money(x.used), money(x.left), money(x.waiting)])]));
  return h('figure', { class: 'gl-card hc-budget', 'data-key': 'hc-budget', 'aria-labelledby': 'hc-budget-title' },
    h('figcaption', {}, h('h3', { id: 'hc-budget-title' }, 'Purchasing budget'), h('p', { class: 'mute' }, monthName(b.month))),
    h('div', { class: 'hc-bud' }, svg, h('ul', { class: 'hc-bud-list' },
      line('', 'used', 'Used', money(p.used)),
      line('', 'free', 'Left', money(p.left), p.over ? `Over budget by ${money(p.over)}` : null),
      p.waiting > 0 ? line('sub', 'wait', 'Waiting for approval', money(p.waiting), 'Part of what is left. Not taken off yet.') : null,
      line('total', 'none', 'Budget', money(p.budget)))),
    p.over ? h('p', { class: 'hc-over', role: 'status' }, `Over budget by ${money(p.over)}.`) : null,
    plants.length > 1 ? h('ul', { class: 'hc-plants' }, plants.map(x => {
      const set = num(x.budget) != null;
      // The bar sits beside "X left", so it shows what is left (all of it when nothing is used), and fills red when over budget.
      const share = set && x.budget > 0 ? (x.left < 0 ? 100 : Math.min(100, Math.max(0, (x.left / x.budget) * 100))) : 0;
      return h('li', { 'data-key': `hc-plant-${x.site_id ?? x.plant}` }, h('span', {}, x.plant),
        set ? h('span', { class: 'hc-pbar', 'aria-hidden': 'true' }, h('i', { class: x.left < 0 ? 'bad' : '', style: `width:${share.toFixed(1)}%` })) : h('span', {}),
        h('b', {}, set ? `${money(x.left)} left` : 'No budget set'));
    })) : null,
    h('p', { class: 'hc-note mute' }, 'Approved requests and orders are taken off as soon as Finance approves them.'),
    table, link ? h('a', { class: 'gl-link', href: link }, 'See details') : null);
}

/* ---------- pairs and gauge: the two new drawings ---------- */

const PAIR_TIPS = ['var(--viz-1)', 'var(--viz-2)'];
function pairsBody(rows, names, fmt) {
  const W = 340, base = 118, top = 22, n = rows.length, gw = W / n, bw = Math.min(22, gw * 0.36);
  const max = Math.max(1, ...rows.flatMap(r => [r.a, r.b]));
  const every = n > 8 ? Math.ceil(n / 6) : 1;
  const bar = (v, x, k, r) => {
    const height = Math.max(v > 0 ? 3 : 0, (v / max) * (base - top));
    return s('rect', { x, y: base - height, width: bw, height, rx: 3, class: 'hc-pb', style: `fill:${PAIR_TIPS[k]}` }, s('title', {}, `${r.label}, ${names[k]}: ${fmt.full(v)}`));
  };
  const svg = s('svg', { viewBox: `0 0 ${W} 138`, class: 'gl-svg', 'aria-hidden': 'true', focusable: 'false' },
    s('line', { x1: 0, x2: W, y1: top, y2: top, class: 'hc-gline' }),
    s('text', { x: 0, y: top - 6, class: 'gl-tick' }, fmt.brief(max)),
    s('line', { x1: 0, x2: W, y1: base, y2: base, class: 'gl-axis' }),
    rows.map((r, i) => {
      const x = i * gw + (gw - (bw * 2 + 3)) / 2;
      return [bar(r.a, x, 0, r), bar(r.b, x + bw + 3, 1, r), (n - 1 - i) % every ? null : s('text', { x: i * gw + gw / 2, y: base + 16, 'text-anchor': 'middle', class: 'gl-tick' }, clip(dateLabel(r.label), n > 4 ? 9 : 16))];
    }));
  return h('div', {}, svg, h('ul', { class: 'hc-legend' }, names.map((name, k) => h('li', {}, h('i', { style: `background:${PAIR_TIPS[k]}`, 'aria-hidden': 'true' }), name))));
}

const GAUGE_TONE = { good: 'good', warn: 'warn', bad: 'bad' };
function gaugeBody(key, rows, fmt, shown = 6) {
  const unitOf = r => (r.unit === '%' ? '%' : r.unit ? ' ' + r.unit : '');
  const label = key === 'stock' ? 'Reorder at' : 'Target';
  return h('div', { class: 'hc-gauges' }, rows.slice(0, shown).map(r => {
    const scale = Math.max(r.value, r.unit === '%' ? r.target : r.target * 1.5, 1);
    const tone = GAUGE_TONE[r.tone] || 'info';
    return h('div', { class: `hc-gauge tone-${tone}`, 'data-key': `hc-g-${key}-${r.label}` },
      h('div', { class: 'hc-g-top' }, h('span', {}, clip(r.label, 28)), h('b', {}, format(r.value, 'number') + unitOf(r))),
      h('div', { class: 'hc-g-track', 'aria-hidden': 'true' }, h('i', { class: 'hc-g-fill', style: `width:${Math.min(100, (r.value / scale) * 100).toFixed(1)}%` }),
        r.target > 0 && r.unit !== '%' ? h('i', { class: 'hc-g-mark', style: `left:${Math.min(100, (r.target / scale) * 100).toFixed(1)}%` }) : null),
      r.unit === '%' ? null : h('small', {}, `${label} ${format(r.target, 'number')}${unitOf(r)}`));
  }), rows.length > shown ? h('p', { class: 'mute hc-more' }, `${rows.length - shown} more in the table below.`) : null);
}

/* ---------- one chart ---------- */

const cleanRows = rows => list(rows).filter(r => r && r.label != null).map(r => ({ ...r, label: String(r.label), value: num(r.value) ?? 0 }));
const foldBars = rows => {
  if (rows.length <= 7) return rows;
  const sorted = [...rows].sort((a, b) => b.value - a.value);
  return [...sorted.slice(0, 6), { label: 'Others', value: sorted.slice(6).reduce((t, r) => t + r.value, 0), other: true }];
};

function chartOf(c, data, currency) {
  const key = String(c.key), title = String(c.title || ''), type = String(c.type), href = c.href || null;
  const fmt = writer(['money', 'percent'].includes(c.format) ? c.format : 'number', data.budget?.currency || currency);
  const sub = c.sub || '';
  const none = text => message(`hc-${key}`, title, text, href ? ['See details', href] : null);
  const link = href ? ['See details', href] : null;
  const fig = (body, table, alt) => figure(`hc-${key}`, title, sub, link, body, tableView(...table), alt);
  const sentence = rows => `${title}: ${rows.map(r => `${r.label} ${fmt.full(r.value)}`).join(', ')}.`;

  if (key === 'budget' && data.budget && num(data.budget.budget) != null) return budgetCard(data.budget, list(c.rows).find(r => r?.tone)?.tone, data.budget.currency || currency, href);
  if (type === 'donut') {
    const rows = fold(cleanRows(c.rows), 5);
    if (!rows.length) return none('Nothing recorded yet.');
    const total = rows.reduce((t, r) => t + r.value, 0);
    const big = list(c.centre)[0], n = Number(big);
    const centre = [big == null ? fmt.brief(total) : Number.isFinite(n) && String(big).trim() !== '' ? fmt.brief(n) : String(big), String(list(c.centre)[1] ?? 'Total')];
    return fig(donutOf(rows, centre, fmt.full), [['Name', c.format === 'money' ? 'Amount' : 'Count'], rows.map(r => [r.label, fmt.full(r.value)])], sentence(rows));
  }
  if (type === 'bars') {
    const rows = foldBars(cleanRows(c.rows));
    if (!rows.length || rows.every(r => r.value === 0)) return none('Nothing recorded yet.');
    return fig(barsRows(rows, fmt.full), [['Name', c.format === 'money' ? 'Amount' : 'Total'], rows.map(r => [r.label, fmt.full(r.value)])], sentence(rows));
  }
  if (type === 'columns') {
    const raw = cleanRows(c.rows);
    if (!raw.length || raw.every(r => r.value === 0)) return none('Nothing recorded yet.');
    const rows = raw.map(r => ({ ...r, label: dateLabel(r.label) }));
    const every = rows.length > 6 && rows.some(r => r.label.length > 3) ? Math.ceil(rows.length / 5) : 1;
    return fig(barsColumns(rows, null, { tip: fmt.full, tick: fmt.brief, every }), [['Period', c.format === 'money' ? 'Amount' : 'Total'], raw.map(r => [fullLabel(r.label), fmt.full(r.value)])], sentence(raw.map(r => ({ ...r, label: fullLabel(r.label) }))));
  }
  if (type === 'pairs') {
    const names = list(c.names).length > 1 ? c.names.map(String) : ['First', 'Second'];
    const rows = list(c.rows).filter(r => r && r.label != null).map(r => ({ label: String(r.label), a: num(r.a) ?? 0, b: num(r.b) ?? 0 }));
    if (!rows.length || rows.every(r => !r.a && !r.b)) return none('Nothing recorded yet.');
    return fig(pairsBody(rows, names, fmt), [['Name', ...names], rows.map(r => [fullLabel(r.label), fmt.full(r.a), fmt.full(r.b)])],
      `${title}: ${rows.map(r => `${fullLabel(r.label)}, ${names[0]} ${fmt.full(r.a)}, ${names[1]} ${fmt.full(r.b)}`).join('; ')}.`);
  }
  if (type === 'gauge') {
    const rows = list(c.rows).filter(r => r && r.label != null && num(r.value) != null).map(r => ({ ...r, label: String(r.label), target: num(r.target) ?? 0 }));
    if (!rows.length) return none('Nothing recorded yet.');
    return fig(gaugeBody(key, rows, fmt), [['Name', 'Now', key === 'stock' ? 'Reorder at' : 'Target'], rows.map(r => [r.label, format(r.value, 'number') + (r.unit ? ' ' + r.unit : ''), r.target ? format(r.target, 'number') + (r.unit ? ' ' + r.unit : '') : '–'])],
      `${title}: ${rows.slice(0, 8).map(r => `${r.label} ${format(r.value, 'number')}${r.unit ? ' ' + r.unit : ''}`).join(', ')}.`);
  }
  if (type === 'control') {
    const points = list(c.rows).filter(r => r && r.label != null && num(r.value) != null).map(r => ({ label: dateLabel(r.label), value: r.value }));
    const lo = num(c.lo), hi = num(c.hi);
    if (!points.length || lo == null || hi == null) return none('No readings yet.');
    const unit = c.unit ? String(c.unit) : '';
    return figure(`hc-${key}`, title, [c.sub, unit && `in ${unit}`].filter(Boolean).join(' · '), link, controlChart(points, lo, hi, unit),
      tableView(['Date', unit || 'Reading'], points.map(r => [r.label, format(r.value, 'number')])),
      `${title}: ${points.length} readings between ${format(lo, 'number')} and ${format(hi, 'number')} ${unit}. Latest ${format(points.at(-1).value, 'number')}.`);
  }
  return none('This chart cannot be shown.');
}

/* ---------- the section ---------- */

/** Cards on top, then charts. The budget leads whenever it is there, whatever order the server sent. */
export function homeChartsSection(data, currency = 'CDF') {
  if (!data || typeof data !== 'object') return null;
  const lead = key => (key === 'budget_left' || key === 'budget' ? 0 : 1);
  const cards = list(data.cards).filter(c => c && c.key).sort((a, b) => lead(a.key) - lead(b.key));
  const charts = list(data.charts).filter(c => c && c.key).sort((a, b) => lead(a.key) - lead(b.key));
  if (!cards.length && !charts.length) return null;
  const safe = (build, c) => { try { return build(); } catch { return message(`hc-${c.key}`, String(c.title || c.label || ''), 'This could not be shown right now.'); } };
  return h('section', { class: 'glance hc', 'data-key': 'hc', 'aria-label': 'At a glance' },
    cards.length ? h('div', { class: 'hc-cards', 'data-key': 'hc-cards' }, cards.map(c => safe(() => cardOf(c, data.budget?.currency || currency), c))) : null,
    charts.length ? h('div', { class: 'gl-grid hc-grid', 'data-key': 'hc-charts' }, charts.map(c => safe(() => chartOf(c, data, currency), c))) : null);
}
