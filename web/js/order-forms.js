import { summaryFold, budgetCoverage } from './stage-report.js';
import { t as translate } from './i18n.js';
import { reasonField } from './reasons.js';
// The forms behind the order page's buttons. Each one shows only what the step needs, keeps what was typed
// when the server refuses, and cannot be sent twice (the shared dialog holds its button while it is sending).
import { h, api, dialog, empty, format, moneyInput, shownCurrency, toast } from './ui.js';
import { withUnit } from './units.js';
import { filePicker, note, receiptControl, say } from './fields.js';

const money = (value, currency) => format(value, 'money', currency);
const amount = value => (value == null ? 'Not available' : money(value));
const number = (value, uom) => withUnit(value, uom, format(value, 'number'));

/** Runs a record action with its current version. */
export async function callAction(entity, id, key, input = {}) {
  const { record } = await api(`/r/${entity}/${id}`);
  return api(`/r/${entity}/${id}/actions/${key}`, { method: 'POST', body: { version: record.version, input } });
}

/** The requests of an order with their quotes, for the quote, budget and decision forms. */
export async function budgetLines(orderId) {
  const life = await api(`/orders/${orderId}/lifecycle`);
  const records = (life.stations.find(station => station.key === 'budget')?.records || []).filter(row => row.entity === 'requests');
  const lines = await Promise.all(records.map(async row => {
    const detail = await api(`/r/requests/${row.id}`);
    return { row, detail, quotes: detail.quotes || [], chosen: (detail.quotes || []).find(quote => quote.chosen) };
  }));
  return { life, lines };
}

const itemName = line => String(line.detail.record.description || line.row.label).replace(/^SO-\d+ - /, '');
const lineAmount = line => (line.chosen ? line.chosen.unit_price * line.row.qty : line.row.amount);

function lineTable(lines, { quotes = false } = {}) {
  const total = lines.reduce((sum, line) => sum + (Number(lineAmount(line)) || 0), 0);
  return h('div', { class: 'table entry' }, h('table', {},
    h('thead', {}, h('tr', {}, ['Material', 'Quantity', 'Supplier', 'Price each', 'Days', 'Amount'].map(label => h('th', {}, label)))),
    h('tbody', {}, lines.map(line => [
      h('tr', { 'data-key': `line-${line.row.id}` }, h('td', { 'data-label': 'Material' }, itemName(line)),
        h('td', { 'data-label': 'Quantity' }, number(line.row.qty, line.row.uom)),
        h('td', { 'data-label': 'Supplier' }, line.chosen?.supplier || 'No quote chosen'),
        h('td', { class: 'num', 'data-label': 'Price each' }, line.chosen ? amount(line.chosen.unit_price) : '–'),
        h('td', { class: 'num', 'data-label': 'Days' }, line.chosen?.lead_days ?? '–'),
        h('td', { class: 'num', 'data-label': 'Amount' }, amount(lineAmount(line)))),
      quotes && line.quotes.length > 1 ? h('tr', { class: 'oj-others' }, h('td', { colspan: 6 }, 'Other quotes: ',
        line.quotes.filter(quote => !quote.chosen).map(quote => `${quote.supplier} ${amount(quote.unit_price)}${quote.lead_days != null ? `, ${quote.lead_days} days` : ''}`).join('; '))) : null
    ])),
    h('tfoot', {}, h('tr', {}, h('td', { colspan: 5 }, 'Total requested'), h('td', { class: 'num' }, h('strong', {}, amount(total)))))));
}

/* ---------- plant: count the stock ---------- */

