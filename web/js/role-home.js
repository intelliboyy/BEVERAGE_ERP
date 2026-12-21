// Homes for the Plant Manager, the Finance Head and the Quality Manager. Each has the same three parts:
// your next step, your orders, your work. Everything shown comes from the order network and the lists the server already sends;
// the only thing decided here is which order stages belong to which job (contract v2 section 8, "who acts").
import { h, api, state, card, chip, empty, format, short, factsGrid } from './ui.js';
import { actionRunner } from './order.js';
import { homeOrderFilter } from './network.js';
import { atIndex, byUrgency, dueText, lineStops, metroLine } from './metro.js';
import { homeChartsSection, loadHomeCharts } from './home-charts.js';

const NA = 'Not available';
const settle = promise => promise.then(data => ({ data }), error => ({ error }));
const nameOf = value => (typeof value === 'object' && value ? value.name || value.label : value);
const plural = (n, one, many = one + 's') => `${format(n, 'number')} ${n === 1 ? one : many}`;
const orderHref = (order, key) => `#/order/${order.id}${key ? '?at=' + encodeURIComponent(key) : ''}`;
const ALL = ['now', 'waiting', 'problem'];
const SHOWN = 8;

/** "50,000 bottles": a plain word for the unit takes an s unless the amount is one. Short codes (kg, pcs, ml) stay as they are. */
export const quantity = (qty, uom) => `${format(qty, 'number')}${uom ? ' ' + (Number(qty) !== 1 && /^[a-z]{4,}$/.test(uom) && !uom.endsWith('s') ? uom + 's' : uom) : ''}`;

/** stage key: [what the row is called, the looks of that stage which are this job's turn] */
const JOBS = {
  command: {
    sub: 'Your plant\'s work, most urgent first.',
    soon: 'It reaches you at the stock check, purchasing, production or dispatch.',
    stages: { materials: ['Stock check', ALL], budget: ['Budget to prepare', ['now', 'problem']], purchasing: ['Purchasing', ALL], production: ['Production', ALL], dispatch: ['Dispatch', ALL] },
    more: [['All work orders', '#/r/work_orders'], ['All purchase orders', '#/r/purchase_orders']]
  },
  close: {
    sub: 'Budgets to approve, bills to match and money due.',
    soon: 'It reaches you at the budget, the invoice or the final review.',
    stages: { budget: ['Budget to approve', ['waiting', 'problem']], billing: ['Invoice and payment', ALL], review: ['Final review', ALL] },
    more: [['All supplier bills', '#/r/supplier_bills'], ['All invoices', '#/r/invoices']]
  },
  release: {
    sub: 'Materials to inspect, batches to test and recipes to approve.',
    soon: 'It reaches you when materials arrive or a batch is ready to test.',
    stages: { incoming: ['Materials to inspect', ALL], laboratory: ['Batch to test', ALL] },
    more: [['All tests', '#/r/inspections']]
  }
};

function greeting() {
  const hour = new Date().getHours();
  const name = String(state.me?.user?.name || '').split(' ')[0];
  return `${hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'}${name ? ', ' + name : ''}`;
}

/** The stop an order is at, when that stop is this job's turn. */
function turn(order, job) {
  const stops = lineStops(order);
  const stop = stops[atIndex(order, stops)];
  const spec = stop && job.stages[stop.key];
  return spec && spec[1].includes(stop.look) ? { stop, kind: spec[0] } : null;
}

const orderTitle = order => `${order.product || order.reference || order.number || 'Order'}${order.qty == null ? '' : ' · ' + quantity(order.qty, order.uom)}`;
const orderSub = order => [order.reference || order.number, nameOf(order.customer), dueText(order.days_left, order.due_date, order.closed_at)].filter(Boolean).join(' · ');

/** Rows of work that come from the orders: one per order, at the stop that is this job's turn. */
function orderRows(orders, job, skip) {
  return orders.flatMap(order => {
    const mine = turn(order, job);
    if (!mine || skip?.(order, mine)) return [];
    return [{ key: `o-${order.id}`, kind: mine.kind, title: orderTitle(order), sub: orderSub(order), say: mine.stop.sentence, word: mine.stop.look, href: orderHref(order, mine.stop.key) }];
  });
}

/* ---------- rows from the lists the dashboard already carries ---------- */

