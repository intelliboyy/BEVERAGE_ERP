// Schedule board, quality control charts and equipment health. All read from /api/plant.
import { h, api, nice, format, head, card, empty, pills } from './ui.js';
import { ring, controlChart, bars, lineColor, chartCell, vzDonut, vzColumns, vzStack, vzBars } from './viz.js';

const strip = (...cells) => h('div', { class: 'pz-cells pz-top', style: `--n:${cells.length}` }, cells);
const STATUS_COLOR = { completed: 'var(--green-f)', in_progress: 'var(--amber-f)', released: 'var(--blue-f)', planned: 'var(--viz-other)' };

/* ---------- schedule board ---------- */

const LEGEND = [['completed', 'Completed'], ['in_progress', 'In progress'], ['released', 'Released'], ['planned', 'Planned']];
const dayName = day => new Date(day + 'T00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' });

const block = w => h('a', { class: `gb ${w.status}`, 'data-key': `wo-${w.id}`, href: `#/r/work_orders/${w.id}`, title: `${w.number} ${w.product}, ${nice(w.status)}` },
  h('b', {}, w.product), h('span', {}, `${format(w.qty, 'number')} · ${nice(w.status)}`));

export async function schedule() {
  const d = await api('/plant');
  const today = day => (day === d.today ? ' now' : '');
  const byStatus = LEGEND.map(([k, n]) => ({ label: n, value: d.orders.filter(w => w.status === k).length, color: STATUS_COLOR[k] }));
  const perDay = d.days.map(day => ({ label: dayName(day), value: d.orders.filter(w => w.date === day).reduce((a, w) => a + (Number(w.qty) || 0), 0) }));
  return [
    head('Schedule board', 'Work orders by line and day. Select a block to open it.', h('a', { class: 'btn', href: '#/r/work_orders' }, 'All work orders')),
    strip(chartCell('Work orders by status', vzDonut(byStatus, { centre: format(d.orders.length, 'number'), small: d.orders.length === 1 ? 'order' : 'orders', empty: 'No work orders in this period.' })),
      chartCell('Cases planned per day', vzColumns(perDay, { mark: d.days.indexOf(d.today), empty: 'Nothing planned in this period.' }), 'Today is the darker column.')),
    card(null, d.lines.length ? h('div', { class: 'gantt-w pz-board' }, h('div', { class: 'gantt', style: `--days:${d.days.length}` },
      h('div', { class: 'gh' }, 'Line'), d.days.map(day => h('div', { class: 'gh' + today(day) }, dayName(day), day === d.today ? h('small', {}, 'Today') : null)),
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
  const inside = list => {
    const t = { ok: 0, out: 0 };
    for (const r of list) for (const [field, limit] of MEASURES) {
      const lo = r[limit + '_min'], hi = r[limit + '_max'], v = r[field];
      if (lo != null && hi != null && v != null) t[v >= lo && v <= hi ? 'ok' : 'out']++;
    }
    return t;
  };
  const per = products.map(p => ({ p, ...inside(d.readings.filter(r => r.product === p)) })).filter(x => x.ok + x.out);
  const all = per.reduce((a, x) => ({ ok: a.ok + x.ok, out: a.out + x.out }), { ok: 0, out: 0 });
  const share = x => Math.round((x.ok / (x.ok + x.out)) * 100);
  const qstrip = strip(
    chartCell('Readings inside limits', vzDonut([{ label: 'Inside limits', value: all.ok, color: 'var(--green-f)' }, { label: 'Outside limits', value: all.out, color: 'var(--red-f)' }], { centre: all.ok + all.out ? `${share(all)}%` : '', small: 'inside', empty: 'No readings yet.' })),
    chartCell('Inside limits, by product', vzBars(per.map(x => ({ label: x.p, value: share(x), color: share(x) >= 95 ? 'var(--green-f)' : share(x) >= 80 ? 'var(--amber-f)' : 'var(--red-f)' })), { unit: '%', max: 100, zeros: true, empty: 'No readings yet.' })));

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
    products.length ? qstrip : null,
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
  const band = a => (a.down || a.health < 80 ? 'Needs attention' : a.health < 88 ? 'Watch' : 'Good');
  const condition = ['Good', 'Watch', 'Needs attention'].map(k => ({ label: k, value: d.assets.filter(a => band(a) === k).length, color: { Good: 'var(--green-f)', Watch: 'var(--amber-f)', 'Needs attention': 'var(--red-f)' }[k] }));
  const due = a => (a.next_pm_date ? days(a.next_pm_date) : null);
  const serviceParts = [['Overdue', a => due(a) != null && due(a) < 0, 'var(--red-f)'], ['Within 7 days', a => due(a) != null && due(a) >= 0 && due(a) <= 7, 'var(--amber-f)'], ['Later', a => due(a) != null && due(a) > 7, 'var(--blue-f)'], ['No date', a => due(a) == null, 'var(--viz-other)']]
    .map(([label, test, color]) => ({ label, value: d.assets.filter(test).length, color }));
  const soon = d.assets.filter(a => a.next_pm_date).sort((a, b) => a.next_pm_date.localeCompare(b.next_pm_date)).slice(0, 8);

  return [
    head('Equipment health', 'Condition and next service for every machine.', h('a', { class: 'btn', href: '#/r/tickets' }, 'Maintenance tickets')),
    d.assets.length ? h('div', { class: 'stack-v' },
      strip(chartCell('Machines by condition', vzDonut(condition, { centre: format(d.assets.length, 'number'), small: 'machines' })), chartCell('Services due', vzStack(serviceParts), `${d.assets.filter(a => a.down).length} with a breakdown open.`)),
      groups.map(([id, name, color]) => {
        const list = d.assets.filter(a => (a.line_id ?? null) === id);
        return list.length ? h('section', { class: 'card', 'data-key': `group-${id}` }, h('h2', {}, h('span', {}, h('i', { class: 'swatch', style: `background:${color}` }), name)),
          h('div', { class: 'assets' }, list.map(a => h('a', { class: 'asset' + (a.down ? ' down' : ''), 'data-key': `asset-${a.id}`, href: `#/r/assets/${a.id}` }, health(a), h('small', {}, service(a)))))) : null;
      }),
      soon.length ? card('Next services due', bars(soon.map(a => ({ label: a.name, value: Math.max(0, days(a.next_pm_date)), color: days(a.next_pm_date) <= 3 ? 'var(--amber)' : 'var(--blue)' }))), h('p', { class: 'mute' }, 'Days until service')) : null)
      : empty('No machines in your site.')
  ];
}
