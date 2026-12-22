// Orders, first tab: the most urgent order large, the other open ones below it: where each is, who holds it, whether it is late and what to do.
// Everything shown comes from the order network and each order's lifecycle; nothing here is typed in or kept as its own status.
import { h, api, state, attempt, card, chip, empty, format, head, resource, tabUrl } from './ui.js';
import { decorateOrderForm } from './stage-report.js';
import { openForm } from './fields.js';
import { actionRunner } from './order.js';
import { glanceSection, loadGlance } from './charts.js';
import { quantity } from './role-home.js';
import { openCharts, openFigures } from './order-figures.js';
import { LOOKS, ago, atIndex, byUrgency, createDestination, dueText, lineStops, metroLine } from './metro.js';

const NA = 'Not available';
const settle = promise => promise.then(data => ({ data }), error => ({ error }));
const nameOf = value => (typeof value === 'object' && value ? value.name || value.label : value);
const roleText = role => { const text = String(role ?? '').replaceAll('_', ' ').trim(); return text ? text[0].toUpperCase() + text.slice(1).toLowerCase() : ''; };
const money = (value, currency) => value == null ? NA : format(value, 'money', currency);
const plural = (n, one, many = one + 's') => `${format(n, 'number')} ${n === 1 ? one : many}`;
const href = (order, key) => `#/order/${order.id}${key ? '?at=' + encodeURIComponent(key) : ''}`;

/* ---------- actions: the same calls order.js makes ---------- */

let busy = false;
const guarded = task => () => {
  if (busy || document.querySelector('dialog[open]')) return;
  busy = true;
  return attempt(task).finally(() => { busy = false; });
};

function runner(action, refresh, ctx) {
  if (action.kind === 'create') {
    return guarded(async () => {
      if (action.entity === 'recipes' || action.entity === 'recipe_versions') { location.hash = action.href || '#/recipes?new=1'; return; }
      await openForm(resource(action.entity), null, id => { const to = createDestination(action.entity, id, false); if (to) location.hash = to; else refresh(); }, action.prefill);
      decorateOrderForm(ctx.orderId, ctx.stage);
    });
  }
  const record = { entity: action.entity, id: action.id, label: action.label };
  return actionRunner({ ...ctx, refresh }, record, { key: action.action ?? action.key, label: action.label, kind: action.kind, approval_id: action.approval_id }, action.prefill || {});
}

function actionButton(action, refresh, ctx, order) {
  if (!action) return null;
  if (action.entity === 'orders' && action.id == null) action = { ...action, id: order?.id };
  if (action.kind === 'link' && action.href) return h('a', { class: 'btn pri mdh-action', href: action.href }, action.label);
  return h('button', { type: 'button', class: 'btn pri mdh-action', onclick: runner(action, refresh, { ...ctx, orderId: order.id, stage: order.at }) }, action.label);
}

/* ---------- the pieces ---------- */

/** Every open order is counted once: late first, then needs you, then on track. */
export function orderCounts(orders) {
  const late = orders.filter(order => order.days_left != null && order.days_left < 0);
  const needs = orders.filter(order => !late.includes(order) && order.needs_me);
  return { late: late.length, needs: needs.length, ok: orders.length - late.length - needs.length };
}
function summaryLine(orders) {
  const { late, needs, ok } = orderCounts(orders);
  const part = (n, text, tone) => h('span', { class: tone && n ? `mdh-${tone}` : null }, text);
  return h('p', { class: 'mdh-sum' }, plural(orders.length, 'open order'), ': ',
    part(ok, `${ok} on track`), ' · ',
    part(needs, `${needs} ${needs === 1 ? 'needs' : 'need'} you`, 'warn'), ' · ',
    part(late, `${late} late`, 'bad'));
}

function holderLine(headline) {
  const since = ago(headline?.since);
  return since ? `Waiting since ${since}` : '';
}

