// Forecast: confirmed orders and expected sales, then what to make and what to buy.
import { h, api, attempt, card, dialog, empty, format, head, nice, notice, resource, state, toast } from './ui.js';
import { fieldSet } from './fields.js';
import { demandChart, monthLabel } from './viz.js';

const HISTORY_MONTHS = 6;
const qty = (value, uom) => value == null ? 'Not available' : [format(value, 'number'), uom].filter(Boolean).join(' ');
const range = row => row.low == null || row.high == null ? 'No range' : `${format(row.low, 'number')} to ${format(row.high, 'number')}`;
const dayLabel = date => date ? format(date, 'date') : 'Not set';
const plus = (date, days) => new Date(Date.parse(date) + days * 864e5).toISOString().slice(0, 10);

const COVERAGE = {
  ok: 'Every product has at least six months of shipped history, so each forecast uses its own past sales.',
  partial: 'Some products have fewer than six months of history. Those rows rely on confirmed orders and show no range.',
  insufficient: 'There is not enough sales history to forecast. Only confirmed orders are shown. Each product needs six months of shipments before an expected figure appears.'
};

/** Opens a form already filled in. Nothing is sent until the person saves. */
async function startRequest(key, values, title) {
  const r = resource(key);
  const form = await fieldSet(r.fields.filter(f => !f.readonly), values);
  dialog(title, form.node, async () => {
    const body = form.read();
    for (const [name, value] of Object.entries(body)) if (value === '') delete body[name];
    const out = await api(`/r/${key}`, { method: 'POST', body });
    toast('Saved');
    location.hash = `#/r/${key}/${out.id}`;
  });
}

function controls(ctx, products) {
  const q = ctx.state.q;
  const set = (name, value) => { q[name] = value; ctx.refresh(); };
  const pick = (label, name, entries) => h('label', { class: 'fld' }, label,
    h('select', { value: q[name] || '', onchange: e => set(name, e.target.value) }, h('option', { value: '' }, 'All'), entries.map(([value, text]) => h('option', { value }, text))));
  return h('div', { class: 'fc-controls' },
    h('label', { class: 'fld' }, 'Months ahead', h('select', { value: q.months, onchange: e => set('months', e.target.value) }, ['3', '6', '12'].map(m => h('option', { value: m }, m)))),
    ctx.state.sites?.length > 1 ? pick('Plant', 'site', ctx.state.sites) : null,
    pick('Product', 'product', products),
    h('label', { class: 'fld' }, 'What if sales change by (%)', h('input', { type: 'number', min: -90, max: 300, step: 5, value: q.growth_pct, onchange: e => set('growth_pct', e.target.value || '0') })));
}

function productBlock(id, data) {
  const history = (data.history || []).filter(r => r.product_id === id).slice(-HISTORY_MONTHS);
  const confirmed = (data.confirmed || []).filter(r => r.product_id === id);
  const forecast = (data.forecast || []).filter(r => r.product_id === id);
  const first = history[0] || confirmed[0] || forecast[0];
  const months = [...new Set([...history, ...confirmed, ...forecast].map(r => r.month))].sort();
  const chart = demandChart({
    months, uom: first.uom,
    shipped: Object.fromEntries(history.map(r => [r.month, r.qty])),
    confirmed: Object.fromEntries(confirmed.map(r => [r.month, r.qty])),
    expected: Object.fromEntries(forecast.filter(r => r.basis !== 'confirmed only').map(r => [r.month, { qty: r.qty, low: r.low, high: r.high }]))
  });
  const rows = forecast.length ? forecast : confirmed.map(r => ({ ...r, planned: r.qty, basis: 'confirmed only', label: 'Confirmed orders only' }));
  const table = h('table', { class: 'fc-table' },
    h('caption', { class: 'sr' }, `${first.product} by month`),
    h('thead', {}, h('tr', {}, ['Month', 'Confirmed', 'Expected sales', 'Range', 'Planned', 'Basis'].map(t => h('th', { scope: 'col' }, t)))),
    h('tbody', {}, rows.map(r => h('tr', {},
      h('th', { scope: 'row' }, monthLabel(r.month, true)),
      h('td', {}, qty(r.confirmed ?? confirmed.find(c => c.month === r.month)?.qty ?? 0, first.uom)),
      h('td', {}, r.basis === 'confirmed only' ? 'Not forecast' : qty(r.qty, first.uom)),
      h('td', {}, r.basis === 'confirmed only' ? 'No range' : range(r)),
      h('td', {}, qty(r.planned, first.uom)),
      h('td', {}, r.label || nice(r.basis))))));
  return card(first.product, chart, h('details', { class: 'fc-details' }, h('summary', {}, 'Figures by month'), h('div', { class: 'fc-scroll' }, table)));
}

function makeTable(data, canCreate) {
  const rows = (data.plan || []).filter(r => r.net_production > 0);
  if (!rows.length) return empty('Nothing needs to be made. Stock and open production cover the planned demand.');
  return h('div', { class: 'fc-scroll' }, h('table', { class: 'fc-table' },
    h('caption', { class: 'sr' }, 'What to make' ),
    h('thead', {}, h('tr', {}, ['What', 'How much', 'Where', 'Start by', 'Needed by', 'Status', ''].map(t => h('th', { scope: 'col' }, t)))),
    h('tbody', {}, rows.map(r => h('tr', {},
      h('th', { scope: 'row' }, r.product, h('small', {}, r.month)),
      h('td', {}, qty(r.net_production, r.uom)),
      h('td', {}, r.plant ? [r.plant.name, r.line?.name].filter(Boolean).join(' · ') : 'No plant can make it yet'),
      h('td', {}, dayLabel(r.start_by)),
      h('td', {}, dayLabel(r.need_by)),
      h('td', {}, h('span', { class: 'chip ' + (r.late ? 'bad' : 'good') }, r.late ? 'Late' : 'On time'), r.late || r.blockers?.length ? h('small', { class: 'hm-late' }, r.blockers?.length ? r.blockers.join('. ') : 'Starts after the date it is needed') : null),
      h('td', {}, canCreate && r.plant && r.line ? h('button', { type: 'button', class: 'btn sm', onclick: () => attempt(() => startRequest('work_orders', { product_id: r.product_id, site_id: r.plant.id, line_id: r.line.id, planned_date: r.start_by, qty_planned: r.net_production }, 'Start a work order')) }, 'Start a request') : null))))));
}

