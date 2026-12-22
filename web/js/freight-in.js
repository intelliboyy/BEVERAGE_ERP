// Freight that brings bought goods to the plant: the plant manager estimates and approves it, Finance deducts it later with the carrier's real amount.
import { h, api, attempt, chip, dialog, format, moneyInput, shownCurrency, toast } from './ui.js';
import { icon, plain, statusChip } from './finance-kit.js';
import { unitWord } from './units.js';
import { brief, exact, fold, ledger, some } from './money-parts.js';
import { t } from './i18n.js';

/* The VAT rate the server uses for freight; the approval form gets it from the server itself. */
const VAT_RATE = 16;
const cents = value => Math.round(value * 100) / 100;
const vatOf = (net, on, rate = VAT_RATE) => (on ? cents(net * rate / 100) : 0);

function amountField(label, value, onChange) {
  const input = moneyInput(value);
  input.setAttribute('aria-label', `${t(label)}, ${shownCurrency()}`);
  input.min = '0';
  input.required = true;
  input.addEventListener('input', onChange);
  return input;
}
const field = (label, control, hint = null) => h('label', { class: 'fld' }, h('span', {}, label), control, hint ? h('small', { class: 'mute' }, hint) : null);
const tick = (label, on, onChange) => { const input = h('input', { type: 'checkbox', checked: on, onchange: onChange }); return { input, node: h('label', { class: 'mf-tick' }, input, h('span', {}, label)) }; };

/** Freight + VAT = total, redrawn at each key. */
const totalBlocks = (net, tax, label) => h('ol', { class: 'mf-blocks is-small' },
  [['Freight', net, 'charge', null], ['VAT', tax, 'tax', '+'], [label, net + tax, 'total', '=']].map(([name, amount, kind, sign]) => h('li', { class: `mf-block is-${kind}` }, sign ? h('span', { class: 'mf-sign', 'aria-hidden': 'true' }, sign) : null,
    h('div', { class: 'mf-amount' }, h('span', { class: 'mf-label' }, kind === 'total' ? null : h('i', { 'aria-hidden': 'true' }), name), h('b', { title: exact(amount) }, exact(amount))))));

const partRows = (parts, top) => h('ul', { class: 'mf-parts' }, parts.map(part => h('li', {}, h('span', {}, part.label, part.how ? h('small', { class: 'mute' }, plain(part.how)) : null),
  h('span', { class: 'mf-rail', 'aria-hidden': 'true' }, h('i', { class: 'is-charge', style: `width:${top ? Math.abs(part.amount) / top * 100 : 0}%` })), h('b', {}, exact(part.amount)))));
const costParts = parts => partRows(parts, Math.max(0, ...parts.map(part => Math.abs(part.amount))));

/* ---------- the plant estimates and approves ---------- */

const goodsList = goods => (goods.length ? h('ul', { class: 'mf-goods' }, goods.map(item => h('li', {}, icon('box', 15),
  h('span', {}, h('b', {}, plain(item.item)), h('small', { class: 'mute' }, plain(item.request), ' · ', format(item.qty, 'number'), ' ', unitWord(item.uom, item.qty), item.supplier ? [' · ', plain(item.supplier)] : null)), chip(item.status))))
  : h('p', { class: 'mute' }, 'No materials are requested for this order yet. You can still estimate the freight.'));

