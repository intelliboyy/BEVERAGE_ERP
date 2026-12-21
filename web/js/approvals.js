import { approvalDialog } from './stage-report.js';
// What waits for the signed-in person, what they raised and who holds it now, and their history.
import { h, api, state, toast, head, card, dialog, format, nice, empty, factsGrid } from './ui.js';
import { recordHref } from './records.js';
import { withUnit } from './units.js';

const who = role => (role ? nice(role).replace(/^./, c => c.toUpperCase()) : null);
const linkOf = a => (a.sales_order_id ? `#/order/${a.sales_order_id}` : recordHref(a.entity, a.entity_id));
const kindOf = a => nice(a.kind || a.entity).replace(/^./, c => c.toUpperCase());

/** Approval rows of one item, oldest first, so the steps read in order. */
const itemsOf = rows => Object.values(Object.groupBy(rows, a => `${a.entity}:${a.entity_id}`))
  .map(stages => stages.sort((a, b) => a.id - b.id));

const pendingOf = stages => stages.findLast(a => a.status === 'pending');

const steps = stages => h('ol', { class: 'stepper' }, stages.map(a => h('li', { class: a.status === 'approved' ? 'done' : a.status === 'pending' ? 'on' : '' }, h('i', {}),
  h('div', {}, h('b', {}, `${who(a.role) || 'Approval'}: ${nice(a.status)}`), h('small', {}, [a.decider, a.note].filter(Boolean).join(' · '))))));

function itemCard(stages, actions) {
  const open = pendingOf(stages);
  const a = open || stages.at(-1);
  return h('article', { class: 'approval-doc', 'data-key': `${a.entity}-${a.entity_id}` },
    h('div', {}, h('a', { href: linkOf(a) }, h('b', {}, a.title)),
      h('small', {}, [kindOf(a), a.sales_order_id ? 'Linked to an order' : null, `Raised by ${a.requester}`, format(a.amount, 'money')].filter(Boolean).join(' · ')),
      open ? h('small', {}, `Now with ${who(open.role)}${open.next_role ? `, then ${who(open.next_role)}` : ''}`) : null),
    steps(stages), actions || null);
}

/** What waits, grouped by the order it belongs to. A budget is decided for the whole order on the order page, where the quotes are. */
function byOrder(groups, orders, render, decideHere) {
  const entries = Object.entries(Object.groupBy(groups, stages => pendingOf(stages)?.sales_order_id ?? stages.at(-1).sales_order_id ?? 'none'));
  return entries.map(([id, items]) => {
    const order = orders.get(Number(id));
    const budget = decideHere && id !== 'none' ? items.filter(stages => stages.at(-1).entity === 'requests') : [];
    const rest = items.filter(stages => !budget.includes(stages));
    const total = budget.reduce((sum, stages) => sum + (pendingOf(stages)?.amount || 0), 0);
    return h('section', { class: 'approval-order', 'data-key': `order-${id}` },
      id === 'none' ? h('h3', {}, 'Not linked to an order') : h('h3', {}, h('a', { href: `#/order/${id}` }, order ? `${order.product} · ${withUnit(order.qty, order.uom, format(order.qty, 'number'))} · ${order.reference || order.number}` : `Order ${id}`),
        order ? h('small', { class: 'mute' }, ` ${typeof order.customer === 'object' ? order.customer?.name : order.customer || ''}`) : null),
      budget.length ? h('article', { class: 'approval-doc', 'data-key': `budget-${id}` },
        h('div', {}, h('b', {}, `Budget for materials: ${budget.length} purchase request${budget.length > 1 ? 's' : ''}`), h('small', {}, `${format(total, 'money')} in total. Quotes are shown on the order before you decide.`)),
        h('div', { class: 'acts' }, h('a', { class: 'btn sm pri', href: `#/order/${id}?at=budget` }, 'Review the quotes and decide'))) : null,
      rest.map(render));
  });
}

export async function approvals(ctx) {
  const d = await api('/approvals');
  const orders = await api('/orders/network').then(net => new Map((net.orders || []).map(order => [order.id, order])), () => new Map());
  const me = state.me.user.id;
  const decide = (a, decision) => {
    approvalDialog(a, decision, async note => {
      await api(`/approvals/${a.id}`, { method: 'POST', body: { decision, note } });
      toast(`${a.title}: ${decision}`);
      await ctx.refresh();
    });
  };
  const buttons = a => h('div', { class: 'acts' },
    h('button', { class: 'btn sm pri', onclick: () => decide(a, 'approved') }, 'Approve'),
    h('button', { class: 'btn sm danger', onclick: () => decide(a, 'rejected') }, 'Reject'));

  const decidable = new Set(d.toDecide.map(a => a.id));
  const all = itemsOf([...d.toDecide, ...d.mine.filter(m => !decidable.has(m.id))]);
  const decideList = all.filter(s => pendingOf(s) && decidable.has(pendingOf(s).id));
  const waiting = all.filter(s => pendingOf(s) && !decidable.has(pendingOf(s).id) && s.some(a => a.requested_by === me || a.submitted_by === me));
  const history = all.filter(s => !pendingOf(s));

  return [head('Approvals'), h('div', { class: 'stack-v' },
    card('You can decide', decideList.length || d.freight?.length ? [decideList.length ? byOrder(decideList, orders, s => itemCard(s, buttons(pendingOf(s))), true) : null, (d.freight || []).map(f => h('article', { class: 'approval-doc', 'data-key': `freight-${f.id}` },
      h('div', {}, h('a', { href: `#/order/${f.order_id}?at=dispatch` }, h('b', {}, 'Freight ', f.number, ' · ', f.order)),
        factsGrid([['Delivery location', f.location], ['Vehicle', f.plate], ['Estimate', f.amount == null ? null : format(f.amount, 'money')], ['Raised by', f.requester]], 'summary-facts')),
      h('div', { class: 'acts' }, h('a', { class: 'btn sm pri', href: `#/order/${f.order_id}?at=dispatch` }, 'Review and decide'))))] : empty('Nothing is waiting for your decision.')),
    card('Raised by you, waiting for someone else', waiting.length ? byOrder(waiting, orders, s => itemCard(s), false) : empty('Nothing you raised is waiting.')),
    card('Decided', history.length ? history.map(s => itemCard(s)) : empty('No approval history yet.')))];
}