function panelBody(order, stop, life, refresh) {
  const station = life?.data?.stations?.find(candidate => candidate.key === stop.key) || stop.station || {};
  if (station.visible === false) return empty('Ask an administrator for access to this step.');
  const records = (station.records || []).slice(0, 6);
  const more = (station.records || []).length - records.length;
  const files = (life?.data?.documents || []).filter(file => (station.records || []).some(row => row.entity === file.entity && row.id === file.entity_id));
  const currency = life?.data?.costs?.currency || life?.data?.order?.currency || order.currency;
  const holder = station.holder || null;
  const since = ago(station.since);
  const who = holder ? [roleText(holder.role), holder.name && `(${holder.name})`].filter(Boolean).join(' ') : [station.owner?.department, station.owner?.person].filter(Boolean).join(' · ');
  const locked = stop.look === 'locked' && stop.locked_by;
  return [
    h('p', { class: 'mdh-panel-say' }, stop.sentence || station.sentence || station.summary || NA),
    locked ? h('p', { class: 'mdh-locked' }, `This step opens after ${locked.label || 'the earlier step'}. `, locked.reason || '') : null,
    h('dl', { class: 'mdh-facts' },
      who ? h('div', {}, h('dt', {}, 'Held by'), h('dd', {}, who)) : null,
      since ? h('div', {}, h('dt', {}, 'Since'), h('dd', {}, since)) : null,
      station.expected_on ? h('div', {}, h('dt', {}, 'Expected'), h('dd', {}, format(station.expected_on, 'date'))) : null,
      station.cost != null ? h('div', {}, h('dt', {}, 'Cost at this step'), h('dd', {}, money(station.cost, currency))) : null),
    life?.error ? h('p', { class: 'mute' }, 'More detail is not available right now. ',
      h('button', { type: 'button', class: 'btn sm', onclick: refresh }, 'Try again')) : null,
    records.length ? h('div', { class: 'mdh-sub' }, h('h3', {}, 'Records'), h('ul', { class: 'mdh-records' }, records.map(record => h('li', {},
      record.href ? h('a', { href: record.href }, record.label) : h('span', {}, record.label),
      record.status ? chip(record.status) : null,
      record.amount == null ? null : h('span', { class: 'mute' }, money(record.amount, currency))))),
    more > 0 ? h('p', { class: 'mute' }, `${plural(more, 'more record')} in the full order.`) : null) : null,
    files.length ? h('div', { class: 'mdh-sub' }, h('h3', {}, 'Files'), h('ul', { class: 'mdh-records' }, files.map(file => h('li', {},
      h('a', { href: tabUrl(`/api/files/${file.id}`) }, file.name),
      file.preview ? h('a', { href: tabUrl(`/api/files/${file.id}?inline=1`), target: '_blank', rel: 'noopener' }, 'Preview') : null)))) : null
  ];
}

function panel(order, stop, life, close, refresh) {
  const word = stop.look ? LOOKS[stop.look].word || LOOKS[stop.look].say : NA;
  return h('section', { id: 'md-panel', class: `mdh-panel is-${stop.look || 'na'}`, 'data-key': 'panel', 'aria-labelledby': 'md-panel-title' },
    h('div', { class: 'mdh-panel-head' },
      h('h2', { id: 'md-panel-title' }, stop.label, h('span', { class: 'mdh-panel-look' }, ` · ${word[0].toUpperCase()}${word.slice(1)}`)),
      h('div', { class: 'acts' }, h('a', { class: 'btn sm', href: href(order, stop.key) }, 'Open the full order'),
        h('button', { type: 'button', class: 'btn sm', onclick: close }, 'Close'))),
    panelBody(order, stop, life, refresh));
}

function feature(order, md, life, refresh, select, close, ctx) {
  const stops = lineStops(order);
  const at = stops[atIndex(order, stops)];
  const headline = order.headline;
  const late = order.days_left != null && order.days_left < 0;
  const open = stops.find(stop => stop.key === md.stop);
  const amount = order.qty == null ? '' : ` · ${quantity(order.qty, order.uom)}`;
  const facts = [['Value', order.value], ['Cost so far', order.cost_so_far], ['Expected margin', order.expected_profit]];
  return h('section', { class: `card mdh-feature tone-${headline?.tone || 'info'}`, 'data-key': 'mdh-feature', 'aria-label': 'Most urgent order' },
    h('div', { class: 'mdh-fhead' },
      h('div', {}, h('h2', { class: 'mdh-title', tabindex: -1 }, order.product || 'Product not available', h('span', {}, amount)),
        h('p', { class: 'mute' }, [order.reference || order.number, nameOf(order.customer), nameOf(order.site) && `${String(nameOf(order.site)).split(' - ').pop()} plant`].filter(Boolean).join(' · '))),
      h('span', { class: `mdh-due${late ? ' late' : ''}` }, dueText(order.days_left, order.due_date, order.closed_at))),
    metroLine(order, { size: 'full', selected: md.stop, onSelect: select, controls: open ? 'md-panel' : null }),
    open ? panel(order, open, life, close, refresh) : null,
    h('div', { class: 'mdh-headline' },
      h('div', {}, h('p', { class: 'mdh-sentence' }, headline?.sentence || (at ? `${at.label}.` : NA)),
        headline?.next ? h('p', { class: 'mdh-next' }, headline.next) : null,
        holderLine(headline) ? h('p', { class: 'mute mdh-holder' }, holderLine(headline)) : null),
      actionButton(headline?.action, refresh, ctx, order)),
    h('dl', { class: 'mdh-money' }, facts.map(([label, value]) => h('div', {}, h('dt', {}, label), h('dd', {}, money(value, order.currency)))),
      h('a', { class: 'mdh-open', href: href(order, md.stop || order.at) }, 'Open the full order')));
}

