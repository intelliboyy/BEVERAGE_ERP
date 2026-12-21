// Plant live: the line map, the controls for the selected line, incoming orders and material levels.
import { h, api, format, head, card, resource } from './ui.js';
import { ring, tank, lineColor, vzRing, vzSpark } from './viz.js';
import { lineMap } from './map.js';
import { badge, linePanel, workOrder, toggleLine, startStop } from './line-control.js';
import { incomingOrders } from './incoming.js';
import { onePlant, showPlant } from './plant-switch.js';

function lineCard(l, i, selected, select, refresh) {
  const color = lineColor(i);
  return h('div', {
    class: `card lc st-${l.status}` + (selected ? ' selected' : ''), 'data-key': `card-${l.id}`, style: `--c:${color}`,
    tabindex: 0, 'aria-label': `Select ${l.name}`, 'aria-current': selected ? 'true' : null,
    onclick: () => select(l),
    onkeydown: e => {
      if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      select(l);
    }
  },
    h('div', { class: 'lc-top' }, h('b', {}, l.name), badge(l.status)),
    h('span', { class: 'lc-sku' + (l.issue ? ' bad' : ' mute') }, l.issue || (l.wo ? `${l.wo.product} · ${l.wo.number}` : 'No work scheduled')),
    h('div', { class: 'lc-foot' },
      ring(l.weekPlanned ? (l.weekGood / l.weekPlanned) * 100 : 0, '7-day plan', color),
      h('dl', {}, h('dt', {}, 'Made today'), h('dd', {}, format(l.todayGood, 'number')), h('dt', {}, 'Current order'), h('dd', {}, l.wo ? `${format(l.wo.qty, 'number')} cases` : '–'))),
    l.canStart || l.canStop ? h('div', { class: 'lc-acts' }, startStop(l, refresh)) : null);
}

function figures(lines, d) {
  const count = status => lines.filter(l => l.status === status).length;
  const sum = key => lines.reduce((a, l) => a + (Number(l[key]) || 0), 0);
  const ids = new Set(lines.map(l => l.id));
  const history = (d.days || []).filter(day => day <= d.today).map(day => d.orders.filter(w => ids.has(w.line_id) && w.status === 'completed' && w.completed_on === day).reduce((a, w) => a + (Number(w.good) || 0), 0));
  const plan = sum('weekPlanned') ? (sum('weekGood') / sum('weekPlanned')) * 100 : 0;
  const running = lines.length ? (count('running') / lines.length) * 100 : 0;
  const stat = (key, label, value, tone, visual, hint) => h('div', { class: `card kpi pz-fig ${tone}`, 'data-key': `fig-${key}` },
    h('div', {}, h('span', {}, label), h('b', {}, value), hint ? h('small', {}, hint) : null), visual);
  const down = lines.find(l => l.status === 'down');
  return h('div', { class: 'kpis pz-figs' },
    stat('running', 'Lines running', `${count('running')} of ${lines.length}`, 'good', vzRing(running, 'var(--green-f)', 'Lines running')),
    stat('stopped', 'Lines stopped', count('down'), count('down') ? 'bad' : 'good', null, down ? down.name : 'All lines can run'),
    stat('today', 'Cases made today', format(sum('todayGood'), 'number'), 'info', vzSpark(history, 'var(--viz-1)', 'Cases made per day')),
    stat('week', 'Cases made, 7 days', format(sum('weekGood'), 'number'), 'info', vzRing(plan, 'var(--viz-1)', 'Share of the 7-day plan'), `of ${format(sum('weekPlanned'), 'number')} planned`));
}

const materialLevels = materials => card('Material levels', h('p', { class: 'mute' }, `Full means three times the reorder point.${materials.some(m => m.value <= m.reorder) ? ` ${materials.filter(m => m.value <= m.reorder).length} to reorder.` : ''}`),
  h('div', { class: 'tanks' }, materials.map(m => {
    const low = m.value <= m.reorder;
    const color = low ? 'var(--red)' : m.value <= m.reorder * 1.3 ? 'var(--amber)' : m.kind === 'pack' ? '#8b5cf6' : 'var(--blue)';
    return tank(m.name, m.value, m.uom, (m.value / (m.reorder * 3)) * 100, color, low ? 'Reorder now' : null);
  })));

export async function plantLive(ctx) {
  const d = await api('/plant');
  const s = ctx.state;
  if (s.line === undefined) {
    s.line = Number(ctx.query.get('line')) || null;
    const linked = d.lines.find(l => l.id === s.line);
    if (linked) showPlant(linked.site_id);
  }
  const plant = onePlant(d.lines, ctx.refresh);
  // Without a choice, open on the line that most needs attention.
  const line = plant.lines.find(l => l.id === s.line) || plant.lines.find(l => l.status === 'down') || plant.lines.find(l => l.status === 'running') || plant.lines[0];
  s.line = line?.id ?? null;
  const materials = d.materials.filter(m => m.site_id === plant.siteId);
  const select = l => { s.line = l.id; ctx.refresh(); };
  const toggle = l => { select(l); toggleLine(l, ctx.refresh); };

  return [
    head('Plant live', 'Each filling line runs like a metro line, from the syrup room to the warehouse. Select a line to control it.'),
    plant.switcher,
    figures(plant.lines, d),
    h('div', { class: 'stack-v pz-live' },
      card(null, lineMap(plant.lines, { selected: line?.id, onSelect: select, onToggle: toggle })),
      line ? linePanel(line, await workOrder(line), d.assets, ctx.refresh) : null,
      h('div', { class: 'lcards', 'data-key': 'cards' }, plant.lines.map((l, i) => lineCard(l, i, l.id === line.id, select, ctx.refresh))),
      resource('purchase_orders')?.can.view ? incomingOrders(d.incoming, d.sites, plant.siteId, ctx.refresh) : null,
      materials.length ? materialLevels(materials) : null)
  ];
}
