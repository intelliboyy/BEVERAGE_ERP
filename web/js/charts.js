// "Business at a glance": six small charts for the Orders area, drawn as plain inline SVG.
// Every figure comes from an existing route; each chart's total is the same number as its report. Nothing is typed in.
import { h, s, api, state, format, short } from './ui.js';
import { lineStops, atIndex } from './metro.js';

const settle = promise => promise.then(data => ({ data }), error => ({ error }));
const iso = d => d.toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const clip = (text, n = 28) => (text.length > n ? text.slice(0, n - 1) + '…' : text);
const money = (v, currency) => format(v, 'money', currency);
const plural = (n, one, many = one + 's') => `${format(n, 'number')} ${n === 1 ? one : many}`;

/** The last twelve calendar months, ending with the current one. */
export function window12(now = new Date()) {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
  return { from: iso(from), to: iso(now), keys: Array.from({ length: 12 }, (_, i) => iso(new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + i, 1))).slice(0, 7)) };
}

/** The newest open order that has a cost already, or else the newest one. */
export const latestWithCost = orders => { const newest = [...orders].sort((a, b) => b.id - a.id); return newest.find(order => Number(order.cost_so_far) > 0) || newest[0]; };

/** Loads what the charts need. A part that fails is `{error}` and its chart says so; nothing is guessed. */
export async function loadGlance(network, now = new Date()) {
  const win = window12(now);
  const orders = network?.data?.orders || [];
  const latest = latestWithCost(orders);
  const sites = network?.data?.filters?.sites || [];
  const [invoices, products, costs, plans] = await Promise.all([
    settle(api('/insights/invoices')),
    settle(api(`/reports/revenue_by_product?from=${win.from}&to=${win.to}`)),
    latest ? settle(api(`/orders/${latest.id}/costs`)) : Promise.resolve({ data: null }),
    Promise.all(sites.map(async site => ({ site, ...(await settle(api(`/reports/material_plan?site_id=${site.id}`))) })))
  ]);
  return { win, invoices, products, costs, plans, latest, orders, stages: network?.data?.stations || [] };
}

/* ---------- data into chart rows (exported for tests) ---------- */

const sold = (rows, win) => (rows || []).filter(r => r.date >= win.from && r.date <= win.to && r.status !== 'cancelled' && r.status !== 'draft')
  .map(r => ({ ...r, net: Number(r.subtotal || 0) * Number(r.fx_rate || 1) }));