async function stockCheck(ctx, id) {
  const need = await api(`/orders/${id}/requirements`);
  const rows = [...(need.products || []).map(p => ({ id: p.item_id, name: p.name, uom: p.uom, system: p.free_stock, other: p.other_plant_qty })),
    ...(need.materials || []).map(m => ({ id: m.item_id, name: m.name, uom: m.uom, system: m.usable, other: m.other_plant_qty }))]
    .map(row => ({ ...row, err: note(), input: h('input', { type: 'number', step: 'any', min: 0, inputmode: 'decimal', 'aria-label': `Counted, ${row.name}`, value: row.system })}));
  const remark = reasonField('materials');
  dialog('Count the stock', h('div', {},
    summaryFold(id, 'materials'),
    h('p', { class: 'mute' }, 'Count what is on the shelf for each item. The system quantity is beside it. A difference is corrected in stock and kept on record. What the other plant holds is shown for information; stock is not moved between plants.'),
    h('div', { class: 'table entry' }, h('table', {}, h('thead', {}, h('tr', {}, ['Item', 'System quantity', 'Counted quantity', 'Other plant holds'].map(label => h('th', {}, label)))),
      h('tbody', {}, rows.map(row => h('tr', { 'data-key': `count-${row.id}` }, h('td', { 'data-label': 'Item' }, row.name),
        h('td', { class: 'num', 'data-label': 'System quantity' }, number(row.system, row.uom)),
        h('td', { 'data-label': 'Counted quantity' }, row.input, row.err),
        h('td', { class: 'num', 'data-label': 'Other plant holds' }, row.other == null ? 'Not available' : number(row.other, row.uom))))))),
    h('label', { class: 'fld wide' }, 'Note', remark.node)), async () => {
    let ok = true;
    for (const row of rows) {
      const bad = row.input.value === '' || !Number.isFinite(Number(row.input.value)) || Number(row.input.value) < 0;
      say(row.err, bad ? 'Enter the counted quantity, zero or more.' : '');
      if (bad) ok = false;
    }
    if (!ok) throw new Error('Some counts need attention. They are marked below.');
    const out = await api(`/orders/${id}/stock-check`, { method: 'POST', body: { counts: Object.fromEntries(rows.map(row => [row.id, Number(row.input.value)])), note: remark.read() } });
    toast(out.differences?.length ? `Stock counted. ${out.differences.length} difference corrected.` : 'Stock counted. No differences.');
    await ctx.refresh();
  }, 'Save the count');
}

/* ---------- plant: quotes, then the budget to Finance ---------- */

export async function quoteForm(ctx, request) {
  const detail = await api(`/r/requests/${request.id}`);
  const suppliers = await api('/lookup/suppliers');
  const supplier = h('select', { name: 'supplier_id' }, h('option', { value: '' }, 'Choose…'), suppliers.map(s => h('option', { value: s.id }, s.label)));
  const price = moneyInput('');
  price.name = 'unit_price';
  const days = h('input', { type: 'number', min: 0, name: 'lead_days', inputmode: 'numeric' });
  const remark = reasonField('quote');
  const errors = { supplier: note(), price: note() };
  const file = filePicker('Supplier quotation');
  const history = h('p', { class: 'mute', role: 'status' }, 'Choose a supplier to see what we bought from them before.');
  supplier.addEventListener('change', async () => {
    history.textContent = '';
    if (!supplier.value) return void (history.textContent = translate('Choose a supplier to see what we bought from them before.'));
    try {
      const { rows = [] } = await api(`/r/purchase_orders?f_supplier_id=${supplier.value}&size=3`);
      history.textContent = translate(rows.length ? `Recent orders: ${rows.map(row => `${row.number} on ${format(row.date, 'date')}, ${amount(row.total)}, ${String(row.status).replaceAll('_', ' ')}`).join('; ')}.` : 'We have not ordered from this supplier before.');
    } catch { history.textContent = translate('Purchase history is not available.'); }
  });
  const label = detail.record._labels?.item_id || 'material';
  dialog(`Supplier quote for ${label}`, h('div', {},
    summaryFold(ctx.orderId || detail.record.sales_order_id, 'budget'),
    h('p', { class: 'mute' }, `${number(detail.record.qty)} needed. ${(detail.quotes || []).length ? `${detail.quotes.length} quote${detail.quotes.length > 1 ? 's' : ''} so far.` : 'No quote yet.'}`),
    h('div', { class: 'form' },
      h('label', { class: 'fld' }, 'Supplier *', supplier, errors.supplier), h('label', { class: 'fld' }, 'Price each', ` (${shownCurrency()}) *`, price, errors.price),
      h('label', { class: 'fld' }, 'Delivery (days)', days), h('label', { class: 'fld' }, 'Note', remark.node), file.node),
    history), async () => {
    say(errors.supplier, supplier.value ? '' : 'Supplier is required.');
    say(errors.price, price.readBase() > 0 ? '' : 'Price each must be above zero.');
    if (!supplier.value || !(price.readBase() > 0)) throw new Error('Some fields need attention. They are marked below.');
    if (file.check() === false) throw new Error('Choose a smaller file.');
    await callAction('requests', request.id, 'quote', { supplier_id: Number(supplier.value), unit_price: Number(price.readBase()), lead_days: days.value === '' ? undefined : Number(days.value), note: remark.read() });
    await file.send('requests', request.id);
    toast('Quote saved');
    await ctx.refresh();
  }, 'Save the quote');
}

