// All orders as compact lines, with a search and three filters: needs me, late and finished.
import { h, api, card, empty, head, notice, pills, resource } from './ui.js';
import { atIndex, byUrgency, lineStops, metroLine } from './metro.js';
import { raiseMenu } from './order.js';
import { openForm } from './fields.js';
import { historyCharts } from './order-figures.js';

const name = value => typeof value === 'object' && value ? value.name || value.label : value;
const searchable = order => [order.number, order.reference, name(order.customer), order.product].filter(Boolean).join(' ').toLowerCase();
const finished = order => atIndex(order) < 0 && lineStops(order).every(stop => ['done', 'not_needed'].includes(stop.look));
const FILTERS = [['all', 'Open'], ['finished', 'Closed'], ['needs', 'Needs me'], ['late', 'Late']];
const KEEP = { all: order => !finished(order), needs: order => order.needs_me && !finished(order), late: order => order.days_left != null && order.days_left < 0 && !finished(order), finished };
const canNewOrder = () => resource('sales_orders')?.can.create;
const newOrder = ctx => canNewOrder() ? openForm(resource('sales_orders'), null) : raiseMenu(ctx);
const href = (order, key) => `#/order/${order.id}${key ? '?at=' + encodeURIComponent(key) : ''}`;

export function homeOrderFilter() {
  return pills([['all', 'Open'], ['finished', 'Closed']], 'all', key => {
    if (key === 'finished') location.hash = '#/network?closed=1';
  });
}

export async function networkPage(ctx) {
  const filter = ctx.state.filter ||= ctx.query.get('closed') === '1' ? 'finished' : 'all';
  let data, every;
  try {
    data = await api(filter === 'finished' ? '/orders/network?closed=1' : '/orders/network');
    // The charts are about every order so far, open and finished; without them the list still shows.
    every = filter === 'finished' ? data : await api('/orders/network?closed=1').catch(() => null);
  } catch (e) {
    if (e.status === 403) return notice('Orders', 'Ask an administrator for access to sales orders.');
    return [head('Orders'), card(null, empty('The orders could not be loaded. Try again.'), h('button', { type: 'button', class: 'btn', onclick: ctx.refresh }, 'Try again'))];
  }
  const search = ctx.state.search || '';
  const orders = [...(data.orders || [])].sort(byUrgency);
  const counts = Object.fromEntries(FILTERS.map(([key]) => [key, orders.filter(KEEP[key]).length]));
  const shown = orders.filter(KEEP[filter]);
  // Closed orders read newest first.
  if (filter === 'finished') shown.sort((a, b) => String(b.closed_at || '').localeCompare(String(a.closed_at || '')) || b.id - a.id);
  const match = order => searchable(order).includes(search.trim().toLowerCase());
  return h('section', { class: 'order-network' },
    head('Orders', `${counts.all} open · ${counts.needs} need you · ${counts.late} late`, h('button', { type: 'button', class: 'btn', onclick: () => newOrder(ctx) }, canNewOrder() ? 'New order' : 'Raise')),
    h('div', { class: 'network-filters' },
      h('label', { class: 'fld' }, 'Search orders', h('input', {
        type: 'search', value: search, placeholder: 'Number, customer or product',
        oninput(e) {
          ctx.state.search = e.target.value;
          const view = e.target.closest('.order-network');
          let n = 0;
          for (const row of view.querySelectorAll('[data-order-search]')) {
            row.hidden = !row.dataset.orderSearch.includes(e.target.value.trim().toLowerCase());
            if (!row.hidden) n++;
          }
          view.querySelector('.network-no-match').hidden = n > 0;
        }
      })),
      pills(FILTERS.map(([key, label]) => [key, key === 'finished' && filter !== key ? label : `${label} · ${counts[key]}`]), filter, key => { ctx.state.filter = key; history.replaceState(history.state, '', key === 'finished' ? '#/network?closed=1' : '#/network'); ctx.refresh(); })),
    shown.length ? h('ul', { class: 'network-lines' }, shown.map(order => h('li', { 'data-key': order.id, 'data-order-search': searchable(order), hidden: !match(order) },
      metroLine(order, { size: 'compact', onSelect: key => { location.hash = href(order, key); } })))) : empty(filter === 'finished' ? 'No order has finished yet.' : 'No orders match this filter.'),
    h('p', { class: 'mute empty-state network-no-match', hidden: !shown.length || shown.some(match) }, 'No orders match this search. Try a different number, customer or product.'),
    every?.orders?.length ? h('h2', { class: 'of-title' }, 'All orders in figures') : null, every?.orders ? historyCharts(every.orders) : null);
}