export const byMonth = (rows, win) => {
  const list = sold(rows, win);
  return win.keys.map(key => ({ key, label: MONTHS[+key.slice(5) - 1], value: list.filter(r => r.date.startsWith(key)).reduce((t, r) => t + r.net, 0) }));
};
export const byCustomer = (rows, win, top = 5) => {
  const totals = new Map();
  for (const r of sold(rows, win)) { const name = r._labels?.customer_id || 'Customer'; totals.set(name, (totals.get(name) || 0) + r.net); }
  return fold([...totals].map(([label, value]) => ({ label, value })), top);
};
/** The biggest `top` rows, and the rest together as "Others", so the total is unchanged. */
export function fold(rows, top) {
  const sorted = rows.filter(r => r.value > 0).sort((a, b) => b.value - a.value);
  if (sorted.length <= top + 1) return sorted;
  return [...sorted.slice(0, top), { label: 'Others', value: sorted.slice(top).reduce((t, r) => t + r.value, 0), other: true }];
}
export const byProduct = (report, top = 5) => fold((report?.rows || []).map(r => ({ label: r.product, value: Number(r.revenue) || 0 })), top);
export function byStage(orders, stages) {
  const counts = new Map();
  for (const order of orders) {
    const stops = lineStops(order);
    const key = stops[atIndex(order, stops)]?.key || order.at || 'review';
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const names = new Map((stages.length ? stages : lineStops({})).map(st => [st.key, st.label]));
  return [...names].filter(([key]) => counts.has(key)).map(([key, label]) => ({ label, value: counts.get(key) }));
}
export const costParts = costs => costs ? [['Material', costs.incurred?.material], ['Conversion', costs.incurred?.conversion], ['Freight', costs.incurred?.freight]]
  .map(([label, value]) => ({ label, value: Number(value) || 0 })) : [];
/** Per plant: materials with an open need, and how many of them stock plus deliveries on the way already cover. */
export const plantCover = plans => plans.filter(p => p.data).map(p => {
  const rows = p.data.rows || [];
  const short_ = rows.filter(r => Number(r.on_hand || 0) + Number(r.inbound || 0) < Number(r.demand || 0)).length;
  return { label: String(p.site.name).split(' - ').pop(), enough: rows.length - short_, short: short_, total: rows.length };
}).filter(p => p.total > 0);

/* ---------- drawing ---------- */

/** "13.98 M" as "14 M" and "9.84 M" as "9.8 M", short enough to stand over every column. */
export const oneDecimal = currency => v => short(v, currency).replace(/^[A-Z]{3} /, '').replace(/^-?[\d,.]+/, n => String(Math.round(Number(n.replace(/,/g, '')) * 10) / 10));

const COLORS = ['var(--gl-1)', 'var(--gl-2)', 'var(--gl-3)', 'var(--gl-4)', 'var(--gl-5)', 'var(--gl-6)'];
const colorOf = (row, i) => (row.other ? 'var(--gl-other)' : COLORS[i % COLORS.length]);

/** `opts` lets another screen choose the number words and thin the labels under many columns; the default is the Managing Director's money chart. */
export function barsColumns(rows, currency, opts = {}) {
  const tip = opts.tip || (v => money(v, currency)), tick = opts.tick || (v => short(v, currency).replace(/^[A-Z]{3} /, '')), every = opts.every || 1;
  const W = 340, H = 140, top = 18, base = 118, gap = 6;
  const max = Math.max(1, ...rows.map(r => r.value));
  const w = (W - gap * (rows.length - 1)) / rows.length;
  const peak = rows.reduce((best, r, i) => (r.value > rows[best].value ? i : best), 0);
  const label = (r, i, x, y) => s('text', { x: x + w / 2, y: y - 5, 'text-anchor': opts.all ? 'middle' : i === 0 ? 'start' : i === rows.length - 1 ? 'end' : 'middle', class: `gl-val${opts.all && i !== peak ? ' gl-val-sm' : ''}` }, !r.value ? '' : opts.all && i !== peak ? tick(r.value).replace(/ \S+$/, '') : tick(r.value));
  return s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'gl-svg', 'aria-hidden': 'true', focusable: 'false' },
    s('line', { x1: 0, x2: W, y1: base, y2: base, class: 'gl-axis' }),
    rows.map((r, i) => {
      const x = i * (w + gap), height = Math.max(r.value > 0 ? 3 : 0, (r.value / max) * (base - top - 14));
      return [s('path', { class: 'gl-bar', d: `M${x} ${base} V${base - height + 4} Q${x} ${base - height} ${x + 4} ${base - height} H${x + w - 4} Q${x + w} ${base - height} ${x + w} ${base - height + 4} V${base} Z` }, s('title', {}, `${r.label}: ${tip(r.value)}`)),
        i === peak || opts.all ? label(r, i, x, base - height) : null,
        (rows.length - 1 - i) % every ? null : s('text', { x: x + w / 2, y: base + 16, 'text-anchor': 'middle', class: 'gl-tick' }, r.label)];
    }));
}

export function barsRows(rows, fmt) {
  const max = Math.max(1, ...rows.map(r => r.value));
  const row = 38, W = 340;
  return s('svg', { viewBox: `0 0 ${W} ${rows.length * row}`, class: 'gl-svg', 'aria-hidden': 'true', focusable: 'false' }, rows.map((r, i) => {
    const y = i * row, width = Math.max(3, (r.value / max) * W);
    return [s('text', { x: 0, y: y + 13, class: 'gl-name' }, clip(r.label, 30)), s('text', { x: W, y: y + 13, 'text-anchor': 'end', class: 'gl-val' }, fmt(r.value)),
      s('rect', { x: 0, y: y + 20, width, height: 9, rx: 4.5, class: r.other ? 'gl-bar other' : 'gl-bar' }, s('title', {}, `${r.label}: ${fmt(r.value)}`))];
  }));
}