const plantRows = d => [
  ...(d.home.receipts || []).map(r => ({ key: `po-${r.id}`, kind: 'Goods to receive', title: `${r.number} · ${r.supplier}`, sub: r.expected_date ? `Expected ${format(r.expected_date, 'date')}` : 'Date not set', href: `#/r/purchase_orders/${r.id}` })),
  ...(d.home.jobs || []).map(r => ({
    key: `wo-${r.id}`, kind: 'Work order', title: `${r.number} · ${r.product}`,
    sub: [`${format(r.qty_planned, 'number')} planned`, r.planned_date && format(r.planned_date, 'date'), r.orders?.length && r.orders.map(x => x.number).join(', ')].filter(Boolean).join(' · '),
    status: r.status, href: r.sales_order_id ? `#/order/${r.sales_order_id}?at=production` : `#/r/work_orders/${r.id}`
  }))
];

function financeRows(d) {
  const home = d.home;
  const grouped = Object.entries(Object.groupBy((home.inbox || []).filter(r => r.sales_order_id), r => r.sales_order_id)).map(([id, rows]) => ({
    id: Number(id), key: `bud-${id}`, kind: 'Budget to approve', title: rows[0].title,
    sub: `${plural(rows.length, 'request')} · ${format(rows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0), 'money')}`, href: `#/order/${id}?at=budget`
  }));
  const loose = (home.inbox || []).filter(r => !r.sales_order_id).map(r => ({ key: `ap-${r.id}`, kind: 'Approval', title: r.title, sub: [r.requester, r.amount != null && format(r.amount, 'money')].filter(Boolean).join(' · '), href: '#/approvals' }));
  const bills = home.bills_to_match;
  return {
    grouped,
    rows: [...grouped, ...loose,
      ...(bills?.orders || []).map(r => ({ key: `bm-${r.id}`, kind: 'Bill to match', title: `${r.number} · ${r.supplier}`, sub: `${format(r.uncovered, 'money')} received, not yet matched`, href: `#/r/purchase_orders/${r.id}` })),
      ...(bills?.mismatched || []).map(r => ({ key: `bx-${r.id}`, kind: 'Bill does not match', title: `${r.number} · ${r.supplier}`, sub: format(r.amount, 'money'), href: `#/r/supplier_bills/${r.id}` })),
      ...(home.supplier_dues || []).map(r => ({ key: `sd-${r.id}`, kind: 'Supplier money due', title: `${r.number} · ${r.supplier}`, sub: `${format(r.due, 'money', r.currency)} unpaid`, href: `#/r/purchase_orders/${r.id}` })),
      ...(home.receipts_due || []).map(r => ({ key: `cd-${r.id}`, kind: 'Customer money due', title: `${r.number} · ${r.customer}`, sub: `${format(r.due, 'money', r.currency)} due ${r.due_date ? format(r.due_date, 'date') : 'soon'}`, href: `#/r/invoices/${r.id}` }))]
  };
}

const qualityRows = (d, recipes) => [
  ...(d.home.quality?.quarantine || d.home.quarantine || []).map(r => ({
    key: `lot-${r.id}`, kind: r.status === 'blocked' ? 'Stock on hold' : 'Waiting for a test', title: `${r.title} · ${r.product}`,
    sub: [r.date && `Made ${format(r.date, 'date')}`, r.qty != null && `${format(r.qty, 'number')} units`].filter(Boolean).join(' · '), href: `#/r/lots/${r.id}`
  })),
  ...(recipes.data ? Object.entries(recipes.data.versions || {}).flatMap(([product, list]) => list.filter(v => v.status === 'pending').map(v => ({
    key: `rv-${v.id ?? product + '-' + v.version_no}`, kind: 'Recipe to approve', title: `${(recipes.data.items || []).find(i => String(i.id) === product)?.name || 'Recipe'} · version ${v.version_no}`,
    sub: v.submitted_at ? `Sent ${format(v.submitted_at, 'date')}` : 'Not yet sent', href: '#/recipes'
  }))) : [])
];

/* ---------- the three parts ---------- */

function arrival(orders, job) {
  for (const order of orders) {
    const stops = lineStops(order);
    const here = atIndex(order, stops);
    const ahead = stops.findIndex((stop, i) => i > here && here >= 0 && job.stages[stop.key] && !['done', 'not_needed'].includes(stop.look));
    if (ahead >= 0) return [h('span', {}, 'Next for you'), factsGrid([['Order', [order.reference || order.number, nameOf(order.customer)].filter(Boolean).join(' · ')], ['Product', orderTitle(order)],
      ['Reaches you at', stops[ahead].label], ['Now at', stops[here].label]], 'summary-facts')];
  }
  return `New work shows here as soon as an order reaches your step. ${job.soon}`;
}

