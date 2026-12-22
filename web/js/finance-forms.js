// The finance dialogs and the Create menu. Imported at start by nav.js and app.js: nothing here may throw on load,
// and the larger dialogs are loaded only when they are opened.
import { h, api, state, resource, popover, registerCommand, attempt, dialog, toast, format, tabUrl } from './ui.js';
import { icon, plain } from './finance-kit.js';
import { field, fact, section, tagToggles, choice } from './finance-form-kit.js';

const mayFinance = () => Boolean(state.me?.can?.finance);
const mayOrder = () => Boolean(resource('sales_orders')?.can?.create);

export const addExpense = opts => attempt(async () => (await import('./finance-expense.js')).addExpense(opts));
export const recordPayment = opts => attempt(async () => (await import('./finance-payment.js')).recordPayment(opts));

/* ---------- the Create menu ---------- */

const ENTRIES = [
  { key: 'expense', label: 'Expense', line: 'Something you spent money on', icon: 'expense', run: () => addExpense() },
  { key: 'estimates', label: 'Estimate', line: 'A price offer for a customer', icon: 'estimate', finance: true },
  { key: 'invoices', label: 'Invoice', line: 'Bill hours, a bonus or a recharge', icon: 'invoice', finance: true },
  { key: 'income', label: 'Income', line: 'Money received that is not an invoice', icon: 'income', finance: true },
  { key: 'payments', label: 'Payment', line: 'Money paid or received on an invoice', icon: 'payment', finance: true },
  { key: 'recurring', label: 'Recurring expense', line: 'Repeats every week, month or quarter', icon: 'recurring', finance: true },
  { key: 'hours', label: 'Billable hours', line: 'Time to charge to a customer', icon: 'hours', finance: true },
  { key: 'order', label: 'Order', line: 'A new customer order', icon: 'box', show: mayOrder, run: () => { location.hash = '#/order/new'; } }
];
const shown = entry => (entry.finance ? mayFinance() : true) && (entry.show ? entry.show() : true);
const act = entry => (entry.run || (() => addRecord(entry.key)))();

export function createMenu(anchor) {
  const entries = ENTRIES.filter(shown);
  let pop;
  const close = () => { pop?.remove(); anchor?.focus?.(); };
  const items = entries.map(entry => h('button', { type: 'button', role: 'menuitem', class: 'ff-menu-item', onclick: () => { pop.remove(); act(entry); } },
    icon(entry.icon, 18), h('span', {}, h('b', {}, entry.label), h('small', {}, entry.line))));
  const list = h('div', { class: 'ff-menu', role: 'menu', 'aria-label': 'Create', onkeydown: e => {
    const at = items.indexOf(document.activeElement);
    const go = n => { e.preventDefault(); items[(n + items.length) % items.length]?.focus(); };
    if (e.key === 'Escape') { e.preventDefault(); close(); } else if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at < 0 ? -1 : at - 1); else if (e.key === 'Home') go(0); else if (e.key === 'End') go(items.length - 1);
    else if (e.key === 'Tab') pop.remove();
  } }, items);
  pop = popover(anchor, list);
  pop.classList.add('ff-pop');
  anchor?.setAttribute?.('aria-expanded', 'true');
  new MutationObserver((_, o) => { if (!pop.isConnected) { anchor?.setAttribute?.('aria-expanded', 'false'); o.disconnect(); } }).observe(document.body, { childList: true });
  items[0]?.focus();
  return pop;
}

try {
  for (const entry of ENTRIES) registerCommand({ label: `New ${entry.label.toLowerCase()}`, show: () => shown(entry), run: () => act(entry) });
} catch { /* the search box simply lacks these entries */ }

/* ---------- add a record of any kind ---------- */

const PAGES = { estimates: 'quotations', income: 'incomes', recurring: 'recurring_items', hours: 'time_entries' };
const INVOICE_KINDS = [['hours', 'Billable hours', 'Charge the hours waiting to be billed'], ['bonus', 'Employee bonus', 'A bonus paid out to an employee'],
  ['expense', 'Recharged expense', 'Pass a cost on to a customer'], ['other', 'Service', 'Any other service you sell']];

export function addRecord(kind, done) {
  const after = out => (done ? done(out?.id ?? out) : (location.hash = `#/accounting/${kind}`));
  if (kind === 'expenses') return addExpense({ done: after });
  if (kind === 'payments') return recordPayment({ done: after });
  if (kind === 'invoices') return chooseInvoice(after);
  return openRecord(PAGES[kind] || kind, kind, after);
}

function openRecord(key, kind, after, prefill) {
  const r = resource(key);
  if (!r) return toast('You cannot add this here', true);
  return attempt(async () => (await import('./fields.js')).openForm(r, null, id => after(id), prefill));
}

function chooseInvoice(after) {
  let picked = 'hours';
  const options = choice('ff-invoice', INVOICE_KINDS, picked, v => { picked = v; });
  const body = h('div', { class: 'ff' }, options, h('p', { class: 'ff-foot' }, 'Invoices for orders are made automatically when the goods are dispatched.'));
  const d = dialog('New invoice', body, async () => {
    d.addEventListener('close', () => (picked === 'hours' ? billHours(after) : openRecord('service_invoices', 'invoices', after, { type: picked })), { once: true });
  }, 'Continue');
  d.classList.add('ff-dialog', 'ff-narrow');
}

/* ---------- tags ---------- */

const COLOURS = ['blue', 'green', 'amber', 'red', 'violet', 'pink', 'teal', 'grey'];

