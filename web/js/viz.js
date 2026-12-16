// Reusable visual components. Labels are HTML so they stay crisp and aligned at any width.
import { h, s, short, format, nice, tone, empty } from './ui.js';

const LINE_COLORS = ['#e6261f', '#0a5cff', '#ffb400', '#00a05a', '#8b5cf6', '#14b8a6'];
export const lineColor = i => LINE_COLORS[i % LINE_COLORS.length];
const DONUT_COLORS = ['var(--blue)', 'var(--green)', 'var(--amber)', 'var(--red)', '#8b5cf6', '#14b8a6', 'var(--mute)'];
const show = (v, money) => (money ? short(v) : format(Math.round(v * 100) / 100, 'number'));
const summary = (data, money) => data.map(d => `${d.label}: ${show(d.value, money)}`).join(', ');

export const toneColor = v => ({ good: 'var(--green)', bad: 'var(--red)', warn: 'var(--amber)', info: 'var(--blue)' })[tone(v)] || 'var(--mute)';

/** Vertical columns with a value above and a label below each one. */
export function columns(data, money) {
  const max = Math.max(1, ...data.map(d => d.value));
  return h('div', { class: 'cols', role: 'img', 'aria-label': summary(data, money) },
    data.map(d => h('div', { class: 'col', title: `${d.label}: ${show(d.value, money)}` },
      h('em', {}, d.value ? (money ? short(d.value).replace('₹', '').replace('.00', '') : show(d.value)) : ''),
      h('div', { class: 'track' }, h('i', { style: `height:${(d.value / max) * 100}%` })),
      h('span', {}, d.label))));
}

