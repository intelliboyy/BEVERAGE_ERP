// Charts for the order tabs and for Money by order. Every figure is read from the orders the page already loaded; nothing is typed in.
// Each chart carries its numbers on the marks themselves, so it can be read without pointing at anything.
import { h, state, convert, format } from './ui.js';
import { brief, compact } from './finance-charts.js';
import { figure, plain } from './finance-kit.js';
import { atIndex, dueText, lineStops } from './metro.js';
import { fold, window12 } from './charts.js';
import { monthLabel } from './viz.js';

const SOON_DAYS = 3, WEEK_DAYS = 7, TOP_CUSTOMERS = 5;
const sum = (rows, key = 'value') => rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
const shortSite = name => String(name?.name ?? name ?? 'Plant').split(' - ').pop();
const nameOf = value => (typeof value === 'object' && value ? value.name || value.label : value);
const money = value => format(value, 'money');
const count = n => format(n, 'number');
const base = () => state.me?.base_currency || 'CDF';
const inBase = (order, key) => convert(Number(order[key]) || 0, order.currency || base(), base());
const percent = (part, whole) => (whole ? Math.round(part / whole * 100) : 0);
/** A share in words: a small part that rounds to nothing still shows that it is there. */
const shareText = (part, whole) => (part > 0 && whole && part / whole < 0.005 ? 'under 1%' : format(percent(part, whole), 'percent'));
const orderWord = n => [count(n), ' ', n === 1 ? 'order' : 'orders'];

/* ---------- what the charts show (exported for tests) ---------- */

/** Open orders at each of the twelve steps, in line order, the empty steps included so the line reads whole. */
export function byStep(orders, stations = []) {
  const steps = stations.length ? stations : lineStops({});
  const counts = new Map();
  for (const order of orders) { const stops = lineStops(order), key = stops[atIndex(order, stops)]?.key || order.at; counts.set(key, (counts.get(key) || 0) + 1); }
  return steps.map(step => ({ key: step.key, label: step.label, value: counts.get(step.key) || 0 }));
}
/** Days left per open order, soonest first. A negative number is days late. */
export const dueRows = orders => orders.filter(order => order.days_left != null).sort((a, b) => a.days_left - b.days_left)
  .map(order => ({ id: order.id, label: order.number, sub: nameOf(order.customer), value: order.days_left, tone: order.days_left < 0 ? 'late' : order.days_left <= SOON_DAYS ? 'soon' : 'ok', text: dueText(order.days_left, order.due_date) }));
const finishedOf = orders => orders.filter(order => order.closed_at);
/** Finished orders in each of the last twelve months: how many, and what they were worth. */
export function finishedByMonth(orders, now = new Date()) {
  const { keys } = window12(now), done = finishedOf(orders);
  return keys.map(key => { const rows = done.filter(order => String(order.closed_at).startsWith(key)); return { key, label: monthLabel(key), value: rows.length, worth: rows.reduce((t, o) => t + inBase(o, 'value'), 0) }; });
}
/** Finished orders closed on or before their due date. */
export function onTime(orders) {
  const done = finishedOf(orders).filter(order => order.due_date), early = done.filter(order => String(order.closed_at).slice(0, 10) <= order.due_date).length;
  return { total: done.length, on_time: early, late: done.length - early, percent: percent(early, done.length) };
}
/** Per plant: how many orders, their value and their expected profit. */
export const byPlant = orders => Object.entries(Object.groupBy(orders, order => shortSite(order.site)))
  .map(([label, rows]) => ({ label, count: rows.length, value: rows.reduce((t, o) => t + inBase(o, 'value'), 0), profit: rows.some(o => o.expected_profit != null) ? rows.reduce((t, o) => t + inBase(o, 'expected_profit'), 0) : null }))
  .sort((a, b) => b.value - a.value);
/** The biggest customers by the value of their orders, the rest together as Others. */
export const byCustomerValue = (orders, top = TOP_CUSTOMERS) => fold(Object.entries(Object.groupBy(orders, order => nameOf(order.customer) || 'Customer'))
  .map(([label, rows]) => ({ label, value: rows.reduce((t, o) => t + inBase(o, 'value'), 0) })), top);
/** Money by order rows added up per plant or per customer. */
export const groupMoney = (rows, key) => Object.entries(Object.groupBy(rows, row => row[key] || '–'))
  .map(([label, list]) => ({ label, count: list.length, sales: sum(list, 'sales'), profit: sum(list, 'profit'), received: sum(list, 'received'), owed: sum(list, 'outstanding') }));

/* ---------- drawing ---------- */

const panel = (key, title, note, body, { wide = 6, link = null } = {}) => h('section', { class: `card fd-block fd-w${wide}`, 'data-key': key, 'aria-labelledby': `of-${key}` },
  h('header', {}, h('div', {}, h('h2', { id: `of-${key}` }, title), note ? h('p', {}, note) : null), link ? h('a', { href: link[1] }, link[0]) : null), body);
