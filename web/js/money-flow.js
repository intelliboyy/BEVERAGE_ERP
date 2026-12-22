// The money of one order, step by step and as a whole, and the list of every order's money.
// `ctx.money` is the answer of /orders/:id/money as { data } or { error }; the order page and #/money/:id read it once and draw from it.
import { h, api, empty, format } from './ui.js';
import { contactChip, dataTable, figure, icon, mayFinance, pageHead, paidBar, period, periodBar, plain, statusChip, statusLabel } from './finance-kit.js';
import { addExpense } from './finance-forms.js';
import { approveFreight, expenseState, freightRow, isFreight } from './freight-in.js';
import { amountFlow, box, brief, cashList, exact, exactTable, fold, ledger, phaseLine, pipeline, profitChart, some, track, waterfall } from './money-parts.js';
import { plantName } from './units.js';
import { moneyCharts } from './order-figures.js';

const FREIGHT_STEPS = new Set(['materials', 'budget', 'purchasing', 'incoming']);
const FREIGHT_PHASES = new Set(['budget', 'purchase']);
/* The step a new expense belongs to when somebody looks at another phase than the step's own. */
const STEP_OF = { estimate: 'order', budget: 'budget', purchase: 'purchasing', production: 'production', delivery: 'dispatch', invoice: 'billing', payment: 'billing', profit: 'review' };

/** Draws again from what is already loaded: only the view changed. */
const redraw = ctx => { ctx.state.reuseOrder = true; ctx.state.reuseMoney = true; return ctx.refresh(); };

/* ---------- the words of a phase ---------- */

const SAY = {
  estimate: { done: 'The customer pays this for the order. The taxes in it go to the state.' },
  budget: { none: 'No materials have been requested, so no money is set aside.', now: 'The materials are requested. The budget still has to be approved.', done: 'The budget is approved. This much cash is needed for the materials.', over: 'More has been ordered than the budget allows.' },
  purchase: { none: 'Nothing has been bought from suppliers for this order.', now: 'The materials are ordered. The suppliers still have to be paid.', done: 'The suppliers are paid.' },
  production: { none: 'Production has not used any money yet.', done: 'This is what it cost to make the goods.' },
  delivery: { none: 'The goods have not left the plant yet.', now: 'The goods are on the road. The freight is counted here.', done: 'The goods are delivered. The freight is counted here.' },
  invoice: { none: 'There is no invoice yet. This is what it will say.', done: 'The customer is invoiced. The taxes in it are owed to the state.' },
  payment: { none: 'There is nothing to collect yet. Payment starts after the invoice.', now: 'The customer still has to pay.', done: 'The customer has paid everything.' },
  profit: { now: 'The order is not finished. This is the profit to expect.', done: 'The costs are known now. This is what the order earns.' }
};
const LOSS = { now: 'The order is not finished. It is expected to lose money.', done: 'The costs are known now. The order loses money.' };
const totalOf = phase => phase.breakdown.find(line => line.kind === 'total')?.amount ?? 0;

function sentence(phase, hasFreight) {
  if (!phase.breakdown.length) return 'These costs were added here.';
  if (phase.key === 'profit' && totalOf(phase) < 0) return LOSS[phase.state] || LOSS.now;
  if (phase.key === 'budget' && phase.state === 'none' && some(totalOf(phase))) return hasFreight ? 'No materials are budgeted yet. Only the freight counts so far.' : 'No materials are budgeted. Only the costs added here count.';
  if (phase.key === 'purchase' && phase.state === 'none' && some(totalOf(phase))) return hasFreight ? 'Nothing is ordered yet. Only the freight counts so far.' : 'Nothing was bought from suppliers. Only the costs added here count.';
  return SAY[phase.key]?.[phase.state] || SAY[phase.key]?.done;
}

/** Buying that never began on an order that has already left the plant was not needed. */
const phaseWord = money => phase => (phase.state !== 'none' ? null : phase.expenses_total ? 'Costs added' : FREIGHT_PHASES.has(phase.key) && money.order.status === 'dispatched' ? 'Not needed' : null);

