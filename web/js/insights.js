// The strip above every record list: three small figures and up to three visuals, all worked out from the rows the list already loads.
import { h, api, format, short, tone, card } from './ui.js';
import { chartCell, topGroups, vzDonut, vzColumns, vzBars, vzPairs, toneFill, vizColor } from './viz.js';

const OPEN = new Set(['open', 'draft', 'planned', 'released', 'pending_approval', 'pending_finance', 'in_progress', 'confirmed', 'allocated', 'part_dispatched', 'part_received', 'partial', 'quarantine', 'pending']);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = 864e5;

/*
 * What each list shows. Everything is optional; a key that is not here gets the default:
 * status donut, a trend on the first date field, and the first useful breakdown.
 *   date, by, value: the trend ('day' for 14 days or 'month' for 6; value is summed, else records are counted)
 *   donut: the field for the donut when the list has no status
 *   split: { title, fallback, group, value, unit, money, pair: [a, b, [names]], kind } the breakdown
 */
const KEYS = {
  work_orders: { date: 'planned_date', by: 'day', value: 'qty_good', trend: 'Cases made, last 14 days', split: { title: 'Planned against made, by line', group: 'line_id', pair: ['qty_planned', 'qty_good', ['Planned', 'Made']] } },
  production_lines: { donut: 'site_id', donutTitle: 'Lines by plant', split: { title: 'Cases per hour, by line', group: 'name', value: 'rated_per_hour' } },
  requests: { date: 'needed_by', by: 'month', trend: 'Needed by month', split: { title: 'Value by status', group: 'status', value: 'amount', money: true } },
  purchase_orders: { date: 'date', by: 'month', trend: 'Orders by month', split: { title: 'Value by supplier', group: 'supplier_id', value: 'total', money: true } },
  items: { donut: 'kind', donutTitle: 'Items by kind', split: { title: 'Stock by kind', fallback: 'Items by kind', group: 'kind', value: 'on_hand' } },
  lots: { date: 'made_on', by: 'month', trend: 'Batches made by month', split: { title: 'Batches by expiry', group: row => expiry(row.expires_on), kind: 'expiry' } },
  dispatches: { date: 'date', by: 'day', trend: 'Dispatches, last 14 days', split: { title: 'Dispatches by carrier', group: 'transporter' } }
};

const two = n => String(n).padStart(2, '0');
const local = d => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
const has = (r, name) => r.fields.some(f => f.name === name);
const label = (row, name) => {
  const v = row._labels?.[name] ?? row[name];
  return v == null || v === '' ? 'Not set' : String(v);
};

function expiry(date) {
  if (!date) return 'No expiry';
  const left = Math.floor((Date.parse(String(date).slice(0, 10)) - Date.parse(local(new Date()))) / DAY);
  if (!Number.isFinite(left)) return 'No expiry';
  return left < 0 ? 'Expired' : left <= 30 ? 'Within 30 days' : left <= 90 ? 'Within 90 days' : 'Later';
}

const sum = (rows, group, value) => {
  const out = new Map();
  for (const row of rows) {
    const key = typeof group === 'function' ? group(row) : label(row, group);
    out.set(key, (out.get(key) || 0) + (value ? num(row[value]) : 1));
  }
  return [...out].map(([name, total]) => ({ label: name, value: total }));
};

/** Buckets for the last 14 days or 6 months. `any` is false when no row falls inside. */
function trend(rows, name, by, value) {
  const now = new Date();
  const keys = [];
  if (by === 'day') for (let i = 13; i >= 0; i--) keys.push(local(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)));
  else for (let i = 5; i >= 0; i--) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); keys.push(`${d.getFullYear()}-${two(d.getMonth() + 1)}`); }
  const totals = new Map(keys.map(k => [k, 0]));
  for (const row of rows) {
    const k = String(row[name] ?? '').slice(0, by === 'day' ? 10 : 7);
    if (totals.has(k)) totals.set(k, totals.get(k) + (value ? num(row[value]) : 1));
  }
  const data = keys.map(k => ({ label: by === 'day' ? `${+k.slice(8)} ${MONTHS[+k.slice(5, 7) - 1]}` : MONTHS[+k.slice(5, 7) - 1], value: totals.get(k) }));
  return { data, mark: by === 'day' ? keys.length - 1 : -1, any: data.some(d => d.value > 0) };
}

const statusColors = data => data.map((d, i) => ({ ...d, color: toneFill(tone(d.label)) || vizColor(i) }));