function nextStep(job, orders, rows, ctx) {
  const flagged = orders.find(order => order.needs_me || order.headline?.action);
  const first = rows[0];
  let run = null, say = null, why = null, meta = null, href = null, label = 'Open', tone = 'info';
  if (flagged) {
    const mine = turn(flagged, job);
    const action = flagged.headline?.action;
    say = flagged.headline?.sentence || mine?.stop.sentence || `${mine?.kind || 'This order'} needs you.`;
    why = flagged.headline?.next || null;
    // The decider is told what they decide; the order's own sentence (about the plant) becomes the context.
    if (action?.label === 'Decide the freight') { why = say; say = 'A freight estimate is waiting for your decision.'; }
    meta = flagged.product ? `${orderTitle(flagged)} · ${orderSub(flagged)}` : orderSub(flagged);
    href = action?.kind === 'link' && action.href ? action.href : orderHref(flagged, mine?.stop.key || flagged.at);
    if (action && action.kind !== 'link') run = action.entity === 'orders' && action.id == null ? { ...action, id: flagged.id } : action;
    label = action?.label || 'Open the order';
    tone = flagged.headline?.tone || 'warn';
  } else if (first) {
    say = first.say || `${first.kind}: ${first.title}.`;
    why = first.sub || null;
    href = first.href;
    label = 'Open it';
    tone = first.word === 'problem' ? 'bad' : 'info';
  }
  if (!say) {
    return h('section', { class: 'card rh-next tone-good', 'data-key': 'rh-next', 'aria-labelledby': 'rh-next-title' },
      h('h2', { id: 'rh-next-title' }, 'Your next step'),
      h('p', { class: 'rh-sentence' }, 'Nothing is waiting for you.'),
      h('div', { class: 'rh-why mute' }, arrival(orders, job)));
  }
  return h('section', { class: `card rh-next tone-${tone}`, 'data-key': 'rh-next', 'aria-labelledby': 'rh-next-title' },
    h('h2', { id: 'rh-next-title' }, 'Your next step'),
    h('p', { class: 'rh-sentence' }, say),
    why ? h('p', { class: 'rh-why' }, why) : null,
    meta ? h('p', { class: 'rh-meta mute' }, meta) : null,
    run ? h('button', { type: 'button', class: 'btn pri rh-go', onclick: actionRunner({ state: ctx.state, refresh: ctx.refresh }, { entity: run.entity, id: run.id, label: run.label }, { key: run.action ?? run.key, label: run.label, kind: run.kind, approval_id: run.approval_id }, run.prefill || {}) }, label)
      : href ? h('a', { class: 'btn pri rh-go', href }, label) : null);
}

function ordersCard(network, orders, job) {
  // Only when the server returns orders: a person who may not read them never sees an access message.
  if (network.error?.status === 403 || (job === JOBS.release && !orders.length && !network.error)) return null;
  const body = network.error
    ? h('div', {}, empty('Orders could not be loaded.'), h('button', { type: 'button', class: 'btn sm', onclick: () => location.reload() }, 'Try again'))
    : orders.length
      ? h('ul', { class: 'rh-orders' }, orders.slice(0, 5).map(order => h('li', { 'data-key': `o-${order.id}` },
        metroLine(order, { size: 'compact', onSelect: key => { location.hash = orderHref(order, key); } }))))
      : empty('No orders are open. They appear here as soon as the Managing Director places one.');
  return h('section', { class: 'card rh-orders-card', 'data-key': 'rh-orders', 'aria-labelledby': 'rh-orders-title' },
    h('h2', { id: 'rh-orders-title' }, 'Your orders', network.error ? null : h('a', { href: '#/network' }, orders.length > 5 ? `See all ${orders.length}` : 'See all orders')),
    network.error ? null : homeOrderFilter(), body);
}

