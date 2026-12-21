// Purchase orders on their way, plant by plant, with allocation for those allowed to do it.
import { h, api, attempt, toast, dialog, chip, format, card, empty, tone, nice } from './ui.js';
import { vzStack } from './viz.js';

const act = (order, action, input = {}) =>
  api(`/r/purchase_orders/${order.id}/actions/${action}`, { method: 'POST', body: { version: order.version, input } });

function accept(order, refresh) {
  return attempt(async () => {
    await act(order, 'accept');
    toast(`${order.number} accepted`);
    await refresh();
  });
}

function decline(order, refresh) {
  const reason = h('input', { required: true, maxlength: 300 });
  dialog(`Reject ${order.number}`, h('div', { class: 'form' }, h('label', { class: 'fld' }, 'Why can this plant not take it?', reason)), async () => {
    await act(order, 'decline', { reason: reason.value });
    toast(`${order.number} sent back`);
    await refresh();
  }, 'Reject');
}

function allocate(order, sites, refresh) {
  // The current plant can be chosen until it has been asked.
  const asked = ['pending', 'accepted'].includes(order.allocation);
  const site = h('select', { name: 'site_id', required: true },
    h('option', { value: '' }, 'Choose…'), sites.filter(x => !asked || x.id !== order.site_id).map(x => h('option', { value: x.id }, x.name)));
  dialog(`Allocate ${order.number}`, h('div', { class: 'form' },
    h('p', { class: 'mute' }, `Now at ${order.site}. The plant manager there is asked to accept it.`),
    h('label', { class: 'fld' }, 'Plant', site)), async () => {
    await act(order, 'allocate', { site_id: site.value });
    toast(`${order.number} allocated`);
    await refresh();
  }, 'Allocate to plant');
}

const row = (o, sites, refresh) => h('div', { class: 'po', 'data-key': `po-${o.id}` },
  h('div', {}, h('a', { href: `#/r/purchase_orders/${o.id}` }, o.number), h('small', {}, o.items ? `${o.supplier} · ${o.items}` : o.supplier)),
  h('div', {}, h('b', {}, format(o.total, 'money')), h('small', {}, o.expected_date ? `Expected ${format(o.expected_date, 'date')}` : 'No date given')),
  h('div', { class: 'acts' }, chip(o.status),
    o.allocation ? h('span', { class: `chip ${tone(o.allocation)}` }, `Plant: ${nice(o.allocation)}`) : null),
  h('div', { class: 'acts' },
    o.canAnswer ? [h('button', { class: 'btn sm go', onclick: () => accept(o, refresh) }, 'Accept'), h('button', { class: 'btn sm', onclick: () => decline(o, refresh) }, 'Reject')] : null,
    o.canAllocate && sites.length > 1 ? h('button', { class: 'btn sm', onclick: () => allocate(o, sites, refresh) }, 'Allocate to plant') : null));

/** Orders for one plant. `sites` is every plant, for allocation. */
export function incomingOrders(orders, sites, siteId, refresh) {
  const mine = orders.filter(o => o.site_id === siteId);
  const site = sites.find(x => x.id === siteId);
  return card(`Incoming purchase orders${site ? ` · ${site.name}` : ''}`,
    mine.length ? h('div', {},
      h('div', { class: 'po-sum' }, h('b', {}, `${mine.length} on the way`), h('span', { class: 'mute' }, `${format(mine.reduce((a, o) => a + (Number(o.total) || 0), 0), 'money')} in all`)),
      vzStack(Object.entries(Object.groupBy(mine, o => o.status)).map(([k, v]) => ({ label: k, value: v.length }))),
      h('div', { class: 'po-list' }, mine.map(o => row(o, sites, refresh)))) : empty('Nothing on the way to this plant.'));
}