const describe = (rows, value) => rows.map(row => `${row.label}: ${value(row)}`).join(', ');

/** Upright columns with the figure on top of each and the name under it. */
function columns(rows, { value = row => count(row.value), tip = value, mark = null } = {}) {
  const top = Math.max(1, ...rows.map(row => row.value));
  return h('div', { class: 'of-cols', role: 'img', 'aria-label': describe(rows, tip), style: `--n:${rows.length}` }, rows.map(row => h('div', { class: `of-col${row.value ? '' : ' is-zero'}${mark?.(row) ? ' is-mark' : ''}`, title: `${row.label}: ${tip(row)}`, 'aria-hidden': 'true' },
    h('b', {}, row.value ? value(row) : '0'), h('i', { style: `height:${row.value ? Math.max(4, row.value / top * 100) : 0}%` }), h('span', {}, row.label))));
}
/** Lying bars from one edge; `text` is the label at the end of the bar, `tone` its colour. */
function bars(rows, { text, tip }) {
  const max = Math.max(1, ...rows.map(row => Math.abs(row.value)));
  return h('ol', { class: 'of-bars', role: 'img', 'aria-label': describe(rows, tip) }, rows.map(row => h('li', { class: `is-${row.tone || 'plain'}`, title: `${row.label}: ${tip(row)}`, 'aria-hidden': 'true' },
    h('span', {}, plain(row.label), row.sub ? h('small', {}, row.sub) : null), h('b', {}, text(row)),
    h('div', {}, h('i', { style: `width:${Math.max(row.value ? 2 : 0, Math.abs(row.value) / max * 100)}%` })))));
}
/** Two bars per row on one scale: the pale one is the whole, the strong one the part of it. */
function pairs(rows, names) {
  const top = Math.max(1, ...rows.flatMap(row => [row.a, Math.abs(row.b)]));
  return [h('ul', { class: 'fd-legend' }, h('li', {}, h('i', { class: 'fd-key of-a' }), h('span', {}, names[0])), h('li', {}, h('i', { class: 'fd-key of-b' }), h('span', {}, names[1]))),
    h('ol', { class: 'of-pairs', role: 'img', 'aria-label': rows.map(row => `${row.label}: ${names[0]} ${money(row.a)}, ${names[1]} ${money(row.b)}`).join('; ') }, rows.map(row => h('li', { 'aria-hidden': 'true', title: `${row.label}: ${money(row.a)} / ${money(row.b)}` },
      h('span', {}, plain(row.label), row.sub ? h('small', {}, row.sub) : null),
      h('div', {}, h('i', { class: 'of-a', style: `width:${Math.max(1, row.a / top * 100)}%` }), h('i', { class: `of-b${row.b < 0 ? ' is-loss' : ''}`, style: `width:${Math.max(row.b ? 1 : 0, Math.abs(row.b) / top * 100)}%` })),
      h('b', {}, compact(row.a), h('small', {}, compact(row.b), row.a ? [' · ', format(percent(row.b, row.a), 'percent')] : null)))))];
}
/** A ring with the share inside and its parts beside it. `show` writes a part's figure. */
function ring(part, whole, centre, legend, show = count) {
  const p = whole ? part / whole * 100 : 0;
  return h('div', { class: 'of-ring' }, h('div', { class: 'of-ring-mark', style: `--p:${p}`, role: 'img', 'aria-label': format(Math.round(p), 'percent') }, h('b', {}, format(Math.round(p), 'percent')), h('small', {}, centre)),
    h('ul', { class: 'mdb-legend' }, legend.map(([key, label, n]) => h('li', { class: `is-${key}` }, h('i', { 'aria-hidden': 'true' }), h('span', {}, label), h('b', {}, show(n))))));
}

/* ---------- Order progress: the open orders in figures ---------- */

export function openFigures(orders) {
  const value = orders.reduce((t, o) => t + inBase(o, 'value'), 0), margin = orders.some(o => o.expected_profit != null) ? orders.reduce((t, o) => t + inBase(o, 'expected_profit'), 0) : null;
  const week = orders.filter(o => o.days_left != null && o.days_left >= 0 && o.days_left <= WEEK_DAYS).length, late = orders.filter(o => o.days_left != null && o.days_left < 0).length;
  return h('div', { class: 'fk-figures of-figures', 'data-key': 'of-figures' },
    figure('Open orders', orders.length, { type: 'number', note: [count(orders.filter(o => o.needs_me).length), ' ', 'need you'] }),
    figure('Value', value, { note: 'Before any payment' }),
    margin == null ? null : figure('Expected margin', margin, { note: value ? [format(percent(margin, value), 'percent'), ' ', 'of value'] : null, tone: margin < 0 ? 'bad' : '' }),
    figure('Cost so far', orders.reduce((t, o) => t + inBase(o, 'cost_so_far'), 0)),
    figure('Due in 7 days', week, { type: 'number', note: [count(late), ' ', 'late'], tone: late ? 'bad' : '' }));
}

