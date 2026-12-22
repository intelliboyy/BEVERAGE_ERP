// The "Record payment" dialog: pick an open invoice or bill, and say how much was paid.
import { h, api, dialog, toast, moneyInput, format } from './ui.js';
import { plain, statusChip } from './finance-kit.js';
import { field, section, fact, searchBox, tagToggles, gate, today, currencyCode } from './finance-form-kit.js';

const label = r => r.number;
const sub = r => [`${format(r.due, 'money')} due`, r.direction === 'in' ? 'Money in' : 'Money out', r.contact?.name].join(' · ');

export async function recordPayment({ entity, id, done } = {}) {
  const options = await api('/finance/payment-options');
  const open = options.open || [];
  if (!open.length) return nothingOpen();
  const rows = open.map(r => ({ ...r, id: `${r.entity}:${r.id}`, label: label(r), sub: sub(r) }));
  let current = rows.find(r => r.entity === entity && r.id === `${entity}:${id}`) || null;

  const invoice = searchBox('Invoice', rows, { value: current?.id || '', placeholder: 'Search by number or customer', onPick: r => { current = r.row || null; show(); } });
  const info = h('div', { class: 'ff-facts' });
  const amount = moneyInput(current?.due ?? null);
  amount.min = '0'; amount.required = true;
  const remains = h('small', { class: 'ff-hint', 'aria-live': 'polite' });
  const date = h('input', { type: 'date', name: 'date', value: options.today || today(), required: true });
  const method = h('select', { name: 'method' }, (options.methods || []).map(m => h('option', { value: m }, m.replace(/^./, c => c.toUpperCase()))));
  const reference = h('input', { name: 'reference', maxlength: 80, placeholder: 'Bank or mobile money reference (optional)' });
  const note = h('textarea', { name: 'note', rows: 2, placeholder: 'Optional' });
  const tags = tagToggles(options.tags || []);
  // Compared as typed (in the shown currency) so display rounding never blocks paying the full amount.
  const dueShown = () => Number(moneyInput(current.due).value);
  const over = () => Number(amount.value) > dueShown() + 1e-9;
  const typed = () => (Number(amount.value) >= dueShown() ? current.due : Number(amount.readBase()));

  function show() {
    info.replaceChildren(...(current ? [
      fact('Contact', plain(current.contact?.name)), fact('Order', plain(current.order_number)),
      fact('Direction', current.direction === 'in' ? 'Money coming in' : 'Money going out'), fact('Still due', format(current.due, 'money'))
    ] : [h('p', { class: 'mute' }, 'Choose an invoice to see who it is for.')]));
    if (current) { amount.value = moneyInput(current.due).value; }
    remain();
  }
  function remain() {
    if (!current) return remains.replaceChildren('');
    const left = Math.round((current.due - typed()) * 100) / 100;
    remains.textContent = over() ? 'This is more than what is still due.' : `${format(Math.max(0, left), 'money')} will still be due after this payment.`;
    remains.classList.toggle('ff-bad', over());
  }
  amount.addEventListener('input', remain);

  const content = h('div', { class: 'ff' },
    section('What is being paid', field('Invoice or bill', invoice.node, { wide: true, required: true }), h('div', { class: 'wide' }, info)),
    section('The payment',
      field('Payment date', date, { required: true }), field('Payment method', method),
      field('Amount', h('div', { class: 'ff-amount' }, h('span', { class: 'ff-cur' }, currencyCode()), amount), { required: true, hint: remains }),
      field('Reference', reference), field('Note', note, { wide: true })),
    section('Tags', h('div', { class: 'wide' }, tags)));

  const d = dialog('Record payment', content, async () => {
    if (!current) throw new Error('Choose an invoice first');
    const out = await api('/finance/payments', { method: 'POST', body: {
      entity: current.entity, id: current.id.split(':')[1] * 1, amount: typed(), method: method.value, date: date.value,
      note: note.value.trim() || undefined, reference: reference.value.trim() || undefined, tags: tags.read()
    } });
    toast(out?.warning ? `Payment recorded. ${out.warning}` : 'Payment recorded', Boolean(out?.warning));
    done?.(out);
  }, 'Record payment');
  d.classList.add('ff-dialog');
  gate(d, () => current && typed() > 0 && !over() && date.value);
  show();
  return d;
}

function nothingOpen() {
  return dialog('Record payment', h('div', { class: 'ff' }, h('p', { class: 'ff-empty' }, statusChip('paid'), ' Nothing is waiting for payment right now.')), null);
}