/** Planned, committed, actual and paid, in the words of each phase. */
function steps(phase, summary) {
  const { planned, committed, actual, paid } = phase;
  return {
    budget: [['Requested', planned, 'planned'], ['Approved', committed, 'committed']],
    purchase: [['Budget, before tax', planned, 'planned'], ['Ordered, with tax', committed, 'committed'], ['Received, with tax', actual, 'actual'], ['Paid', paid, 'paid']],
    production: [['Estimated', planned, 'planned'], ['Actual', actual, 'actual']],
    delivery: [['Estimated', planned, 'planned'], ['Actual', actual, 'actual'], ['Paid', paid, 'paid']],
    invoice: [['Order value', planned, 'planned'], ['Invoiced', actual, 'actual'], ['Received', summary?.received, 'paid']],
    payment: [['Order value', planned, 'planned'], ['Invoiced', committed, 'committed'], ['Received', actual, 'paid']],
    profit: [['Expected at the start', planned, 'planned'], ['Actual', actual, 'actual']]
  }[phase.key] || [];
}

/** What was invoiced less what was received is what is still owed, drawn as such. */
const linesOf = phase => (phase.key !== 'payment' ? phase.breakdown : phase.breakdown.map(line => (line.label === 'Received' ? { ...line, amount: -line.amount, kind: 'good' } : line.kind === 'total' ? { ...line, rest: 'net' } : line)));

/* ---------- rows: records and expenses ---------- */

const REVIEW_WORD = { waiting: 'Waiting for Finance' };
function expenseItem(ctx, money, row, where) {
  if (isFreight(row)) return freightRow(ctx, money, row, where);
  return h('li', { 'data-key': `expense-${row.id}` }, h('span', { class: 'mf-badge' }, icon('receipt', 16)),
    h('div', { class: 'mf-row-main' }, h('b', {}, plain(row.description)), h('small', { class: 'mute' }, h('a', { href: `#/r/expenses/${row.id}` }, plain(row.number)), ' · ', row.stage_label, row.added_by ? [' · ', plain(row.added_by)] : null)),
    statusChip(expenseState(row), REVIEW_WORD), h('b', { class: 'mf-row-amount' }, exact(row.amount)),
    row.review === 'rejected' && row.review_note ? h('p', { class: 'mf-row-note mute' }, plain(row.review_note)) : null);
}
const expenseList = (ctx, money, rows, where) => h('ul', { class: 'mf-rows' }, rows.map(row => expenseItem(ctx, money, row, where)));

const recordRows = lines => h('ul', { class: 'mf-records' }, lines.map((line, i) => h('li', { 'data-key': line.href || i }, line.href ? h('a', { href: line.href }, plain(line.label)) : h('span', {}, line.label),
  line.status ? statusChip(line.status) : null, h('b', {}, exact(line.amount)))));
/* Lines without a record behind them repeat the breakdown; only the estimated cost says something new. */
const recordsOf = phase => phase.lines.filter(line => line.href || (phase.key === 'estimate' && line.label === 'Estimated cost'));

/* ---------- one phase ---------- */

function actions(ctx, money, step, freight) {
  const order = { id: money.order.id, number: money.order.number }, done = () => ctx.refresh();
  return h('div', { class: 'acts mf-acts' },
    money.can_freight && FREIGHT_STEPS.has(step) ? h('button', { type: 'button', class: `btn sm${freight.length ? '' : ' pri'}`, 'data-key': 'approve-freight', onclick: () => approveFreight({ order, done }) }, icon('truck', 15), 'Estimate and approve freight') : null,
    h('button', { type: 'button', class: 'btn sm', 'data-key': 'add-expense', onclick: () => addExpense({ order, stage: step, done }) }, icon('plus', 14), 'Add expense'));
}

