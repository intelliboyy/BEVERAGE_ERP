// The "Add expense" dialog: open to every role, no approval needed to add; Finance reviews afterwards.
import { h, api, dialog, toast, moneyInput } from './ui.js';
import { field, section, choice, searchBox, gate, today, currencyCode } from './finance-form-kit.js';

const MAX_FILE = 10 * 1024 * 1024;
const TAX = [
  ['deductible', 'Tax deductible', 'Counts against tax'],
  ['not_deductible', 'Not tax deductible', 'Kept out of the tax figures'],
  ['billable', 'Billable to a customer', 'Charged on to a customer']
];
const select = (name, rows, value, blank) => h('select', { name, value: value ?? '' }, blank ? h('option', { value: '' }, blank) : null,
  rows.map(r => h('option', { value: r.id ?? r.key }, r.label ?? r.name ?? `${r.code} ${r.name}`)));

export async function addExpense({ order, stage, done } = {}) {
  const o = await api('/finance/expense-options');
  const orders = (o.orders || []).map(r => ({ id: r.id, label: r.number, sub: r.customer }));
  const customers = (o.customers || []).map(c => ({ id: c.id, label: c.name }));
  const me = (o.employees || []).some(e => e.id === o.me) ? o.me : '';
  let taxType = 'deductible', orderId = order?.id ?? null;

  const kind = choice('ff-tax', TAX, taxType, v => { taxType = v; assignView(); });
  const employee = select('employee', o.employees || [], me);
  const category = select('category', (o.categories || []).map(c => ({ id: c.id, label: `${c.code} · ${c.name}` })), '', 'Choose a category');
  const date = h('input', { type: 'date', name: 'date', value: o.today || today(), max: o.today || today(), required: true });
  const vendor = searchBox('Vendor or merchant', (o.suppliers || []).map(s => ({ id: s.id, label: s.name })), { placeholder: 'Optional. Search suppliers' });
  const amount = moneyInput(null);
  amount.placeholder = `Amount in ${currencyCode()}`; amount.min = '0'; amount.required = true;
  const paid = select('paid_from', [{ id: 'company', label: 'Company money' }, { id: 'own_money', label: 'My own money' }], 'company');
  const purpose = h('input', { name: 'description', maxlength: 160, required: true, placeholder: 'What was it for?' });
  const notes = h('textarea', { name: 'notes', rows: 2, placeholder: 'Anything Finance should know (optional)' });
  const stageSel = select('stage', o.stages || [], stage || (o.stages?.some(s => s.key === 'general') ? 'general' : ''));
  const customer = searchBox('Customer', customers, { placeholder: 'Search customers' });
  const orderPick = searchBox('Order', orders, { placeholder: 'Optional. Search orders', onPick: r => {
    orderId = r.id;
    assignView();
    const match = r.row && customers.find(c => c.label === r.row.sub);
    if (match && !customer.read().id) customer.choose(match, true);
  } });
  const file = h('input', { type: 'file', name: 'receipt', 'aria-label': 'Receipt', accept: '.pdf,.png,.jpg,.jpeg,application/pdf,image/*' });
  const fileNote = h('small', { class: 'field-error', role: 'alert', hidden: true }, 'This file is larger than 10 MB. Choose a smaller one.');
  file.addEventListener('change', () => { fileNote.hidden = !(file.files[0]?.size > MAX_FILE); });

  const orderPart = !order && !orders.length ? null : order
    ? h('div', { class: 'ff-fact wide' }, h('span', {}, 'Order'), h('b', {}, order.number))
    : field('Order', orderPick.node, { hint: 'Leave empty for a general expense' });
  const customerField = field('Customer', customer.node, { required: true });
  const stageField = field('Step of the order', stageSel);
  const assign = section('Assign to', orderPart, stageField, customerField);
  // Only show what applies: a step needs an order, a customer is needed when billing one.
  function assignView() {
    const general = stageSel.querySelector('[value=general]');
    if (general) general.hidden = Boolean(orderId);
    if (orderId && stageSel.value === 'general') stageSel.value = (o.stages || []).find(x => x.key !== 'general')?.key || '';
    stageField.hidden = !orderId;
    customerField.hidden = taxType !== 'billable';
    assign.hidden = !orderPart && customerField.hidden;
  }
  const amountBox = h('div', { class: 'ff-amount' }, h('span', { class: 'ff-cur' }, currencyCode()), amount);

  const content = h('div', { class: 'ff' },
    kind,
    section('The expense',
      field('Employee who spent it', employee), field('Category', category, { required: true }),
      field('Date', date, { required: true }), field('Vendor or merchant', vendor.node),
      field('Amount', amountBox, { required: true, hint: 'Type what was spent. It is shown in your chosen currency.' }), field('Paid with', paid),
      field('Purpose', purpose, { wide: true, required: true }), field('Notes', notes, { wide: true })),
    assign,
    section('Receipt', field('Photo or PDF of the receipt', file, { wide: true, hint: 'Optional. It is attached after the expense is saved.' }), fileNote),
    h('p', { class: 'ff-foot' }, 'No approval needed to add it. Finance reviews it afterwards.'));

  const d = dialog('Add expense', content, async () => {
    const body = {
      amount: amount.readBase(), description: purpose.value.trim(), account_id: Number(category.value), date: date.value, paid_from: paid.value,
      tax_type: taxType, employee_id: employee.value ? Number(employee.value) : undefined, notes: notes.value.trim() || undefined,
      sales_order_id: orderId || undefined, stage: orderId ? stageSel.value || undefined : undefined, supplier_id: vendor.read().id || undefined,
      customer_id: customer.read().id || undefined
    };
    const out = await api('/finance/expenses', { method: 'POST', body });
    if (file.files[0]) {
      try { await api(`/finance/expenses/${out.id}/receipt?name=${encodeURIComponent(file.files[0].name)}`, { method: 'POST', body: file.files[0], raw: true }); }
      catch (e) { toast(`Expense ${out.number} was saved, but the receipt was not attached: ${e.message}`, true); done?.(out); return; }
    }
    toast(`Expense ${out.number} added`);
    done?.(out);
  }, 'Add expense');
  assignView();
  d.classList.add('ff-dialog');
  gate(d, () => Number(amount.readBase()) > 0 && purpose.value.trim() && category.value && date.value && date.value <= (o.today || today())
    && (taxType !== 'billable' || customer.read().id) && !(file.files[0]?.size > MAX_FILE));
  return d;
}