export const approveFreight = ({ order, done } = {}) => attempt(async () => {
  const path = `/orders/${order.id}/inbound-freight`;
  let quote = await api(path), changed = false;
  const calculated = h('div', { class: 'mf-calc', 'aria-live': 'polite' }), total = h('div', { 'aria-live': 'polite' }), amountSlot = h('div', {});
  const supplier = h('select', { value: String(quote.supplier_id ?? ''), onchange: () => recalculate() }, h('option', { value: '' }, 'Choose a supplier'), quote.suppliers.map(row => h('option', { value: String(row.id) }, plain([row.name, row.city].filter(Boolean).join(', ')))));
  const weight = h('input', { type: 'number', min: 0, step: 'any', value: quote.kg || '', onchange: () => recalculate() });
  const vat = tick(['VAT', ` ${quote.vat_rate}%`], true, () => showTotal());
  const note = h('textarea', { rows: 2, maxlength: 500 });
  let input;
  const net = () => Number(input.readBase()) || 0;
  const showTotal = () => total.replaceChildren(totalBlocks(net(), vatOf(net(), vat.input.checked, quote.vat_rate), 'Finance deducts later'));
  const setAmount = value => { changed = false; input = amountField('Freight before VAT', value, () => { changed = true; showCalculated(); showTotal(); }); amountSlot.replaceChildren(input); showTotal(); };
  function showCalculated() {
    calculated.replaceChildren(...(quote.breakdown.length ? [h('p', { class: 'mf-calc-head' }, h('span', {}, 'Calculated from distance and weight'), h('b', {}, exact(quote.amount))), costParts(quote.breakdown),
      changed && cents(net()) !== quote.amount ? h('button', { type: 'button', class: 'btn sm', onclick: () => { setAmount(quote.amount); showCalculated(); } }, 'Use the calculated amount') : null].filter(Boolean)
      : [h('p', { class: 'mute' }, 'Choose a supplier and a weight to see a calculated cost, or type the amount yourself.')]));
  }
  const recalculate = () => attempt(async () => {
    const asked = new URLSearchParams({ supplier_id: supplier.value, kg: weight.value });
    quote = await api(`${path}?${asked}`);
    if (!changed) setAmount(quote.amount);
    showCalculated();
    showTotal();
  });
  setAmount(quote.amount);
  showCalculated();
  /* A changed amount keeps the calculation and adds the difference, so Finance sees why the total is not the calculated one. */
  const breakdown = () => { const gap = cents(net() - (quote.amount || 0)); return quote.breakdown.length && some(gap) ? [...quote.breakdown, { label: 'Changed by the plant', amount: gap, how: '' }] : quote.breakdown; };
  dialog('Estimate and approve freight', h('div', { class: 'mf-form' },
    h('p', { class: 'mf-lead' }, icon('check', 16), h('span', {}, h('b', {}, 'You approve this yourself.'), ' ', 'Finance deducts it later.')),
    h('section', {}, h('h3', {}, 'Goods for this order'), goodsList(quote.goods)),
    h('div', { class: 'mf-fields' }, field('Comes from', supplier), field('Weight in kg', weight)), calculated,
    h('div', { class: 'mf-fields' }, field('Freight before VAT', amountSlot, 'You can change this amount.'), vat.node),
    field('Note for Finance (optional)', note), total), async () => {
    const saved = await api(path, { method: 'POST', body: { amount: net() || null, vat: vat.input.checked, supplier_id: Number(supplier.value) || null, note: note.value.trim(), breakdown: breakdown() } });
    toast('Freight approved. Finance will deduct it later.');
    done?.(saved);
  }, 'Approve freight');
});

/* ---------- Finance deducts ---------- */

/** `row` comes from the freight list (net, value) or from an order (amount, tax). */
const estimateOf = row => { const net = row.net ?? row.amount; return { net, tax: row.tax || 0, total: row.estimate ?? net + (row.tax || 0) }; };

function difference(total, estimate) {
  const gap = cents(total - estimate), top = Math.max(total, estimate, 1);
  const line = (label, amount, kind) => h('li', {}, h('span', {}, label), h('span', { class: 'mf-rail', 'aria-hidden': 'true' }, h('i', { class: kind, style: `width:${amount / top * 100}%` })), h('b', {}, exact(amount)));
  return h('div', { class: 'mf-difference' }, h('ol', { class: 'mf-track' }, line('Plant estimate', estimate, 'is-planned'), line('To deduct', total, 'is-paid')),
    h('p', { class: gap > 0 ? 'is-more' : null }, some(gap) ? [h('b', {}, exact(Math.abs(gap))), ' ', gap > 0 ? 'more than the plant estimated' : 'less than the plant estimated'] : 'The same as the plant estimated'));
}