export function openCharts(orders, stations) {
  if (!orders.length) return null;
  const steps = byStep(orders, stations), most = Math.max(...steps.map(step => step.value)), withMargin = orders.filter(o => o.expected_profit != null);
  return h('div', { class: 'fd-page of-page', 'data-key': 'of-open' },
    panel('steps', 'Where the open orders are', 'Orders at each step of the line', columns(steps, { mark: row => row.value === most }), { wide: 12 }),
    panel('due', 'Time left before the due date', 'Soonest first. Red is late, amber is due within 3 days.', bars(dueRows(orders), { text: row => row.text, tip: row => row.text }), { wide: withMargin.length ? 5 : 12 }),
    withMargin.length ? panel('margin', 'Value and expected margin of each order', 'The strong bar is what the order should leave after its costs', pairs([...withMargin].sort((a, b) => inBase(b, 'value') - inBase(a, 'value'))
      .map(o => ({ label: o.number, sub: plain(nameOf(o.customer)), a: inBase(o, 'value'), b: inBase(o, 'expected_profit') })), ['Value', 'Expected margin']), { wide: 7 }) : null);
}

/* ---------- All orders: every order so far ---------- */

export function historyCharts(orders, now = new Date()) {
  if (!orders.length) return null;
  const months = finishedByMonth(orders, now), done = sum(months), time = onTime(orders), plants = byPlant(orders), customers = byCustomerValue(orders), total = sum(customers);
  const plantBody = plants.some(p => p.profit != null)
    ? pairs(plants.map(p => ({ label: p.label, sub: orderWord(p.count), a: p.value, b: p.profit })), ['Value', 'Expected profit'])
    : bars(plants.map(p => ({ label: p.label, sub: orderWord(p.count), value: p.value })), { text: row => brief(row.value), tip: row => money(row.value) });
  return h('div', { class: 'fd-page of-page', 'data-key': 'of-history' },
    panel('finished', 'Orders finished each month', [count(done), ' ', 'in the last 12 months', ' · ', brief(sum(months, 'worth'))],
      columns(months, { tip: row => `${count(row.value)} · ${money(row.worth)}`, mark: row => row === months.at(-1) }), { wide: 8 }),
    panel('on-time', 'Delivered on time', 'Finished orders closed by their due date', time.total
      ? ring(time.on_time, time.total, [count(time.total), ' ', 'finished'], [['ok', 'On time', time.on_time], ['late', 'Late', time.late]])
      : h('p', { class: 'mute' }, 'No order has finished yet.'), { wide: 4 }),
    panel('plants', 'Orders by plant', [count(orders.length), ' ', 'orders in all'], plantBody, { wide: 6 }),
    panel('customers', 'Biggest customers by order value', 'All orders, open and finished', bars(customers.map(c => ({ ...c, label: c.other ? 'Others' : c.label, tone: c.other ? 'other' : 'plain' })),
      { text: row => [brief(row.value), ' · ', shareText(row.value, total)], tip: row => money(row.value) }), { wide: 6, link: ['Customers', '#/r/customers'] }));
}

/* ---------- Money by order: profit by plant and by customer ---------- */

export function moneyCharts(rows) {
  if (rows.length < 2) return null;
  const plants = groupMoney(rows, 'plant').map(p => ({ ...p, label: shortSite(p.label) })).sort((a, b) => b.sales - a.sales);
  const top = groupMoney(rows, 'customer').sort((a, b) => b.profit - a.profit).slice(0, TOP_CUSTOMERS);
  const received = sum(rows, 'received'), owed = sum(rows, 'outstanding');
  return h('div', { class: 'fd-page of-page', 'data-key': 'of-money' },
    panel('plant-profit', 'Sales and profit by plant', 'Orders in this period', pairs(plants.map(p => ({ label: p.label, sub: orderWord(p.count), a: p.sales, b: p.profit })), ['Sales', 'Expected profit']), { wide: 4 }),
    panel('customer-profit', 'Most profitable customers', 'Orders in this period', bars(top.map(c => ({ label: c.label, sub: [orderWord(c.count), ' · ', format(percent(c.profit, c.sales), 'percent'), ' ', 'margin'], value: c.profit, tone: c.profit < 0 ? 'late' : 'plain' })),
      { text: row => brief(row.value), tip: row => money(row.value) }), { wide: 5 }),
    panel('paid', 'Paid so far', 'Received against what these orders billed', ring(received, received + owed, 'received', [['ok', 'Received', received], ['late', 'Still owed', owed]], brief), { wide: 3 }));
}