function arc(cx, cy, r0, r1, a0, a1) {
  const p = (r, a) => `${(cx + r * Math.sin(a)).toFixed(2)} ${(cy - r * Math.cos(a)).toFixed(2)}`;
  const big = a1 - a0 > Math.PI ? 1 : 0;
  return `M${p(r1, a0)} A${r1} ${r1} 0 ${big} 1 ${p(r1, a1)} L${p(r0, a1)} A${r0} ${r0} 0 ${big} 0 ${p(r0, a0)} Z`;
}
export function donutOf(rows, centre, fmt) {
  const total = rows.reduce((t, r) => t + r.value, 0);
  let angle = 0;
  const svg = s('svg', { viewBox: '0 0 120 120', class: 'gl-donut', 'aria-hidden': 'true', focusable: 'false' },
    rows.length === 1 ? s('circle', { cx: 60, cy: 60, r: 44, fill: 'none', 'stroke-width': 22, class: 'gl-ring', style: `stroke:${colorOf(rows[0], 0)}` })
      : rows.map((r, i) => { const a0 = angle; angle += (r.value / total) * Math.PI * 2; return s('path', { d: arc(60, 60, 33, 55, a0, angle), class: 'gl-seg', style: `fill:${colorOf(r, i)}` }, s('title', {}, `${r.label}: ${fmt(r.value)}`)); }),
    s('text', { x: 60, y: 58, 'text-anchor': 'middle', class: 'gl-centre' }, centre[0]), s('text', { x: 60, y: 72, 'text-anchor': 'middle', class: 'gl-centre-sub' }, centre[1]));
  const legend = h('ul', { class: 'gl-legend' }, rows.map((r, i) => h('li', {}, h('i', { style: `background:${colorOf(r, i)}`, 'aria-hidden': 'true' }),
    h('span', {}, clip(r.label, 30)), h('b', {}, fmt(r.value)), h('small', {}, `${Math.round((r.value / total) * 100)}%`))));
  return h('div', { class: 'gl-donut-wrap' }, svg, legend);
}

function stacked(rows) {
  const W = 340, row = 44;
  return s('svg', { viewBox: `0 0 ${W} ${rows.length * row}`, class: 'gl-svg', 'aria-hidden': 'true', focusable: 'false' }, rows.map((r, i) => {
    const y = i * row, total = r.enough + r.short, ew = (r.enough / total) * (W - 2), sw = W - 2 - ew;
    return [s('text', { x: 0, y: y + 13, class: 'gl-name' }, r.label), s('text', { x: W, y: y + 13, 'text-anchor': 'end', class: 'gl-val' }, `${r.enough} covered · ${r.short} short`),
      r.enough ? s('rect', { x: 0, y: y + 21, width: ew, height: 11, rx: 3, class: 'gl-bar' }) : null,
      r.short ? s('rect', { x: ew + 2, y: y + 21, width: sw, height: 11, rx: 3, class: 'gl-bar short' }) : null];
  }));
}

/** A table behind the chart: the text alternative, and a way to check the numbers. */
export const tableView = (columns, rows) => h('details', { class: 'gl-table' }, h('summary', {}, 'View as a table'),
  h('table', {}, h('thead', {}, h('tr', {}, columns.map(c => h('th', { scope: 'col' }, c)))), h('tbody', {}, rows.map(r => h('tr', {}, r.map((c, i) => h(i ? 'td' : 'th', i ? {} : { scope: 'row' }, c)))))));

export function figure(key, title, sub, link, body, table, alt) {
  return h('figure', { class: 'gl-card', 'data-key': key, 'aria-labelledby': `gl-${key}` },
    h('figcaption', {}, h('h3', { id: `gl-${key}` }, title), h('p', { class: 'mute' }, sub)),
    h('div', { class: 'gl-body', role: 'img', 'aria-label': alt }, body), table, link ? h('a', { class: 'gl-link', href: link[1] }, link[0]) : null);
}
export const message = (key, title, text, link) => h('figure', { class: 'gl-card gl-none', 'data-key': key, 'aria-labelledby': `gl-${key}` },
  h('figcaption', {}, h('h3', { id: `gl-${key}` }, title)), h('p', { class: 'mute' }, text), link ? h('a', { class: 'gl-link', href: link[1] }, link[0]) : null);