function phaseBody(ctx, money, phase, step, where) {
  const freight = FREIGHT_PHASES.has(phase.key) ? money.expenses.filter(row => isFreight(row) && row.status !== 'cancelled') : [];
  const added = phase.expenses.filter(row => !isFreight(row)), lines = linesOf(phase), records = recordsOf(phase);
  const waiting = phase.key === 'profit' && some(money.summary.waiting_expenses);
  const flow = amountFlow(lines);
  return h('div', { class: 'mf-phase', 'data-key': `phase-${phase.key}` },
    h('p', { class: 'mf-say' }, sentence(phase, freight.length > 0)),
    flow,
    waiting ? h('p', { class: 'mf-none mute' }, 'Not taken off yet, waiting for Finance: ', h('b', {}, exact(money.summary.waiting_expenses))) : null,
    track(steps(phase, money.summary)),
    freight.length ? expenseList(ctx, money, freight, where) : null,
    added.length ? h('div', {}, h('h4', {}, 'Expenses added here'), expenseList(ctx, money, added, where)) : null,
    actions(ctx, money, step, freight),
    records.length ? fold(ctx, `records-${where}-${phase.key}`, ['Records behind it', ' (', records.length, ')'], recordRows(records)) : null,
    flow ? fold(ctx, `exact-${where}-${phase.key}`, 'Exact figures and shares', exactTable(lines)) : null);
}

function failed(ctx) {
  const denied = ctx.money?.error?.status === 403;
  return h('div', { class: 'mf-failed' }, empty(denied ? 'The money of this order is not part of your work.' : 'The money of this order could not be read.'), denied ? null : h('button', { type: 'button', class: 'btn sm', onclick: () => ctx.refresh() }, 'Try again'));
}

/** The money of the step that is open on the order page. */
export function moneyPhase(ctx, orderId, stepKey) {
  const money = ctx.money?.data;
  if (!money) return ctx.money ? h('section', { class: 'order-subsection mf', 'data-key': 'money-step' }, h('h3', {}, 'Money at this step'), failed(ctx)) : null;
  const here = money.stages[stepKey], picked = ctx.state.moneyPick;
  const shownKey = picked?.step === stepKey && money.phases.some(phase => phase.key === picked.key) ? picked.key : here;
  const shown = money.phases.find(phase => phase.key === shownKey);
  const pick = key => { ctx.state.moneyPick = key === here ? null : { step: stepKey, key }; return redraw(ctx); };
  return h('section', { class: 'order-subsection mf', 'data-key': 'money-step' },
    h('div', { class: 'mf-head' }, h('h3', {}, shownKey === here || STEP_OF[shownKey] === stepKey ? 'Money at this step' : 'Money of another step', shown ? [' · ', shown.label] : null), shownKey === here ? null : h('button', { type: 'button', class: 'btn sm', onclick: () => pick(here) }, 'Back to this step')),
    money.phases.length ? phaseLine(money.phases, { here, shown: shownKey, word: phaseWord(money), pick }) : null,
    shown ? phaseBody(ctx, money, shown, shownKey === here ? stepKey : STEP_OF[shownKey], 'step')
      : [h('p', { class: 'mf-say' }, 'You can add an expense to this step. Finance and the Managing Director follow the rest of its money.'), actions(ctx, money, stepKey, [])]);
}

/* ---------- the whole order ---------- */

/** Two figures for each phase on the line. Budgets are kept before tax and purchases with it, so the purchase names both. */
function linePair(phase) {
  const { planned, committed, actual } = phase, buying = phase.key === 'purchase';
  const pair = [[buying ? 'Planned, before tax' : 'Planned', planned], phase.key === 'budget' ? ['Approved', committed] : [buying ? 'Actual, with tax' : 'Actual', actual]].filter(([, amount]) => amount != null);
  return pair.some(([, amount]) => some(amount)) ? pair : some(phase.expenses_total) ? [['Added', phase.expenses_total]] : [];
}

function flowBox(ctx, money) {
  const shown = money.phases.find(phase => phase.key === ctx.state.moneyFlow);
  const pick = key => { ctx.state.moneyFlow = ctx.state.moneyFlow === key ? null : key; return redraw(ctx); };
  return box('flow', 'Money flow', phaseLine(money.phases, { shown: shown?.key, figures: linePair, word: phaseWord(money), pick }),
    shown ? phaseBody(ctx, money, shown, STEP_OF[shown.key], 'flow') : h('p', { class: 'mute mf-none' }, 'Choose a phase to see what it is made of.'));
}