export function deductFreight(row, done) {
  const estimate = estimateOf(row), total = h('div', { 'aria-live': 'polite' });
  const vat = tick(['VAT', ` ${VAT_RATE}%`], estimate.tax > 0, () => show());
  const input = amountField('Real amount before VAT', estimate.net, () => show());
  const net = () => Number(input.readBase()) || 0;
  const show = () => { const tax = vatOf(net(), vat.input.checked); total.replaceChildren(totalBlocks(net(), tax, 'Leaves the account'), difference(net() + tax, estimate.total)); };
  show();
  return dialog('Deduct freight', h('div', { class: 'mf-form' },
    h('p', { class: 'mf-lead' }, icon('truck', 16), h('span', {}, h('b', {}, plain(row.number)), row.supplier ? [' · ', plain(row.supplier)] : null, row.order_number ? [' · ', plain(row.order_number)] : null)),
    h('section', {}, h('h3', {}, 'Approved by the plant'), row.breakdown?.length ? costParts(row.breakdown) : null, ledger([{ label: 'Freight', amount: estimate.net, kind: 'charge' }, { label: 'VAT', amount: estimate.tax, kind: 'tax' }, { label: 'Estimate', amount: estimate.total, strong: true }]),
      row.notes ? h('p', { class: 'mute' }, plain(row.notes)) : null),
    h('div', { class: 'mf-fields' }, field('Real amount before VAT', input, 'What the carrier charged.'), vat.node), total), async () => {
    if (!(net() > 0)) throw new Error(t('Enter the amount the carrier charged'));
    const saved = await api(`/finance/freight/${row.id}/deduct`, { method: 'POST', body: { amount: cents(net()), vat: vat.input.checked } });
    toast('Freight deducted');
    done?.(saved);
  }, 'Deduct');
}

/* ---------- freight on the order ---------- */

export const isFreight = row => row.kind === 'inbound_freight';
const FREIGHT_WORD = { to_deduct: 'Approved, to be deducted', deducted: 'Deducted by Finance' };
/** What an expense says about itself: freight waits for its deduction, everything else for a review. */
export const expenseState = row => (row.status === 'cancelled' ? 'cancelled' : isFreight(row) ? (row.status === 'paid' ? 'deducted' : 'to_deduct') : row.review);

const withdraw = (row, done) => dialog('Withdraw this freight?', h('p', {}, 'The approval is taken back and Finance no longer deducts it.'), async () => {
  await api(`/finance/freight/${row.id}/cancel`, { method: 'POST', body: {} });
  toast('Freight withdrawn');
  done?.();
}, 'Withdraw');

export function freightRow(ctx, money, row, where = 'phase') {
  const state = expenseState(row), done = () => ctx.refresh(), gap = row.estimate == null ? 0 : row.amount + row.tax - row.estimate;
  return h('li', { class: 'mf-freight', 'data-key': `freight-${row.id}` }, h('span', { class: 'mf-badge' }, icon('truck', 17)),
    h('div', { class: 'mf-row-main' }, h('b', {}, 'Procurement freight'), h('small', { class: 'mute' }, [row.number, row.supplier].filter(Boolean).map((text, i) => [i ? ' · ' : null, plain(text)]), row.added_by ? [' · ', 'approved by', ' ', plain(row.added_by)] : null)),
    statusChip(state, FREIGHT_WORD), h('b', { class: 'mf-row-amount', title: exact(row.amount + row.tax) }, exact(row.amount + row.tax), row.tax ? h('small', { class: 'mute' }, 'with VAT') : null),
    state === 'to_deduct' && (money.can_freight || money.can_deduct) ? h('div', { class: 'mf-row-acts' },
      money.can_deduct ? h('button', { type: 'button', class: 'btn sm pri', onclick: () => deductFreight(row, done) }, 'Deduct') : null,
      money.can_freight ? h('button', { type: 'button', class: 'btn sm', onclick: () => withdraw(row, done) }, 'Withdraw') : null) : null,
    state === 'deducted' && some(gap) ? h('p', { class: 'mf-row-note mute' }, 'Plant estimate', ' ', h('b', {}, brief(row.estimate)), ' · ', h('b', {}, brief(Math.abs(gap))), ' ', gap > 0 ? 'more was deducted' : 'less was deducted') : null,
    row.notes ? h('p', { class: 'mf-row-note mute' }, plain(row.notes)) : null,
    row.breakdown?.length ? fold(ctx, `freight-${where}-${row.id}`, 'How the freight was estimated', costParts(row.breakdown)) : null);
}