export const chooseQuote = async (ctx, request, quoteId) => {
  await callAction('requests', request.id, 'choose_quote', { quote_id: quoteId });
  toast('Supplier chosen');
  await ctx.refresh();
};

async function submitBudget(ctx, id) {
  const { lines } = await budgetLines(id);
  const remark = reasonField('budget');
  dialog('Send the budget to Finance', h('div', {},
    summaryFold(id, 'budget'),
    lines.length ? lineTable(lines) : empty('There are no purchase requests to send.'),
    h('label', { class: 'fld wide' }, 'Note for Finance', remark.node)), async () => {
    await api(`/orders/${id}/budget/submit`, { method: 'POST', body: { note: remark.read() } });
    toast('Sent to Finance');
    await ctx.refresh();
  }, 'Send to Finance');
}

/** Finance sees the order value, the estimated cost and every quote before one decision for the whole order. */
async function decideBudget(ctx, id, decision) {
  const [{ lines, life }, costs] = await Promise.all([budgetLines(id), api(`/orders/${id}/costs`).catch(() => null)]);
  const order = life.order;
  const approve = decision !== 'rejected';
  const remark = reasonField('budget', decision);
  const err = note();
  dialog(approve ? 'Approve the budget' : 'Reject the budget', h('div', {},
    summaryFold(id, 'budget'),
    budgetCoverage(id),
    h('dl', { class: 'oj-figs' },
      h('div', {}, h('dt', {}, 'Order value'), h('dd', {}, money(order.total, order.currency))),
      h('div', {}, h('dt', {}, 'Estimated cost'), h('dd', {}, costs?.estimated?.total == null ? 'Not available' : money(costs.estimated.total, costs.currency))),
      h('div', {}, h('dt', {}, 'Materials to buy'), h('dd', {}, money(lines.reduce((sum, line) => sum + (Number(lineAmount(line)) || 0), 0), order.currency)))),
    lines.length ? lineTable(lines, { quotes: true }) : empty('No purchase requests are waiting.'),
    h('p', { class: 'mute' }, approve ? 'One decision covers every request of this order.' : 'The whole order is sent back. Say why.'),
    h('label', { class: 'fld wide' }, approve ? 'Note' : 'Reason *', remark.node, err)), async () => {
    say(err, !approve && !remark.read() ? 'Say why the budget is rejected.' : '');
    if (!approve && !remark.read()) throw new Error('Some fields need attention. They are marked below.');
    await api(`/orders/${id}/budget/decide`, { method: 'POST', body: { decision: approve ? 'approved' : 'rejected', note: remark.read() } });
    toast(approve ? 'Budget approved' : 'Budget rejected');
    await ctx.refresh();
  }, approve ? 'Approve' : 'Reject');
}

/* ---------- plant: receive goods with the supplier bill ---------- */

