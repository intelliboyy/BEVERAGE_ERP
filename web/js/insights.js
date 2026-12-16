// The summary above a list: picks sensible charts from the field types of whatever is listed.
import { h, api, nice, format, short, card } from './ui.js';
import { bars, area, donut, toneColor } from './viz.js';

const OPEN = ['open', 'draft', 'planned', 'released', 'pending_approval', 'pending_finance', 'in_progress', 'confirmed', 'allocated', 'partial', 'quarantine', 'pending'];

export async function insights(r) {
  const { rows } = await api(`/insights/${r.key}`);
  if (rows.length < 2) return null;
  const has = name => r.fields.find(f => f.name === name);
  const measure = ['total', 'amount', 'net', 'monthly_salary', 'qty_planned', 'qty'].map(has).find(f => f && rows.some(x => x[f.name]));
  const money = measure?.type === 'money';
  // Only money and cases can be added up; other quantities come in mixed units.
  const addable = measure && (money || measure.name === 'qty_planned');
  const sum = list => list.reduce((a, x) => a + (addable ? Number(x[measure.name]) || 0 : 1), 0);
  const group = (key, label) => Object.entries(Object.groupBy(rows.filter(x => x[key] != null), label)).map(([k, list]) => ({ label: k, value: sum(list), count: list.length }));
  const what = !addable ? 'records' : measure.name === 'total' ? 'value' : measure.label.toLowerCase();
  const cards = [];

  const stateField = ['status', 'result', 'kind', 'type', 'direction', 'active'].map(has).find(Boolean);
  if (stateField) {
    const data = group(stateField.name, x => String(x[stateField.name])).map(d => ({ label: stateField.type === 'bool' ? (d.label === '1' ? 'active' : 'inactive') : d.label, value: d.count }));
    cards.push(card(`By ${stateField.label.toLowerCase()}`, donut(data), ['status', 'result'].includes(stateField.name)
      ? h('div', { class: 'stackbar' }, data.map(d => h('i', { style: `flex:${d.value};background:${toneColor(d.label)}`, title: `${nice(d.label)}: ${d.value}` })))
      : null));
  }
  const by = ['customer_id', 'supplier_id', 'item_id', 'product_id', 'account_id', 'asset_id', 'department_id', 'employee_id', 'line_id', 'assignee_id', 'site_id']
    .map(has).find(f => f && new Set(rows.map(x => x[f.name])).size > 1);
  if (by) {
    const data = group(by.name, x => x._labels?.[by.name] ?? 'Unassigned').sort((a, b) => b.value - a.value).slice(0, 7);
    cards.push(card(addable ? `Top ${by.label.toLowerCase()} by ${what}` : `Records by ${by.label.toLowerCase()}`, bars(data, money && addable)));
  } else if (measure) {
    const data = rows.map(x => ({ label: String(x[r.title] ?? `#${x.id}`), value: x[measure.name] || 0 })).sort((a, b) => b.value - a.value).slice(0, 7);
    cards.push(card(`Largest by ${measure.label.toLowerCase()}`, bars(data, money)));
  }
  if (has('reorder_point')) {
    // Stock divided by reorder point compares items measured in different units.
    const cover = rows.filter(x => x.reorder_point > 0).map(x => ({ label: x.name, value: Math.round((x.on_hand / x.reorder_point) * 10) / 10 }))
      .sort((a, b) => a.value - b.value).slice(0, 8).map(d => ({ ...d, color: d.value <= 1 ? 'var(--red)' : d.value <= 1.3 ? 'var(--amber)' : 'var(--blue)' }));
    if (cover.length) cards.push(card('Lowest stock cover (× reorder point)', bars(cover)));
  }
  const date = ['date', 'completed_on', 'planned_date', 'at', 'opened_at', 'made_on', 'due_date', 'from_date'].map(has).find(f => f && rows.some(x => x[f.name]));
  if (date) {
    const days = Object.entries(Object.groupBy(rows.filter(x => x[date.name]), x => x[date.name].slice(0, 10))).sort(([a], [b]) => a.localeCompare(b)).slice(-30);
    if (days.length > 2) cards.push(card(`${addable ? measure.label : 'Records'} over time`, area(days.map(([d, list]) => ({ label: d.slice(5), value: sum(list) })), money && addable)));
  }

  const tiles = [['Records', format(rows.length, 'number')]];
  if (addable) tiles.push([measure.name === 'total' ? 'Total value' : `Total ${measure.label.toLowerCase()}`, money ? short(sum(rows)) : format(sum(rows), 'number')], ['Average', money ? short(sum(rows) / rows.length) : format(Math.round(sum(rows) / rows.length), 'number')]);
  if (has('status') || has('result')) tiles.push(['Still open', rows.filter(x => OPEN.includes(x.status ?? x.result)).length]);
  if (has('paid') && has('total')) tiles.push(['Unpaid', short(rows.reduce((a, x) => a + ((x.total || 0) - (x.paid || 0)), 0))]);
  if (has('health')) tiles.push(['Average health', Math.round(rows.reduce((a, x) => a + x.health, 0) / rows.length) + '%']);

  return h('div', {}, h('div', { class: 'kpis' }, tiles.map(([k, v]) => h('div', { class: 'card kpi info' }, h('span', {}, k), h('b', {}, v)))), cards.length ? h('div', { class: 'grid' }, cards) : null);
}