function others(list, select) {
  return h('section', { class: 'card mdh-others', 'data-key': 'mdh-others', 'aria-labelledby': 'mdh-others-title' },
    h('h2', { id: 'mdh-others-title' }, 'Other open orders', h('a', { href: '#/network' }, 'See all orders')),
    list.length ? h('ul', { class: 'mdh-list' }, list.slice(0, 5).map(order => h('li', { 'data-key': `o-${order.id}` },
      metroLine(order, { size: 'compact', onSelect: key => select(order, key) })))) : empty('This is the only open order.'));
}

async function welcome(create) {
  const closed = await settle(api('/orders/network?closed=1'));
  const last = (closed.data?.orders || []).filter(order => atIndex(order) < 0 && lineStops(order).some(stop => stop.look === 'done'))
    .sort((a, b) => Number(b.id) - Number(a.id))[0];
  return h('section', { class: 'card mdh-welcome', 'data-key': 'mdh-welcome' },
    h('h2', {}, 'No orders are open'), h('p', { class: 'mute' }, 'Start a new order and each step will show here as it happens.'),
    create ? h('button', { type: 'button', class: 'btn pri mdh-big', onclick: create }, 'New order') : null,
    last ? h('div', { class: 'mdh-last' }, h('h3', {}, 'Last finished order'), metroLine(last, { size: 'compact', onSelect: () => { location.hash = href(last); } })) : null);
}

const newOrder = refresh => (resource('sales_orders')?.can.create ? guarded(() => openForm(resource('sales_orders'), null, id => {
  const to = createDestination('sales_orders', id, false);
  if (to) location.hash = to; else refresh();
})) : null);
const top = (summary, create) => h('div', { class: 'mdh-top', 'data-key': 'mdh-top' },
  h('div', {}, h('h1', {}, 'Order progress'), summary),
  create ? h('button', { type: 'button', class: 'btn pri', onclick: create }, 'New order') : null);
const notLoaded = (error, refresh) => (error.status === 403
  ? card(null, empty('Ask an administrator for access to sales orders.'))
  : card(null, empty('Orders could not be loaded. Try again.'), h('button', { type: 'button', class: 'btn', onclick: refresh }, 'Try again')));

export async function orderProgress(ctx) {
  const md = ctx.state.md ||= { orderId: null, stop: null, cache: null, reuse: false };
  const reuse = md.reuse && md.cache;
  md.reuse = false;
  const cache = reuse ? md.cache : (md.cache = {});
  if (!reuse) cache.network = await settle(api('/orders/network'));
  const { network } = cache;
  const refresh = () => ctx.refresh();
  const create = newOrder(refresh);
  if (network.error) return [h('div', { class: 'mdh' }, top(null, create), notLoaded(network.error, refresh))];
  const orders = [...(network.data?.orders || [])].sort(byUrgency);
  if (!orders.length) return [h('div', { class: 'mdh' }, top(h('p', { class: 'mdh-sum' }, 'Nothing is open right now.'), null), await welcome(create))];

  const chosen = orders.find(order => order.id === md.orderId) || orders[0];
  if (chosen.id !== md.orderId) { md.orderId = chosen.id; md.stop = null; }
  const rest = orders.filter(order => order !== chosen);
  if (md.stop && !lineStops(chosen).some(stop => stop.key === md.stop)) md.stop = null;
  let life = null;
  if (md.stop) {
    if (!(reuse && cache.life?.id === chosen.id)) cache.life = { id: chosen.id, ...(await settle(api(`/orders/${chosen.id}/lifecycle`))) };
    life = cache.life;
  }
  const keep = fn => async (...args) => { md.reuse = true; fn(...args); await ctx.refresh(); };
  const select = keep(key => { md.stop = md.stop === key ? null : key; });
  const close = async () => { const key = md.stop; await keep(() => { md.stop = null; })(); document.querySelector(`[data-key="stop-${key}"]`)?.focus({ preventScroll: true }); };
  const promote = async (order, key) => {
    md.orderId = order.id;
    md.stop = key;
    md.reuse = true;
    await ctx.refresh();
    document.querySelector('.mdh-title')?.focus({ preventScroll: true });
  };
  return [h('div', { class: 'mdh', onkeydown: e => { if (e.key === 'Escape' && md.stop && !document.querySelector('dialog[open]')) { e.preventDefault(); close(); } } },
    top(summaryLine(orders), create),
    openFigures(orders),
    feature(chosen, md, life, refresh, select, close, ctx),
    others(rest, promote),
    openCharts(orders, network.data?.stations || []))];
}

/** Orders, third tab: sales and orders in charts. Each chart's total is the number in its report. */
export async function orderCharts(ctx) {
  const network = await settle(api('/orders/network'));
  if (network.error) return [head('Order charts'), notLoaded(network.error, () => ctx.refresh())];
  return [head('Order charts', 'Sales in the last 12 months, and the open orders today.'), glanceSection(await loadGlance(network), network.data?.currency || state.me?.base_currency, null)];
}