function figures(r, rows) {
  const status = r.fields.find(f => ['status', 'result'].includes(f.name));
  const measure = ['total', 'amount', 'net', 'qty_planned', 'qty'].map(name => r.fields.find(f => f.name === name)).find(Boolean);
  const items = [['Records', format(rows.length, 'number')]];
  if (status) items.push(['Open', format(rows.filter(row => OPEN.has(row[status.name])).length, 'number')]);
  if (measure) {
    const total = rows.reduce((a, row) => a + num(row[measure.name]), 0);
    items.push([measure.type === 'money' ? 'Total value' : `Total ${measure.label.toLowerCase()}`, measure.type === 'money' ? short(total) : format(total, 'number')]);
  }
  return h('div', { class: 'summary-row pz-figures' }, items.map(([name, value]) => h('div', { 'data-key': `fig-${name}` }, h('span', {}, name), h('b', {}, value))));
}

/** The visuals for one list, each a titled box. Up to three. */
export function cells(r, rows) {
  const conf = KEYS[r.key] || {};
  const out = [];
  const status = r.fields.find(f => ['status', 'result'].includes(f.name));

  const donutField = status?.name || (conf.donut && has(r, conf.donut) ? conf.donut : null);
  if (donutField) {
    const data = topGroups(sum(rows, donutField));
    if (data.length && (status || data.length > 1)) out.push(chartCell(status ? 'By status' : conf.donutTitle || 'By group', vzDonut(status ? statusColors(data) : data, { centre: format(rows.length, 'number'), small: rows.length === 1 ? 'record' : 'records' })));
  }

  const dateName = conf.date && has(r, conf.date) ? conf.date : r.fields.find(f => f.type === 'date')?.name;
  if (dateName) {
    const by = conf.by || 'month';
    const t = trend(rows, dateName, by, conf.value && has(r, conf.value) ? conf.value : null);
    if (t.any) out.push(chartCell(conf.trend || (by === 'day' ? 'Records, last 14 days' : 'Records, last 6 months'), vzColumns(t.data, { mark: t.mark })));
  }

  const split = conf.split;
  if (split && (typeof split.group === 'function' || has(r, split.group))) {
    if (split.pair && has(r, split.pair[0]) && has(r, split.pair[1])) {
      const [a, b, names] = split.pair;
      const by = new Map(sum(rows, split.group).map(d => [d.label, { label: d.label, a: 0, b: 0 }]));
      for (const row of rows) { const d = by.get(label(row, split.group)); d.a += num(row[a]); d.b += num(row[b]); }
      const data = [...by.values()].sort((x, y) => y.a - x.a).slice(0, 8);
      if (data.some(d => d.a || d.b)) out.push(chartCell(split.title, vzPairs(data, names)));
    } else {
      const value = split.value && rows.some(row => row[split.value] != null) ? split.value : null;
      let data = sum(rows, split.group, value);
      if (split.kind === 'expiry') data = ['Expired', 'Within 30 days', 'Within 90 days', 'Later', 'No expiry'].map(k => ({ label: k, value: data.find(d => d.label === k)?.value || 0, color: { Expired: 'var(--red-f)', 'Within 30 days': 'var(--amber-f)' }[k] }));
      else data = topGroups(data, 7);
      if (data.some(d => d.value > 0)) out.push(chartCell(!split.value || value ? split.title : split.fallback || 'Records by group', vzBars(data, { money: Boolean(split.money && value) })));
    }
  } else if (!split) {
    // Default breakdown: money or quantity by the first reference with names, else records by the first choice field.
    const pick = r.fields.find(f => f.type === 'ref' && rows.some(row => row._labels?.[f.name])) || r.fields.find(f => f.type === 'select' && f.name !== donutField);
    const measure = ['total', 'amount', 'net', 'qty'].map(n => r.fields.find(f => f.name === n)).find(Boolean);
    if (pick) {
      const value = measure && rows.some(row => row[measure.name] != null) ? measure.name : null;
      const data = topGroups(sum(rows, pick.name, value), 7);
      if (data.length) out.push(chartCell(`${value ? measure.label : 'Records'} by ${pick.label.toLowerCase().replace(/ id$/, '')}`, vzBars(data, { money: Boolean(value && measure.type === 'money') })));
    }
  }
  return out.slice(0, 3);
}

export async function insights(r) {
  const { rows } = await api(`/insights/${r.key}`);
  if (!rows?.length) return null;
  const visuals = cells(r, rows);
  return card(null, h('div', { class: 'pz-strip', 'data-key': `strip-${r.key}` }, figures(r, rows),
    visuals.length ? h('div', { class: 'pz-cells', style: `--n:${visuals.length}` }, visuals) : null));
}