export async function receiveGoods(ctx, po) {
  const { record, can } = await api(`/r/purchase_orders/${po.id}`);
  const receipt = receiptControl(record.lines || []);
  const slip = filePicker('Delivery note');
  const bill = filePicker('Supplier bill');
  const billNo = h('input', { type: 'text', name: 'bill_no', maxlength: 60 });
  const billAmount = moneyInput(record.total ?? '');
  billAmount.name = 'amount';
  const billed = () => Number(billAmount.readBase());
  const due = h('input', { type: 'date', name: 'due_date' });
  const errors = { no: note(), amount: note() };
  dialog(`Receive goods for ${record.number}`, h('div', {},
    summaryFold(ctx.orderId || record.sales_order_id, 'purchasing'),
    h('p', { class: 'mute' }, 'Goods wait in quarantine until Quality inspects them.'), receipt.node, can?.edit ? slip.node : null,
    h('h3', {}, 'Supplier bill'), h('p', { class: 'mute' }, 'Enter the bill that came with the goods. Leave it empty if it has not arrived.'),
    h('div', { class: 'form' }, h('label', { class: 'fld' }, 'Bill number', billNo, errors.no), h('label', { class: 'fld' }, 'Bill amount', ` (${shownCurrency()})`, billAmount, errors.amount),
      h('label', { class: 'fld' }, 'Due date', due), bill.node)), async () => {
    const wantsBill = billNo.value.trim() !== '';
    say(errors.amount, wantsBill && !(billed() > 0) ? 'Bill amount must be above zero.' : '');
    if (!receipt.validate() || (wantsBill && !(billed() > 0)) || slip.check() === false || bill.check() === false) throw new Error('Some fields need attention. They are marked below.');
    const { quantities, lots } = receipt.read();
    await callAction('purchase_orders', po.id, 'receive', { quantities, lots });
    await slip.send('purchase_orders', po.id);
    toast('Goods received');
    if (wantsBill) {
      try {
        const saved = await api('/r/supplier_bills', { method: 'POST', body: { bill_no: billNo.value.trim(), purchase_order_id: po.id, date: new Date().toLocaleDateString('en-CA'), amount: billed(), ...(due.value ? { due_date: due.value } : {}) } });
        await bill.send('supplier_bills', saved.id);
      } catch (e) { say(errors.no, e.message); throw new Error(`The goods are received, but the bill was not saved: ${e.message}`); }
    }
    await ctx.refresh();
  }, 'Receive');
}

/* ---------- one sign-off form for every stage that has no real work ---------- */

// What the person confirms and what they checked, in plain words, per stage (contract v3 section 14).
const SIGNOFF = {
  budget: ['Confirm no spending is needed', 'No money is needed for this order.', ['The stock count shows every material is in store.', 'No purchase request is open for this order.']],
  purchasing: ['Confirm nothing to buy', 'Nothing has to be bought for this order.', ['Every material is in store.', 'No purchase order is open for this order.']],
  incoming: ['Confirm materials in store are fit for use', 'The materials in store for this order are fit for use.', ['The stock was counted for this order.', 'The materials in store have been inspected and released.']],
  production: ['Confirm the order is filled from finished stock', 'The order is filled from finished stock, so nothing has to be made.', ['The finished stock was counted for this order.', 'The quantity in stock covers the order.']],
  laboratory: ['Approve the stock batches for this order', 'The finished stock batches for this order are approved.', ['Each batch listed below has a released test result.', 'Nothing in the batches is on hold.']]
};

