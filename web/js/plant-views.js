// Schedule board, quality control charts and equipment health. All read from /api/plant.
import { h, api, nice, format, head, card, empty, pills } from './ui.js';
import { ring, controlChart, bars, lineColor } from './viz.js';

/* ---------- schedule board ---------- */

const LEGEND = [['completed', 'Completed'], ['in_progress', 'In progress'], ['released', 'Released'], ['planned', 'Planned']];
const dayName = day => new Date(day + 'T00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric' });

const block = w => h('a', { class: `gb ${w.status}`, 'data-key': `wo-${w.id}`, href: `#/r/work_orders/${w.id}`, title: `${w.number} ${w.product}, ${nice(w.status)}` },
  h('b', {}, w.product), h('span', {}, `${format(w.qty, 'number')} · ${nice(w.status)}`));

export async function schedule() {
  const d = await api('/plant');
  const today = day => (day === d.today ? ' now' : '');
  return [
    head('Schedule board', 'Work orders by line and day. Select a block to open it.', h('a', { class: 'btn', href: '#/r/work_orders' }, 'All work orders')),
    card(null, d.lines.length ? h('div', { class: 'gantt-w' }, h('div', { class: 'gantt', style: `--days:${d.days.length}` },
      h('div', { class: 'gh' }, 'Line'), d.days.map(day => h('div', { class: 'gh' + today(day) }, dayName(day))),
      d.lines.map((l, i) => [
        h('div', { class: 'gl' }, h('i', { style: `background:${lineColor(i)}` }), l.name),
        d.days.map(day => h('div', { class: 'gc' + today(day) }, d.orders.filter(w => w.line_id === l.id && w.date === day).map(block)))
      ]))) : empty('No production lines in your site.'),
      h('div', { class: 'legend row' }, LEGEND.map(([k, n]) => h('span', {}, h('i', { class: `gb ${k}` }), n))))
  ];
}

/* ---------- quality control charts ---------- */

const MEASURES = [['brix', 'brix', 'Brix', '°Bx'], ['co2', 'co2', 'CO₂', 'vol'], ['ph', 'ph', 'pH', ''], ['fill_ml', 'fill', 'Fill volume', 'ml']];

export async function qualityCharts(ctx) {
  const d = await api('/plant');
  const products = [...new Set(d.readings.map(r => r.product))];
  const product = products.includes(ctx.state.product) ? ctx.state.product : products[0];
  const rows = d.readings.filter(r => r.product === product);
  const pick = p => { ctx.state.product = p; ctx.refresh(); };

  const charts = MEASURES.map(([field, limit, name, unit]) => {
    const lo = rows[0]?.[limit + '_min'], hi = rows[0]?.[limit + '_max'];
    if (lo == null || hi == null) return null;
    const points = rows.filter(r => r[field] != null).map(r => ({ label: r.date, value: r[field] }));
    const el = card(`${name} ${unit}`, controlChart(points, lo, hi, unit));
    // One card per product and measure, so switching product draws a fresh chart.
    el.setAttribute('data-key', `${product}-${field}`);
    return el;
  });

  return [
    head('Control charts', 'Lab readings against specification limits. Red points are outside the limits.', h('a', { class: 'btn', href: '#/r/inspections' }, 'Inspections')),
    products.length ? h('div', {}, pills(products.map(p => [p, p]), product, pick), h('div', { class: 'grid' }, charts)) : empty('No inspections recorded yet.')
  ];
}

/* ---------- equipment health ---------- */

export async function equipment() {
  const d = await api('/plant');
  const days = date => Math.round((Date.parse(date) - Date.parse(d.today)) / 864e5);
  const service = a => {
    if (a.down) return 'Breakdown open';
    if (!a.next_pm_date) return 'No service date';
    const n = days(a.next_pm_date);
    return n < 0 ? 'Service overdue' : `Service in ${n} day${n === 1 ? '' : 's'}`;
  };
  const health = a => ring(a.health, a.name, a.down || a.health < 80 ? 'var(--red)' : a.health < 88 ? 'var(--amber)' : 'var(--green)');
  const groups = [...d.lines.map((l, i) => [l.id, l.name, lineColor(i)]), [null, 'Utilities', 'var(--mute)']];
  const soon = d.assets.filter(a => a.next_pm_date).sort((a, b) => a.next_pm_date.localeCompare(b.next_pm_date)).slice(0, 8);

  return [
    head('Equipment health', 'Condition and next service for every machine.', h('a', { class: 'btn', href: '#/r/tickets' }, 'Maintenance tickets')),
    d.assets.length ? h('div', { class: 'stack-v' },
      groups.map(([id, name, color]) => {
        const list = d.assets.filter(a => (a.line_id ?? null) === id);
        return list.length ? h('section', { class: 'card', 'data-key': `group-${id}` }, h('h2', {}, h('span', {}, h('i', { class: 'swatch', style: `background:${color}` }), name)),
          h('div', { class: 'assets' }, list.map(a => h('a', { class: 'asset' + (a.down ? ' down' : ''), 'data-key': `asset-${a.id}`, href: `#/r/assets/${a.id}` }, health(a), h('small', {}, service(a)))))) : null;
      }),
      soon.length ? card('Next services due', bars(soon.map(a => ({ label: a.name, value: Math.max(0, days(a.next_pm_date)), color: days(a.next_pm_date) <= 3 ? 'var(--amber)' : 'var(--blue)' }))), h('p', { class: 'mute' }, 'Days until service')) : null)
      : empty('No machines in your site.')
  ];
}