/** The section. `glance` is what loadGlance returned; the money currency is the base currency. Without a title the page heading names it. */
export function glanceSection(glance, currency = 'CDF', title = 'Business at a glance') {
  if (!glance) return null;
  const { win, invoices, products, costs, plans, latest, orders, stages } = glance;
  const cards = [];
  const cdf = v => money(v, currency);
  const range = `${MONTHS[+win.keys[0].slice(5) - 1]} ${win.keys[0].slice(0, 4)} to ${MONTHS[+win.keys[11].slice(5) - 1]} ${win.keys[11].slice(0, 4)}`;

  if (invoices.data) {
    const months = byMonth(invoices.data.rows, win), total = months.reduce((t, r) => t + r.value, 0);
    cards.push(total > 0 ? figure('month', 'Sales by month', `${cdf(total)} in the last 12 months`, ['Open invoices', '#/r/invoices'], barsColumns(months, currency, { all: true, tick: oneDecimal(currency) }),
      tableView(['Month', 'Sales'], months.map(r => [r.label, cdf(r.value)])), `Sales by month, ${range}: ${months.map(r => `${r.label} ${cdf(r.value)}`).join(', ')}.`)
      : message('month', 'Sales by month', 'No sales have been invoiced in the last 12 months.', ['Open invoices', '#/r/invoices']));
    const customers = byCustomer(invoices.data.rows, win), ct = customers.reduce((t, r) => t + r.value, 0);
    cards.push(ct > 0 ? figure('customer', 'Sales by customer', `${cdf(ct)} in the last 12 months`, ['Open customers', '#/r/customers'], barsRows(customers, cdf),
      tableView(['Customer', 'Sales'], customers.map(r => [r.label, cdf(r.value)])), `Sales by customer: ${customers.map(r => `${r.label} ${cdf(r.value)}`).join(', ')}.`)
      : message('customer', 'Sales by customer', 'No customer has been invoiced in the last 12 months.', ['Open customers', '#/r/customers']));
  } else cards.push(message('month', 'Sales by month', 'Sales could not be loaded right now.', ['Open invoices', '#/r/invoices']));

  if (products.data) {
    const rows = byProduct(products.data), total = rows.reduce((t, r) => t + r.value, 0);
    cards.push(total > 0 ? figure('product', 'Sales by product', `${cdf(total)} in the last 12 months`, ['Open the sales report', '#/reports/revenue_by_product'], donutOf(rows, [short(total, currency).replace(/^[A-Z]{3} /, ''), state.currency || currency], cdf),
      tableView(['Product', 'Sales'], rows.map(r => [r.label, cdf(r.value)])), `Sales by product: ${rows.map(r => `${r.label} ${cdf(r.value)}`).join(', ')}.`)
      : message('product', 'Sales by product', 'No product has been sold in the last 12 months.', ['Open the sales report', '#/reports/revenue_by_product']));
  } else cards.push(message('product', 'Sales by product', 'Sales could not be loaded right now.', ['Open the sales report', '#/reports/revenue_by_product']));

  const stageRows = byStage(orders, stages);
  cards.push(stageRows.length ? figure('stage', 'Open orders by step', plural(orders.length, 'open order'), ['See all orders', '#/network'], barsRows(stageRows, v => plural(v, 'order')),
    tableView(['Step', 'Orders'], stageRows.map(r => [r.label, format(r.value, 'number')])), `Open orders by step: ${stageRows.map(r => `${r.label} ${r.value}`).join(', ')}.`)
    : message('stage', 'Open orders by step', 'No orders are open.', ['See all orders', '#/network']));

  if (latest && costs.data) {
    const parts = costParts(costs.data), total = parts.reduce((t, r) => t + r.value, 0), shown = parts.filter(r => r.value > 0);
    const name = latest.reference || latest.number;
    cards.push(total > 0 ? figure('cost', 'Cost of the latest order', `${name}: ${cdf(total)} so far, the newest order with a cost`, ['Open the order', `#/order/${latest.id}`], donutOf(shown, [short(total, currency).replace(/^[A-Z]{3} /, ''), state.currency || currency], cdf),
      tableView(['Type', 'Cost'], parts.map(r => [r.label, cdf(r.value)])), `Cost of order ${name}: ${parts.map(r => `${r.label} ${cdf(r.value)}`).join(', ')}.`)
      : message('cost', 'Cost of the latest order', `No cost has been recorded for ${name} yet.`, ['Open the order', `#/order/${latest.id}`]));
  } else if (latest && costs.error?.status !== 403) cards.push(message('cost', 'Cost of the latest order', 'The cost could not be loaded right now.', ['Open the order', `#/order/${latest.id}`]));

  const cover = plantCover(plans);
  cards.push(cover.length ? figure('stock', 'Stock against need, per plant', 'Materials with an open need, and whether stock and deliveries on the way cover it', ['Open the material plan', '#/reports/material_plan'], stacked(cover),
    tableView(['Plant', 'Covered', 'Short'], cover.map(r => [r.label, format(r.enough, 'number'), format(r.short, 'number')])), `Stock against need: ${cover.map(r => `${r.label} ${r.enough} covered, ${r.short} short`).join('; ')}.`)
    : message('stock', 'Stock against need, per plant', 'No material has an open need right now.', ['Open the material plan', '#/reports/material_plan']));

  return h('section', { class: 'glance', 'data-key': 'mdh-glance', 'aria-label': title || 'Order charts' }, title ? h('h2', {}, title) : null, h('div', { class: 'gl-grid' }, cards));
}