function budgetBox(budget) {
  if (!budget) return null;
  if (!['requested', 'approved', 'ordered', 'paid'].some(key => some(budget[key]))) return box('budget', 'Material budget', empty('No materials were requested for this order, so it has no material budget.'));
  const { approved, ordered_with_tax: owed, left, used_pct: used, over } = budget;
  return box('budget', 'Material budget', pipeline([['Requested', budget.requested, budget.requested, 'before tax'], ['Approved', approved, budget.requested, 'before tax'], ['Ordered', budget.ordered, approved || budget.ordered, 'before tax'],
    ['Received', budget.received, owed, 'with tax'], ['Billed', budget.billed, owed, 'with tax'], ['Paid', budget.paid, owed, 'with tax']]),
  h('p', { class: `mf-left${over ? ' is-over' : ''}` }, over ? icon('alert', 15) : null, over ? 'Over the budget by' : 'Money left in the budget', ' ', h('b', { title: exact(Math.abs(left)) }, brief(Math.abs(left))), used == null ? null : [' · ', h('span', { class: 'mute' }, format(used, 'percent'), ' ', 'used')]));
}

function taxBox(taxes) {
  if (!taxes) return null;
  if (taxes.vat_charged == null) return some(taxes.vat_paid) ? box('tax', 'Tax', ledger([{ label: 'VAT paid on purchases', amount: taxes.vat_paid, kind: 'tax', note: 'Can be claimed back' }])) : null;
  const back = taxes.vat_to_pay < 0, owes = taxes.to_state >= 0;
  return box('tax', 'Tax', ledger([{ label: 'VAT charged to the customer', amount: taxes.vat_charged, kind: 'tax' }, { label: 'VAT paid on purchases', amount: -taxes.vat_paid, kind: 'tax', note: 'Taken off, because it can be claimed back' },
    { label: back ? 'VAT to claim back' : 'VAT to pay', amount: Math.abs(taxes.vat_to_pay), strong: true }, { label: 'Excise', amount: taxes.excise, kind: 'tax' }, { label: owes ? 'Total to the state' : 'The state owes the company', amount: Math.abs(taxes.to_state), strong: true }]));
}

function profitBox(money) {
  const phase = money.phases.find(candidate => candidate.key === 'profit'), sum = money.summary;
  if (!money.full || !phase?.breakdown.length || sum.sales == null) return null;
  return box('profit', 'From sales to profit', h('p', { class: 'mf-say' }, sentence(phase)), waterfall(phase.breakdown),
    h('dl', { class: 'mf-facts' }, [['Invoiced', sum.invoiced], ['Received', sum.received], ['Still owed', sum.outstanding], some(sum.waiting_expenses) && ['Expenses waiting for Finance', sum.waiting_expenses]].filter(Boolean).map(([label, amount]) => h('div', {}, h('dt', {}, label), h('dd', { title: exact(amount) }, brief(amount))))));
}

/** The whole order's money: phases, budget, taxes, profit, expenses and cash. */
export function moneyOverview(ctx, orderId) {
  const money = ctx.money?.data;
  if (!money) return ctx.money ? failed(ctx) : null;
  const count = money.expenses.length, order = { id: money.order.id, number: money.order.number };
  return h('div', { class: 'mf mf-overview', 'data-key': 'money-overview' },
    money.phases.length ? flowBox(ctx, money) : null, budgetBox(money.budget),
    h('div', { class: 'mf-pairs' }, profitBox(money), taxBox(money.taxes)),
    h('section', { class: 'mf-box', 'data-key': 'box-expenses' }, h('div', { class: 'mf-head' }, h('h3', {}, 'Expenses', count ? [' (', count, ')'] : null), h('button', { type: 'button', class: 'btn sm', onclick: () => addExpense({ order, done: () => ctx.refresh() }) }, icon('plus', 14), 'Add expense')),
      count ? expenseList(ctx, money, money.expenses, 'all') : empty('No expenses have been added to this order.')),
    money.full ? box('cash', 'Cash in and out', cashList(money.cash)) : null);
}

/* ---------- every order's money ---------- */