/** Filled trend line. */
export function area(data, money, color = 'var(--blue)') {
  if (!data.length) return empty('No data yet.');
  const max = Math.max(1, ...data.map(d => d.value));
  const n = Math.max(1, data.length - 1);
  const points = data.map((d, i) => `${(i / n) * 100},${38 - (d.value / max) * 34}`);
  return h('div', { class: 'area' },
    h('div', { class: 'area-top' }, h('b', {}, show(data.reduce((a, d) => a + d.value, 0), money)), h('span', { class: 'mute' }, `peak ${show(Math.max(0, ...data.map(d => d.value)), money)}`)),
    s('svg', { viewBox: '0 0 100 40', preserveAspectRatio: 'none', role: 'img', 'aria-label': summary(data, money) },
      s('polygon', { points: `0,40 ${points.join(' ')} 100,40`, fill: color, opacity: '.16' }),
      s('polyline', { points: points.join(' '), fill: 'none', stroke: color, 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' })),
    h('div', { class: 'area-x' }, [data[0], data[Math.floor(n / 2)], data[n]].map(d => h('span', {}, d?.label ?? ''))));
}

/** Ranked horizontal bars, all starting at the same left edge. */
export function bars(data, money) {
  if (!data.length) return empty('No data yet.');
  const max = Math.max(1, ...data.map(d => d.value));
  return h('div', { class: 'hbars' }, data.map((d, i) => h('div', { class: 'hbar' },
    h('span', { title: d.label }, d.label),
    h('div', { class: 'track' }, h('i', { style: `width:${Math.max(1, (d.value / max) * 100)}%;background:${d.color || lineColor(i)}` })),
    h('b', {}, show(d.value, money)))));
}

export function donut(data, money) {
  const total = data.reduce((a, d) => a + d.value, 0);
  if (!total) return empty('No data yet.');
  const value = v => (money ? short(v) : format(v, 'number'));
  const color = i => DONUT_COLORS[i % DONUT_COLORS.length];
  let offset = 25;
  return h('div', { class: 'donut' },
    s('svg', { viewBox: '0 0 42 42', role: 'img', 'aria-label': data.map(d => `${d.label}: ${value(d.value)}`).join(', ') },
      data.map((d, i) => {
        const share = (d.value / total) * 100;
        const arc = s('circle', { cx: 21, cy: 21, r: 15.915, fill: 'none', stroke: color(i), 'stroke-width': 6, 'stroke-dasharray': `${share} ${100 - share}`, 'stroke-dashoffset': offset }, s('title', {}, `${nice(d.label)}: ${value(d.value)}`));
        offset -= share;
        return arc;
      }),
      s('text', { x: 21, y: 23.5, 'text-anchor': 'middle', style: `font-size:${money ? 5.5 : 8}px;font-weight:700;fill:var(--ink)` }, money ? short(total).replace('.00', '') : total)),
    h('div', { class: 'legend' }, data.map((d, i) => h('span', {}, h('i', { style: `background:${color(i)}` }), `${nice(d.label)} · ${value(d.value)}`))));
}

/** Horizontal meters. With a target, a marker shows it and colour shows which side the value is on. */
export function meters(data, money) {
  if (!data.length) return empty('No data yet.');
  const max = Math.max(1, ...data.map(d => Math.max(d.value, (d.target || 0) * 2)));
  return h('div', {}, data.map(d => {
    const color = d.target == null ? 'var(--blue)' : d.value <= d.target ? 'var(--red)' : d.value <= d.target * 1.3 ? 'var(--amber)' : 'var(--green)';
    return h('div', { class: 'meter' }, h('span', {}, d.label),
      s('svg', { viewBox: '0 0 100 8', preserveAspectRatio: 'none', role: 'img', 'aria-label': `${d.label} ${d.value}${d.target ? ', reorder at ' + d.target : ''}` },
        s('rect', { width: 100, height: 8, fill: 'var(--rule)' }),
        s('rect', { width: (d.value / max) * 100, height: 8, fill: color }),
        d.target ? s('rect', { x: (d.target / max) * 100, width: 0.8, height: 8, fill: 'var(--ink)' }) : null),
      h('b', {}, money ? short(d.value) : `${format(d.value, 'number')} ${d.uom || ''}`));
  }));
}

export function ring(percent, label, color = 'var(--blue)') {
  const p = Math.max(0, Math.min(100, percent));
  return h('div', { class: 'ring' },
    s('svg', { viewBox: '0 0 42 42', role: 'img', 'aria-label': `${label} ${Math.round(p)}%` },
      s('circle', { cx: 21, cy: 21, r: 15.915, fill: 'none', stroke: 'var(--rule)', 'stroke-width': 5 }),
      s('circle', { cx: 21, cy: 21, r: 15.915, fill: 'none', stroke: color, 'stroke-width': 5, 'stroke-dasharray': `${p} ${100 - p}`, 'stroke-dashoffset': 25, 'stroke-linecap': p ? 'round' : null }),
      s('text', { x: 21, y: 23.6, 'text-anchor': 'middle' }, `${Math.round(p)}%`)),
    h('span', {}, label));
}

/* Two wave periods across the box, so sliding it by half its width loops without a seam. */
const wave = cls => s('svg', { class: cls, viewBox: '0 0 120 12', preserveAspectRatio: 'none', 'aria-hidden': 'true' },
  s('path', { d: 'M0 6Q15 0 30 6T60 6T90 6T120 6V12H0Z' }));

/** A vessel filled to `fill` percent. */
export function tank(name, value, uom, fill, color, note) {
  const level = Math.max(2, Math.min(100, fill));
  return h('div', { class: 'tank', 'data-key': `tank-${name}` },
    h('div', { class: 'vessel', role: 'img', 'aria-label': `${name}: ${Math.round(level)}% full` },
      h('div', { class: 'liquid', style: `height:${level}%; --liquid:${color}` }, wave('wave'), wave('wave back'))),
    h('b', { title: name }, name),
    h('span', {}, `${format(Math.round(value), 'number')} ${uom}`),
    note ? h('small', {}, note) : null);
}

/** Readings over time against upper and lower specification limits. */
export function controlChart(points, lo, hi, unit) {
  if (!points.length) return empty('No readings yet.');
  const span = hi - lo || 1;
  const min = Math.min(lo - span * 0.4, ...points.map(p => p.value));
  const max = Math.max(hi + span * 0.4, ...points.map(p => p.value));
  const n = Math.max(1, points.length - 1);
  const x = i => (points.length === 1 ? 50 : 1.5 + (i / n) * 97);
  const y = v => ((max - v) / (max - min)) * 100;
  const limit = (v, label, kind) => h('div', { class: 'limit ' + kind, style: `top:${y(v)}%` }, h('span', {}, `${label} ${format(Math.round(v * 100) / 100, 'number')}`));
  return h('div', { class: 'spc' },
    h('div', { class: 'spc-plot' },
      h('div', { class: 'band', style: `top:${y(hi)}%;height:${y(lo) - y(hi)}%` }),
      limit(hi, 'Upper', 'edge'), limit((lo + hi) / 2, 'Target', ''), limit(lo, 'Lower', 'edge'),
      s('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none' },
        s('polyline', { points: points.map((p, i) => `${x(i)},${y(p.value)}`).join(' '), fill: 'none', stroke: 'var(--blue)', 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' })),
      points.map((p, i) => h('i', {
        class: 'pt' + (p.value < lo || p.value > hi ? ' out' : ''), style: `left:${x(i)}%;top:${y(p.value)}%`,
        title: `${p.label}: ${p.value} ${unit}`
      }))),
    h('div', { class: 'area-x' }, h('span', {}, points[0].label), h('span', {}, points.at(-1).label)));
}