export function editTags(row, done) {
  return attempt(async () => {
    const { tags } = await api('/finance/payment-options');
    const toggles = tagToggles(tags || [], (row.tags || []).map(t => t.id));
    const name = h('input', { name: 'new-tag', maxlength: 40, placeholder: 'New tag', 'aria-label': 'New tag' });
    const colour = h('select', { 'aria-label': 'Colour' }, COLOURS.map(c => h('option', { value: c }, c.replace(/^./, x => x.toUpperCase()))));
    const create = h('button', { type: 'button', class: 'btn sm', onclick: () => attempt(async () => {
      if (!name.value.trim()) return;
      const out = await api('/r/tags', { method: 'POST', body: { name: name.value.trim(), color: colour.value } });
      toggles.add({ id: out.id, name: name.value.trim(), color: colour.value });
      name.value = '';
    }) }, 'Add tag');
    const canMake = resource('tags')?.can?.create;
    const body = h('div', { class: 'ff' }, h('p', { class: 'ff-lead' }, plain(row.number)), toggles,
      canMake ? h('div', { class: 'ff-newtag' }, name, colour, create) : null);
    dialog('Tags', body, async () => {
      await api(`/finance/tags/${row.entity}/${row.id}`, { method: 'PUT', body: { tags: toggles.read() } });
      toast('Tags saved');
      done?.();
    }).classList.add('ff-dialog', 'ff-narrow');
  });
}

/* ---------- bill the hours waiting ---------- */

export function billHours(done, customerId) {
  return attempt(async () => {
    const { rows } = await api('/finance/accounting/hours');
    const byCustomer = new Map();
    for (const r of rows.filter(r => r.status === 'open' && r.contact)) {
      const g = byCustomer.get(r.contact.id) || { id: r.contact.id, name: r.contact.name, hours: 0, value: 0, rows: [] };
      byCustomer.set(r.contact.id, { ...g, hours: g.hours + r.hours, value: g.value + r.value, rows: [...g.rows, r] });
    }
    const groups = [...byCustomer.values()];
    if (!groups.length) return toast('No hours are waiting to be billed');
    let chosen = byCustomer.get(Number(customerId)) || groups[0];
    const detail = h('div', { class: 'ff-bill' });
    const select = h('select', { name: 'customer', onchange: e => { chosen = byCustomer.get(Number(e.target.value)); draw(); } },
      groups.map(g => h('option', { value: g.id, selected: g.id === chosen.id }, document.createTextNode(g.name))));
    const draw = () => detail.replaceChildren(
      h('div', { class: 'ff-total' }, h('span', {}, 'Will be billed'), h('b', {}, format(chosen.value, 'money')), h('small', {}, [chosen.hours, ' ', 'hours'])),
      h('ul', { class: 'ff-lines' }, chosen.rows.map(r => h('li', {}, h('span', {}, plain(r.number), h('small', {}, [r.date, ' · ', plain(r.employee), ' · ', r.hours, ' ', 'h'])), h('b', {}, format(r.value, 'money'))))));
    draw();
    dialog('Bill hours', h('div', { class: 'ff' }, section('Customer', field('Customer with hours to bill', select, { wide: true })), detail), async () => {
      const out = await api('/finance/bill-hours', { method: 'POST', body: { customer_id: chosen.id } });
      toast(`Invoice ${out.number} created`);
      if (done) done(out); else if (out.goto) location.hash = out.goto;
    }, 'Create invoice').classList.add('ff-dialog');
  });
}

/* ---------- review an expense ---------- */

export function reviewExpense(row, done) {
  return attempt(async () => {
    const files = await api(`/documents/expenses/${row.id}`).catch(() => []);
    const note = h('textarea', { name: 'note', rows: 3, autofocus: true, placeholder: 'A note for the person who spent it. Needed to reject.' });
    const error = h('p', { class: 'error', hidden: true });
    const facts = h('div', { class: 'ff-facts' }, [
      fact('Spent by', plain(row.employee || row.added_by)), fact('Category', plain(row.category)), fact('Date', format(row.date, 'date')),
      fact('Order', row.order_number ? h('a', { href: `#/order/${row.order_id}` }, plain(row.order_number)) : 'General'), fact('Step', plain(row.stage_label)),
      fact('Tax', row.tax ? format(row.tax, 'money') : 'None'), fact('Paid with', row.paid_from === 'own_money' ? 'Own money' : 'Company money'),
      fact('Notes', plain(row.notes), { wide: true })]);
    const receipts = files.length ? h('ul', { class: 'ff-files' }, files.map(f => h('li', {}, h('a', { href: tabUrl(`/api/files/${f.id}?inline=1`), target: '_blank', rel: 'noopener' }, icon('receipt', 15), plain(f.name))))) : h('p', { class: 'mute' }, 'No receipt attached.');
    const decide = decision => async () => {
      if (decision === 'rejected' && !note.value.trim()) { error.textContent = 'Write a note to reject an expense'; error.hidden = false; note.focus(); return; }
      await attempt(async () => {
        await api(`/finance/expenses/${row.id}/review`, { method: 'POST', body: { decision, note: note.value.trim() } });
        toast(decision === 'approved' ? 'Expense approved' : 'Expense rejected');
        d.close(); done?.();
      });
    };
    const content = h('div', { class: 'ff' },
      h('div', { class: 'ff-hero' }, h('div', {}, h('small', {}, plain(row.number)), h('h3', {}, plain(row.description))), h('b', { class: 'ff-big' }, format(row.amount ?? row.value, 'money'))),
      facts, section('Receipt', h('div', { class: 'wide' }, receipts)), section('Your decision', field('Note', note, { wide: true })), error);
    const d = dialog('Review expense', content, null);
    d.classList.add('ff-dialog');
    d.querySelector('.acts').append(h('button', { type: 'button', class: 'btn danger', onclick: decide('rejected') }, 'Reject'), h('button', { type: 'button', class: 'btn pri', onclick: decide('approved') }, 'Approve'));
  });
}
