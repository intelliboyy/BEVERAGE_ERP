// What each accounting page shows: columns, grid card lines, headline figures. accounting.js does the rest.
import { h, format } from './ui.js';
import { plain, statusChip, tagChips, contactChip, paidBar, orderLink, icon } from './finance-kit.js';
import { recordPayment, editTags, reviewExpense } from './finance-forms.js';
import { deductFreight } from './freight-in.js';

const D = (key, label) => ({ key, label, type: 'date', render: row => (row[key] ? h('span', { class: 'ac-nw' }, format(row[key], 'date')) : '–') });
const M = (key, label) => ({ key, label, type: 'money' });
const sum = (rows, pick) => rows.reduce((total, row) => total + (Number(pick(row)) || 0), 0);
const count = (rows, test) => rows.filter(test).length;
const note = text => (text ? h('small', { class: 'ac-sub' }, plain(text)) : null);

/** A number with its tags below it and a small button to change them. */
export const tagLine = (env, row) => (row.tags?.length || env.canTag ? h('span', { class: 'ac-tagline' }, tagChips(row.tags),
  env.canTag ? h('button', { type: 'button', class: 'ac-tagbtn', 'aria-label': 'Edit tags', title: 'Edit tags', onclick: () => editTags(row, env.ctx.refresh) }, icon('tag', 12)) : null) : null);
const breakable = value => (value ? String(value).split('/').flatMap((part, i) => (i ? ['/', h('wbr'), document.createTextNode(part)] : [document.createTextNode(part)])) : '–');
const numCell = (env, row, sub) => h('div', { class: 'ac-num' }, h('b', {}, breakable(row.number)), sub, tagLine(env, row));
const number = (env, label, sub) => ({ key: 'number', label, render: row => numCell(env, row, sub?.(row)) });
const bareNumber = (label, sub) => ({ key: 'number', label, render: row => h('div', { class: 'ac-num' }, h('b', {}, breakable(row.number)), sub?.(row)) });
const tagsOnly = env => ({ key: 'tags', label: 'Tags', sort: row => row.tags?.[0]?.name, render: row => tagLine(env, row) || '–' });
const contact = label => ({ key: 'contact', label, render: row => contactChip(row.contact) });
const order = { key: 'order_number', label: 'Order', render: orderLink };
const status = own => ({ key: 'status', label: 'Status', render: row => statusChip(row.status, own) });
const taxCell = row => (!row.tax && row.tax_pct == null ? '–' : h('span', { class: 'ac-tax' }, format(row.tax, 'money'), row.tax_pct != null ? h('small', {}, format(row.tax_pct, 'percent')) : null));
const tax = { key: 'tax', label: 'Tax', type: 'money', render: taxCell };
const discount = { key: 'discount_pct', label: 'Discount', type: 'percent', render: row => (row.discount_pct ? format(row.discount_pct, 'percent') : '–') };
const payButton = (env, row, target) => (row.due > 0 && target ? h('button', { type: 'button', class: 'btn sm', onclick: () => recordPayment({ ...target, done: env.ctx.refresh }) }, 'Record payment') : null);
const paid = { key: 'paid_pct', label: 'Paid', render: row => paidBar(row.paid_pct) };
const action = (label, render) => ({ key: 'act', label, sort: false, render });

const card = (lines, foot) => row => [
  h('div', { class: 'ac-card-top' }, h('b', {}, plain(row.number)), statusChip(row.status)),
  h('div', { class: 'ac-card-value' }, format(row.value ?? row.amount, 'money')),
  h('dl', { class: 'ac-facts' }, lines.filter(([, get]) => get(row) != null && get(row) !== '–').map(([label, get]) => [h('dt', {}, label), h('dd', {}, get(row))])),
  foot?.(row)];

const vsStandard = pct => (pct == null ? '–' : pct === 0 ? 'Same as standard' : [format(Math.abs(pct), 'percent'), pct < 0 ? ' cheaper' : ' dearer']);
const FLOW = { in: ['↓', 'Money in'], out: ['↑', 'Money out'] };
const flowCell = row => h('span', { class: `ac-flow ${row.direction}` }, h('b', {}, h('i', { 'aria-hidden': 'true' }, FLOW[row.direction][0]), row.direction === 'in' ? '+ ' : '− ', format(row.value, 'money')), h('small', {}, FLOW[row.direction][1]));
const FREQUENCY = { weekly: 'Every week', monthly: 'Every month', daily: 'Every day', yearly: 'Every year', quarterly: 'Every 3 months' };
const dueDate = D('due_date', 'Due date');