function workCard(rows, job, ctx, failed) {
  const all = ctx.state.all;
  const shown = all ? rows : rows.slice(0, SHOWN);
  const word = row => (row.word === 'problem' ? 'Problem' : row.word === 'waiting' ? 'Waiting' : row.word === 'now' ? 'Now' : null);
  return h('section', { class: 'card rh-work', 'data-key': 'rh-work', 'aria-labelledby': 'rh-work-title' },
    h('h2', { id: 'rh-work-title' }, 'Your work'),
    shown.length ? h('ul', { class: 'rh-list' }, shown.map(row => h('li', { 'data-key': row.key },
      h('a', { class: 'rh-row', href: row.href },
        h('span', { class: 'rh-kind' }, row.kind),
        h('b', {}, row.title),
        row.sub ? h('small', {}, row.sub) : null,
        row.say ? h('small', { class: 'rh-say' }, row.say) : null),
      word(row) ? h('span', { class: `rh-word is-${row.word}` }, word(row)) : row.status ? chip(row.status) : null)))
      : empty(failed ? 'Some lists could not be loaded.' : `Nothing is waiting for you. ${job.soon}`),
    rows.length > SHOWN ? h('button', { type: 'button', class: 'btn sm rh-all', onclick: () => { ctx.state.all = !all; ctx.refresh(); } }, all ? 'Show fewer' : `Show all ${rows.length}`) : null,
    h('p', { class: 'rh-links' }, job.more.map(([label, path]) => h('a', { href: path }, label))));
}

const figures = items => h('dl', { class: 'rh-figs', 'data-key': 'rh-figs' }, items.map(([label, value, tone]) => h('div', { class: tone ? `is-${tone}` : null }, h('dd', {}, value ?? NA), h('dt', {}, label))));

/** The home for the 'command' (plant), 'close' (finance) and 'release' (quality) dashboards. */
export async function roleHome(d, ctx) {
  const job = JOBS[d.home.kind];
  const [network, recipes, charts] = await Promise.all([settle(api('/orders/network')), d.home.kind === 'release' ? settle(api('/recipes')) : Promise.resolve({ data: null }), loadHomeCharts()]);
  const shown = new Set((charts?.cards || []).map(c => c.key));
  const orders = [...(network.data?.orders || [])].sort(byUrgency);
  const summary = network.data?.summary;
  const title = [h('h1', {}, greeting()), h('p', { class: 'mute rh-sub' }, job.sub)];
  let rows, figs;
  if (d.home.kind === 'command') {
    rows = [...orderRows(orders, job), ...plantRows(d)];
    figs = [['Open orders', network.error ? null : format(summary?.open ?? orders.length, 'number')], ['Need you', network.error ? null : format(summary?.needs_me ?? orders.filter(o => o.needs_me).length, 'number'), 'warn'],
      ['Late', network.error ? null : format(summary?.late ?? orders.filter(o => o.days_left < 0).length, 'number'), 'bad'], ['Deliveries to receive', format((d.home.receipts || []).length, 'number')]];
  } else if (d.home.kind === 'close') {
    const money = financeRows(d);
    const covered = new Set(money.grouped.map(g => g.id));
    rows = [...orderRows(orders, job, (order, mine) => mine.stop.key === 'budget' && covered.has(order.id)), ...money.rows];
    const budgets = orders.map(o => o.budget).filter(Boolean);
    const sum = key => budgets.reduce((total, b) => total + (Number(b[key]) || 0), 0);
    figs = [['Budget spent against approved', sum('approved') ? `${short(sum('actual'))} of ${short(sum('approved'))}` : '–'],
      ['Waiting for your approval', format(d.home.approvals?.count ?? (d.home.inbox || []).length, 'number'), 'warn'],
      ['Owed to suppliers', d.home.cash ? short(d.home.cash.payable) : NA, null, 'payable'], ['Owed by customers', d.home.cash ? short(d.home.cash.receivable) : NA, null, 'receivable']];
  } else {
    const fromRecords = qualityRows(d, recipes);
    rows = [...orderRows(orders, job), ...fromRecords];
    const of = kind => rows.filter(r => r.kind === kind).length;
    figs = [['Materials to inspect', format(of('Materials to inspect'), 'number')], ['Batches to test', format(of('Batch to test') + of('Waiting for a test'), 'number')],
      ['Stock on hold', format(of('Stock on hold'), 'number'), 'bad'], ['Recipes to approve', recipes.error ? null : format(of('Recipe to approve'), 'number'), 'warn']];
  }
  return [h('div', { class: 'rh', 'data-key': 'rh' },
    h('div', { class: 'rh-top', 'data-key': 'rh-top' }, h('div', {}, title), figures(figs.filter(f => !shown.has(f[3])))),
    nextStep(job, orders, rows, ctx),
    homeChartsSection(charts, state.me?.base_currency),
    h('div', { class: 'rh-cols', 'data-key': 'rh-cols' }, ordersCard(network, orders, job), workCard(rows, job, ctx, false)))];
}