async function signoff(ctx, id, stage) {
  const [label, confirms, checks] = SIGNOFF[stage] || ['Confirm this step', 'This step needs no further work.', ['The records for this step were checked.']];
  const life = stage === 'laboratory' ? await api(`/orders/${id}/lifecycle`).catch(() => null) : null;
  const batches = (life?.stations.find(station => station.key === 'laboratory')?.records || []).filter(row => row.entity === 'lots' || row.entity === 'inspections');
  const supply = (life?.supply || []).map(batch => `${batch.lot} · ${number(batch.qty ?? batch.batch_qty, batch.uom)}`);
  const result = { pass: h('input', { type: 'radio', name: 'result', value: 'pass', checked: true }), fail: h('input', { type: 'radio', name: 'result', value: 'fail' }) };
  const remark = reasonField(stage);
  const err = note();
  result.pass.addEventListener('change', () => remark.setDecision('approved'));
  result.fail.addEventListener('change', () => remark.setDecision('rejected'));
  dialog(label, h('div', { class: 'oj-signoff' }, summaryFold(id, stage),
    h('p', {}, h('b', {}, 'You confirm: '), confirms),
    h('h3', {}, 'What was checked'), h('ul', {}, checks.map(text => h('li', {}, text))),
    stage === 'laboratory' ? h('div', {}, h('h3', {}, 'Batches'), (supply.length ? supply : batches.map(row => row.label)).length
      ? h('ul', {}, (supply.length ? supply : batches.map(row => row.label)).map(text => h('li', {}, text))) : h('p', { class: 'mute' }, 'No batch is listed yet.')) : null,
    h('fieldset', { class: 'oj-result' }, h('legend', {}, 'Result'),
      h('label', {}, result.pass, ' Pass'), h('label', {}, result.fail, ' Fail')),
    h('label', { class: 'fld wide' }, 'Note', remark.node, err)), async () => {
    const fail = result.fail.checked;
    say(err, fail && !remark.read() ? 'Say why it fails.' : '');
    if (fail && !remark.read()) throw new Error('Some fields need attention. They are marked below.');
    await api(`/orders/${id}/signoff`, { method: 'POST', body: { stage, result: fail ? 'fail' : 'pass', note: remark.read() } });
    toast(fail ? 'Recorded as failed' : 'Signed');
    await ctx.refresh();
  }, 'Sign');
}

/** Order-level steps (`entity: 'orders'` in the next-step lists). */
export async function orderStep(ctx, id, key, prefill = {}) {
  if (key === 'stock-check') return stockCheck(ctx, id);
  if (key === 'budget/submit') return submitBudget(ctx, id);
  if (key === 'budget/decide') return decideBudget(ctx, id, prefill.decision);
  if (key === 'requisitions') {
    return dialog('Prepare purchase requests', summaryFold(id, 'budget', { open: true }), async () => {
      const { created = [] } = await api(`/orders/${id}/requisitions`, { method: 'POST', body: {} });
      toast(created.length ? `${created.length} purchase request${created.length > 1 ? 's' : ''} prepared` : 'No additional requests were needed');
      return ctx.refresh();
    }, 'Prepare purchase requests');
  }
  if (key === 'purchase-orders') {
    return dialog('Place purchase orders', summaryFold(id, 'purchasing', { open: true }), async () => {
      const { created = [] } = await api(`/orders/${id}/purchase-orders`, { method: 'POST', body: {} });
      toast(created.length ? `${created.length} purchase order${created.length > 1 ? 's' : ''} placed` : 'No new purchase orders were needed');
      return ctx.refresh();
    }, 'Place purchase orders');
  }
  if (key === 'signoff') return signoff(ctx, id, prefill.stage);
  // Any other order-level step the server offers is sent to its own route as it is described.
  if (!/^[a-z][a-z-]*(\/[a-z][a-z-]*)?$/.test(key)) throw new Error('This step is not available. Refresh the order.');
  await api(`/orders/${id}/${key}`, { method: 'POST', body: prefill });
  toast('Done');
  return ctx.refresh();
}

/** The Managing Director withdraws an open recipe request and the standard recipe is used. */
export function withdrawRecipe(ctx, orderId) {
  const remark = reasonField('recipe');
  dialog('Withdraw the recipe request', h('div', {},summaryFold(orderId, 'materials'), h('p', { class: 'mute' }, 'The order will use the standard recipe and the stock count can go ahead.'), h('label', { class: 'fld wide' }, 'Note', remark.node)), async () => {
    await api(`/orders/${orderId}/recipe-request/withdraw`, { method: 'POST', body: { note: remark.read() } });
    toast('Request withdrawn');
    await ctx.refresh();
  }, 'Withdraw');
}