export const PAGES = {
  estimates: {
    title: 'Estimates', add: 'estimates', tagged: true, icon: 'estimate',
    columns: env => [number(env, 'Estimate number'), D('date', 'Estimate date'), dueDate, M('value', 'Total value'), tax, discount, contact('Contact'), order, status()],
    card: card([['Customer', r => r.contact?.name], ['Due', r => format(r.due_date, 'date')], ['Tax', r => (r.tax_pct != null ? format(r.tax_pct, 'percent') : null)]]),
    figures: rows => [['Estimates', rows.length, { type: 'number' }], ['Total value', sum(rows, r => r.value)], ['Accepted', sum(rows, r => (r.status === 'accepted' || r.status === 'converted' ? r.value : 0))], ['Waiting for an answer', count(rows, r => ['sent', 'viewed'].includes(r.status)), { type: 'number' }]]
  },
  received: {
    title: 'Estimates received', add: false, icon: 'received',
    columns: env => [bareNumber('Number', r => note(r.request)), D('date', 'Date'), D('due_date', 'Needed by'), { key: 'item', label: 'Material', render: r => h('span', { class: 'ac-clamp' }, plain(r.item)) }, { key: 'qty', label: 'Quantity', type: 'number', render: r => [format(r.qty, 'number'), ' ', r.uom || ''] }, M('unit_price', 'Unit price'),
      { key: 'vs_standard_pct', label: 'Against standard price', render: r => vsStandard(r.vs_standard_pct) }, M('value', 'Total value'), contact('Sender'), { key: 'lead_days', label: 'Delivery days', type: 'number' }, tagsOnly(env), status()],
    card: card([['Material', r => r.item], ['Quantity', r => [format(r.qty, 'number'), ' ', r.uom || '']], ['Unit price', r => format(r.unit_price, 'money')], ['Against standard', r => vsStandard(r.vs_standard_pct)], ['Sender', r => r.contact?.name]]),
    figures: rows => [['Offers', rows.length, { type: 'number' }], ['Cheaper than standard', count(rows, r => r.vs_standard_pct < 0), { type: 'number' }], ['Dearer than standard', count(rows, r => r.vs_standard_pct > 0), { type: 'number' }], ['Accepted', count(rows, r => r.status === 'accepted'), { type: 'number' }]]
  },
  invoices: {
    title: 'Invoices', add: 'invoices', tagged: true, icon: 'invoice',
    columns: env => [number(env, 'Invoice number'), { key: 'type_label', label: 'Type' }, D('date', 'Invoice date'), dueDate, M('value', 'Total value'), tax, discount, contact('Contact'), paid, status(),
      action('', r => payButton(env, r, { entity: r.entity, id: r.id }))],
    card: card([['Customer', r => r.contact?.name], ['Type', r => r.type_label], ['Due', r => format(r.due_date, 'date')], ['Still to pay', r => (r.due > 0 ? format(r.due, 'money') : null)]], r => [paidBar(r.paid_pct)]),
    figures: rows => [['Invoiced', sum(rows, r => r.value)], ['Paid', sum(rows, r => r.paid)], ['Still to pay', sum(rows, r => r.due), { tone: 'ac-warn' }], ['Not fully paid', count(rows, r => r.due > 0), { type: 'number' }]]
  },
  bills: {
    title: 'Invoices received', add: false, tagged: true, icon: 'bill',
    columns: env => [number(env, 'Number', r => note(r.reference)), { key: 'type_label', label: 'Type' }, D('date', 'Date'), dueDate, M('value', 'Total value'), tax, contact('Contact'), order, paid, status(),
      action('', r => payButton(env, r, r.type === 'supplier' ? { entity: 'purchase_orders', id: r.purchase_order_id } : { entity: 'service_invoices', id: r.id }))],
    card: card([['From', r => r.contact?.name], ['Type', r => r.type_label], ['Due', r => format(r.due_date, 'date')], ['Still to pay', r => (r.due > 0 ? format(r.due, 'money') : null)]], r => [paidBar(r.paid_pct)]),
    figures: rows => [['Received', sum(rows, r => r.value)], ['Paid', sum(rows, r => r.paid)], ['Still to pay', sum(rows, r => r.due), { tone: 'ac-warn' }], ['Overdue', count(rows, r => r.status === 'overdue'), { type: 'number' }]]
  },
  income: {
    title: 'Income', add: 'income', tagged: true, icon: 'income',
    columns: env => [bareNumber('Number'), D('date', 'Date'), { key: 'source', label: 'Received for', render: r => plain(r.source) }, { key: 'category', label: 'Category' }, contact('Contact'), order, M('value', 'Amount'), { key: 'method', label: 'Method' }, { key: 'recorded_by', label: 'Recorded by' }, tagsOnly(env)],
    card: card([['For', r => r.source], ['Category', r => r.category], ['Method', r => r.method], ['Recorded by', r => r.recorded_by]]),
    figures: rows => [['Income', sum(rows, r => r.value)], ['Entries', rows.length, { type: 'number' }], ['Largest', Math.max(0, ...rows.map(r => r.value))], ['Categories', new Set(rows.map(r => r.category)).size, { type: 'number' }]]
  },
  recurring: {
    title: 'Recurring expenses', add: 'recurring', icon: 'recurring', emptyText: 'You have not set up any recurring expense yet. Add one for rent, cleaning or a subscription and it will be created for you each time.',
    columns: env => [number(env, 'Name'), { key: 'type_label', label: 'Type' }, { key: 'category', label: 'Category' }, contact('Contact'), M('value', 'Amount'), { key: 'frequency', label: 'Repeats', render: r => FREQUENCY[r.frequency] || r.frequency }, M('monthly', 'Per month'), D('date', 'Next date'), D('last_date', 'Last created'), status()],
    card: card([['Repeats', r => FREQUENCY[r.frequency] || r.frequency], ['Per month', r => format(r.monthly, 'money')], ['Next', r => format(r.date, 'date')], ['Category', r => r.category]]),
    figures: rows => [['Active', count(rows, r => r.status === 'active'), { type: 'number' }], ['Per month', sum(rows.filter(r => r.status === 'active'), r => r.monthly)], ['Per year', sum(rows.filter(r => r.status === 'active'), r => r.monthly) * 12], ['Stopped', count(rows, r => r.status === 'stopped'), { type: 'number' }]]
  },
  hours: {
    title: 'Billable hours', add: 'hours', icon: 'hours', own: { open: 'To bill' },
    columns: env => [D('date', 'Date'), { key: 'employee', label: 'Employee' }, contact('Customer'), { key: 'number', label: 'Work done', render: r => plain(r.number) }, { key: 'hours', label: 'Hours', type: 'number' }, M('rate', 'Rate'), M('value', 'Amount'), { key: 'invoice', label: 'Invoice', render: r => plain(r.invoice) }, status({ open: 'To bill' })],
    card: card([['Employee', r => r.employee], ['Customer', r => r.contact?.name], ['Hours', r => format(r.hours, 'number')], ['Rate', r => format(r.rate, 'money')]]),
    figures: rows => [['Hours', sum(rows, r => r.hours), { type: 'number' }], ['Amount', sum(rows, r => r.value)], ['To bill', sum(rows.filter(r => r.status === 'open'), r => r.value), { tone: 'ac-warn' }], ['Billed', sum(rows.filter(r => r.status !== 'open'), r => r.value)]]
  },
  payments: {
    title: 'Payments', add: 'payments', tagged: true, icon: 'payment',
    columns: env => [{ key: 'document', label: 'Invoice number', render: r => (r.document ? h('a', { href: r.document_href }, plain(r.document)) : plain(r.number)) }, D('date', 'Payment date'), { key: 'value', label: 'Amount', type: 'money', render: flowCell }, { key: 'method', label: 'Method' }, { key: 'recorded_by', label: 'Recorded by' },
      { key: 'notes', label: 'Note', render: r => plain(r.notes) }, contact('Contact'), order, status(), tagsOnly(env)],
    card: card([['Document', r => r.document], ['Date', r => format(r.date, 'date')], ['Method', r => r.method], ['Contact', r => r.contact?.name]]),
    figures: rows => [['Money in', sum(rows, r => (r.direction === 'in' ? r.value : 0))], ['Money out', sum(rows, r => (r.direction === 'out' ? r.value : 0))], ['Difference', sum(rows, r => (r.direction === 'in' ? r.value : -r.value))], ['Late', count(rows, r => r.status === 'late'), { type: 'number', tone: 'ac-warn' }]]
  },
  freight: {
    title: 'Procurement freight', add: false, icon: 'freight',
    columns: env => [{ key: 'number', label: 'Number', render: r => plain(r.number) }, D('date', 'Date'), order, { key: 'supplier', label: 'Supplier', render: r => contactChip(r.supplier) }, { key: 'approved_by', label: 'Approved by' }, M('estimate', 'Estimate'), M('value', 'Actual'), M('tax', 'VAT'), M('difference', 'Difference'), status(),
      action('', r => (r.status === 'to_deduct' && env.canDeduct ? h('button', { type: 'button', class: 'btn sm', onclick: () => deductFreight(r, env.ctx.refresh) }, 'Deduct') : null))],
    card: card([['Supplier', r => r.supplier], ['Order', r => r.order_number], ['Approved by', r => r.approved_by], ['Estimate', r => format(r.estimate, 'money')], ['VAT', r => format(r.tax, 'money')]]),
    figures: rows => [['To deduct', sum(rows.filter(r => r.status === 'to_deduct'), r => r.value), { tone: 'ac-warn' }], ['Deducted', sum(rows.filter(r => r.status === 'deducted'), r => r.value)], ['VAT', sum(rows, r => r.tax)], ['Waiting', count(rows, r => r.status === 'to_deduct'), { type: 'number' }]]
  }
};

