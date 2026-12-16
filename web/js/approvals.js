// Requests waiting for the signed-in person, and the history of their own.
import { h, api, attempt, toast, table, head, card } from './ui.js';

const COLUMNS = [
  { key: 'title', label: 'Request', render: a => h('a', { href: `#/r/${a.entity}/${a.entity_id}` }, a.title) },
  { key: 'requester', label: 'Requested by' },
  { key: 'amount', label: 'Amount', type: 'money' },
  { key: 'status', label: 'Status' }
];

export async function approvals(ctx) {
  const d = await api('/approvals');
  const decide = (a, decision) => attempt(async () => {
    const note = decision === 'rejected' ? prompt('Reason for rejection') : null;
    if (decision === 'rejected' && note === null) return;
    await api(`/approvals/${a.id}`, { method: 'POST', body: { decision, note } });
    toast(`${a.title}: ${decision}`);
    await ctx.refresh();
  });
  const buttons = a => h('div', { class: 'acts' },
    h('button', { class: 'btn sm pri', onclick: () => decide(a, 'approved') }, 'Approve'),
    h('button', { class: 'btn sm danger', onclick: () => decide(a, 'rejected') }, 'Reject'));
  return [head('Approvals'), h('div', { class: 'stack-v' },
    card('Waiting for you', table([...COLUMNS, { key: 'x', label: '', render: buttons }], d.toDecide)),
    card('Your requests and decisions', table([...COLUMNS, { key: 'decider', label: 'Decided by' }, { key: 'note', label: 'Note' }], d.mine)))];
}