function buyTable(data, currency, canCreate) {
  const rows = (data.buy || []).filter(r => r.buy_qty > 0);
  if (!rows.length) return empty('Nothing needs to be bought. Stock and open purchase orders cover the materials.');
  return h('div', { class: 'fc-scroll' }, h('table', { class: 'fc-table' },
    h('caption', { class: 'sr' }, 'What to buy'),
    h('thead', {}, h('tr', {}, ['What', 'How much', 'Order by', 'Supplier', 'Plant', 'Status', data.cost_visible ? 'Estimated cost' : null, ''].filter(Boolean).map(t => h('th', { scope: 'col' }, t)))),
    h('tbody', {}, rows.map(r => h('tr', {},
      h('th', { scope: 'row' }, r.name, h('small', {}, `Needed ${r.month}`)),
      h('td', {}, qty(r.buy_qty, r.uom), r.moq > 1 ? h('small', {}, `Minimum order ${format(r.moq, 'number')}`) : null),
      h('td', {}, dayLabel(r.order_by)),
      h('td', {}, r.supplier?.name || 'No supplier set'),
      h('td', {}, r.site?.name || ''),
      h('td', {}, h('span', { class: 'chip ' + (r.late ? 'bad' : 'good') }, r.late ? 'Late' : 'On time'), r.late ? h('small', { class: 'hm-late' }, 'The order date has passed') : null),
      data.cost_visible ? h('td', {}, r.est_cost == null ? 'Not available' : format(r.est_cost, 'money', currency)) : null,
      h('td', {}, canCreate ? h('button', { type: 'button', class: 'btn sm', onclick: () => attempt(() => startRequest('requests', { type: 'material', site_id: r.site?.id, item_id: r.item_id, qty: r.buy_qty, needed_by: plus(r.order_by, r.lead_days || 0), description: `Forecast: ${r.name} for ${r.month}` }, 'Start a material request')) }, 'Start a request') : null))))));
}

function errorCard(data) {
  const e = data.error || {};
  const products = (e.by_product || []).filter(p => p.tested > 0);
  return card('How close past forecasts were',
    h('p', {}, e.mape == null ? 'There is not enough history to check the forecast against past months yet.'
      : `Tested on ${format(e.tested, 'number')} past ${e.tested === 1 ? 'month' : 'months'}, using only the months before each one, the forecast was off by about ${format(e.mape, 'number')}% on average.`),
    products.length ? h('ul', { class: 'fc-list' }, products.map(p => h('li', {}, h('span', {}, p.product), h('b', {}, p.mape == null ? 'Not enough months' : `${format(p.mape, 'number')}% off`)))) : null);
}

export async function forecastPage(ctx) {
  const q = ctx.state.q ??= { months: '3', site: '', product: '', growth_pct: '0' };
  if (!ctx.state.sites && state.me?.user?.org_access) {
    ctx.state.sites = (await api('/lookup/sites').catch(() => [])).map(site => [String(site.id), site.label]);
  }
  const query = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== ''));
  let data;
  try {
    data = await api(`/forecast/demand?${query}`);
  } catch (e) {
    if (e.status === 403) return notice('Forecast', 'Ask an administrator for access to the forecast.');
    return [head('Forecast'), card(null, empty(e.status === 501 ? 'The forecast is not available yet. Try again later.' : 'The forecast could not be loaded. Try again.'),
      h('button', { type: 'button', class: 'btn', onclick: ctx.refresh }, 'Try again'))];
  }
  const seen = new Map([...(ctx.state.products || [])]);
  for (const r of [...(data.history || []), ...(data.confirmed || []), ...(data.forecast || [])]) seen.set(String(r.product_id), r.product);
  ctx.state.products = seen;
  const ids = [...new Set([...(data.forecast || []), ...(data.confirmed || [])].map(r => r.product_id))];
  const growth = Number(q.growth_pct) || 0;
  return [head('Forecast', `As of ${dayLabel(data.as_of)}. Sales demand, then what to make, then what to buy.`),
    h('p', { class: 'fc-coverage ' + (data.coverage === 'ok' ? '' : 'thin'), role: 'status' }, COVERAGE[data.coverage] || ''),
    controls(ctx, [...seen].sort((a, b) => a[1].localeCompare(b[1]))),
    growth ? h('p', { class: 'mute' }, `Scenario: sales ${growth > 0 ? 'rise' : 'fall'} by ${Math.abs(growth)}% against the usual forecast.`) : null,
    ids.length ? h('div', { class: 'fc-products' }, ids.map(id => productBlock(id, data))) : card('Expected sales', empty('There are no confirmed orders or sales history for this selection.')),
    card('What to make', makeTable(data, resource('work_orders')?.can.create)),
    card('What to buy', buyTable(data, data.currency, resource('requests')?.can.create)),
    errorCard(data),
    card('How this is worked out', data.method ? h('p', {}, data.method) : null, h('ul', { class: 'fc-list plain' }, (data.assumptions || []).map(a => h('li', {}, a))))];
}