const share = (part, whole) => (whole ? part / whole * 100 : null);
const marginBar = value => (value == null ? '–' : h('span', { class: 'mf-margin', role: 'img', 'aria-label': `Margin ${format(value, 'percent')}` }, h('span', { class: 'mf-rail' }, h('i', { class: value < 0 ? 'is-loss' : 'is-good', style: `width:${Math.min(100, Math.abs(value))}%` })), h('b', {}, format(value, 'percent'))));
const two = (main, label, amount) => h('span', { class: 'mf-two' }, h('span', {}, exact(main)), some(amount) ? h('small', { class: 'mute', title: exact(amount) }, label, ' ', brief(amount)) : null);

const COLUMNS = [
  { key: 'number', label: 'Order', render: row => h('span', { class: 'mf-order' }, h('a', { href: `#/money/${row.id}` }, plain(row.number)), h('small', { class: 'mute' }, plain(row.customer))) },
  { key: 'plant', label: 'Plant and status', render: row => h('span', { class: 'mf-order' }, h('span', {}, plantName(row.plant)), statusChip(row.status)) },
  { key: 'sales', label: 'Sales', type: 'money', render: row => exact(row.sales) },
  { key: 'budget', label: 'Budget', type: 'money', render: row => two(row.budget, 'Ordered', row.ordered) },
  { key: 'cost', label: 'Cost so far', type: 'money', render: row => two(row.cost, 'Added', row.other_expenses) },
  { key: 'profit', label: 'Profit', type: 'money', render: row => h('b', { class: row.profit < 0 ? 'mf-negative' : null }, exact(row.profit)) },
  { key: 'margin_pct', label: 'Margin', render: row => marginBar(row.margin_pct) },
  { key: 'received', label: 'Received', type: 'money', render: row => two(row.received, 'Still owed', row.outstanding) }
];
const orderCard = row => [h('div', { class: 'mf-head' }, h('b', {}, plain(row.number)), statusChip(row.status)), contactChip(row.customer), h('small', { class: 'mute' }, plantName(row.plant)),
  h('dl', { class: 'mf-facts' }, [['Sales', row.sales], ['Cost so far', row.cost], ['Profit', row.profit], ['Still owed', row.outstanding]].map(([label, amount]) => h('div', {}, h('dt', {}, label), h('dd', { title: exact(amount) }, brief(amount))))), marginBar(row.margin_pct), some(row.invoiced) ? paidBar(share(row.received, row.invoiced)) : null];

function filters(ctx, rows) {
  const chosen = (ctx.state.filter ??= { text: '', status: '', plant: '' });
  const set = (key, value) => { chosen[key] = value; if (ctx.state.table) ctx.state.table.page = 1; return redraw(ctx); };
  const choice = (key, label, all, name) => h('select', { 'aria-label': label, value: chosen[key], onchange: e => set(key, e.target.value) }, h('option', { value: '' }, all), [...new Set(rows.map(row => row[key]))].sort().map(value => h('option', { value }, name(value))));
  const words = chosen.text.trim().toLowerCase();
  const kept = rows.filter(row => (!chosen.status || row.status === chosen.status) && (!chosen.plant || row.plant === chosen.plant) && (!words || `${row.number} ${row.customer}`.toLowerCase().includes(words)));
  return { kept, tools: h('div', { class: 'mf-filters' }, h('input', { type: 'search', placeholder: 'Search order or customer', 'aria-label': 'Search order or customer', value: chosen.text, oninput: e => set('text', e.target.value) }), choice('status', 'Status', 'All statuses', value => statusLabel(value)), choice('plant', 'Plant', 'All plants', plantName)) };
}

const readOrders = ({ from, to }) => api(`/finance/orders?${new URLSearchParams({ from, to })}`);