const EXPENSE_STATUS = row => (row.status === 'paid' ? 'paid' : row.review);
const TAX_TYPE = { deductible: 'Deductible', not_deductible: 'Not deductible', billable: 'Billable' };
const WAITING = { waiting: 'Waiting for Finance' };
/** The review dialog itself offers Approve and Reject, so one button opens it. */
const reviewButtons = (env, row) => (env.canReview && row.review === 'waiting' ? h('button', { type: 'button', class: 'btn sm', onclick: () => reviewExpense(row, env.ctx.refresh) }, 'Review') : null);
const stack = (...nodes) => h('div', { class: 'ac-num' }, nodes);
PAGES.expenses = {
  title: 'Expenses', add: 'expenses', tagged: true, icon: 'expense', own: WAITING, statusOf: EXPENSE_STATUS,
  columns: env => [D('date', 'Date'), { key: 'supplier', label: 'Vendor', render: r => plain(r.supplier) }, { key: 'category', label: 'Category' }, { key: 'employee', label: 'Employee', render: r => plain(r.employee) },
    { key: 'order_number', label: 'Order', render: r => stack(orderLink(r), note(r.stage_label)) }, { key: 'amount', label: 'Value', type: 'money', render: r => stack(format(r.amount, 'money'), note(TAX_TYPE[r.tax_type])) },
    { key: 'description', label: 'Purpose', render: r => stack(plain(r.description), note(r.notes)) }, { key: 'added_by', label: 'Added by', render: r => plain(r.added_by) },
    tagsOnly(env), { key: 'review', label: 'Status', render: r => stack(statusChip(EXPENSE_STATUS(r), WAITING), note(r.review_note), reviewButtons(env, r)) }],
  card: row => [h('div', { class: 'ac-card-top' }, h('b', {}, plain(row.number)), statusChip(EXPENSE_STATUS(row), WAITING)), h('div', { class: 'ac-card-value' }, format(row.amount, 'money')),
    h('dl', { class: 'ac-facts' }, [['Purpose', row.description], ['Category', row.category], ['Vendor', row.supplier], ['Added by', row.added_by], ['Order', row.order_number]].filter(([, v]) => v).map(([l, v]) => [h('dt', {}, l), h('dd', {}, plain(v))]))],
  figures: rows => [['Waiting for Finance', sum(rows, r => (r.review === 'waiting' ? r.amount : 0)), { tone: 'ac-warn' }], ['Approved', sum(rows, r => (r.review === 'approved' ? r.amount : 0))], ['Rejected', sum(rows, r => (r.review === 'rejected' ? r.amount : 0))], ['Expenses', rows.length, { type: 'number' }]]
};