async function orderList(ctx) {
  const range = period();
  if (!ctx.state.reuseMoney || !ctx.state.orders) ctx.state.orders = (await readOrders(range)).rows;
  ctx.state.reuseMoney = false;
  const { kept, tools } = filters(ctx, ctx.state.orders), add = (key, list) => list.reduce((total, row) => total + (row[key] || 0), 0);
  // A draft can still change or be dropped, so it stays in the table but not in the figures and the chart, unless only drafts are asked for.
  const firm = ctx.state.filter.status === 'draft' ? kept : kept.filter(row => row.status !== 'draft'), drafts = kept.length - firm.length;
  const totals = Object.fromEntries(['sales', 'budget', 'cost', 'profit', 'received', 'outstanding', 'other_expenses', 'waiting_expenses', 'invoiced'].map(key => [key, add(key, firm)]));
  const losing = firm.filter(row => row.profit < 0).length, margin = share(totals.profit, totals.sales);
  return [pageHead('Money by order', { crumbs: [['Finance', '#/finance']], sub: 'What every order sells for, costs, earns and still has to be paid.', actions: periodBar(() => ctx.refresh()) }),
    h('div', { class: 'fk-figures' }, figure('Sales before tax', totals.sales, { note: [firm.length, ' ', firm.length === 1 ? 'order' : 'orders', drafts ? [' · ', 'drafts not counted'] : null] }), figure('Cost so far', totals.cost), figure('Added expenses', totals.other_expenses, { note: some(totals.waiting_expenses) ? [brief(totals.waiting_expenses), ' ', 'waiting for Finance'] : null }),
      figure('Expected profit', totals.profit, { note: margin == null ? null : [format(margin, 'percent'), ' ', 'of sales'] }), figure('Received', totals.received), figure('Still owed', totals.outstanding)),
    firm.length > 1 ? h('section', { class: 'card mf-chart-card', 'data-key': 'profit-chart' }, h('h2', {}, 'Profit of each order, oldest first', losing ? h('small', { class: 'mute' }, losing, ' ', losing === 1 ? 'order loses money' : 'orders lose money') : null), profitChart(firm)) : null,
    moneyCharts(firm),
    h('div', { class: 'mf-list' }, dataTable(ctx.state, () => redraw(ctx), { columns: COLUMNS, rows: kept, href: row => `#/money/${row.id}`, gridCard: orderCard, tools, totals: Object.fromEntries(['sales', 'budget', 'cost', 'profit', 'received'].map(key => [key, add(key, kept)])), emptyText: 'No orders match in this period.' }))];
}

/** The orders before and after this one, from the shown period, or from all time when it lies outside it. */
async function neighbours(id) {
  if (!mayFinance()) return {};
  try {
    let { rows } = await readOrders(period());
    if (!rows.some(row => row.id === id)) ({ rows } = await readOrders({ from: '', to: '' }));
    const at = rows.findIndex(row => row.id === id);
    return at < 0 ? {} : { next: rows[at - 1], before: rows[at + 1] };
  } catch { return {}; } // The arrows are a convenience; the order itself still shows.
}

async function orderMoney(ctx, id) {
  if (!ctx.state.reuseMoney || !ctx.state.loaded) {
    const [data, near] = await Promise.all([api(`/orders/${id}/money`), neighbours(id)]);
    ctx.state.loaded = { data, near };
  }
  ctx.state.reuseMoney = false;
  const { data, near } = ctx.state.loaded, { order } = data;
  const arrow = (row, mark, label) => (row ? h('a', { class: 'icon-btn mf-step', href: `#/money/${row.id}`, 'aria-label': `${label}: ${row.number}`, title: row.number }, icon(mark, 15)) : h('span', { class: 'icon-btn mf-step is-off', 'aria-hidden': 'true' }, icon(mark, 15)));
  return [pageHead(order.number, { crumbs: mayFinance() ? [['Finance', '#/finance'], ['Money by order', '#/money']] : [], sub: [plain(order.customer), ' · ', plantName(order.plant), ' · ', format(order.date, 'date')],
    actions: [statusChip(order.status), near.before || near.next ? [arrow(near.before, 'left', 'Earlier order'), arrow(near.next, 'right', 'Later order')] : null, h('a', { class: 'btn', href: `#/order/${order.id}` }, 'Open the order')] }),
  moneyOverview({ ...ctx, money: { data } }, id)];
}

/** #/money lists the orders; #/money/:id shows one. */
export const moneyPage = ctx => (ctx.args[0] ? orderMoney(ctx, Number(ctx.args[0])) : orderList(ctx));
