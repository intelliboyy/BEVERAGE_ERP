// The Managing Director's home: the state of the whole business on one page. Money first, then what waits for a decision,
// then orders, plants and sales in one card each. The orders themselves live in the Orders tabs.
import { h, api, state, attempt, card, convert, empty, format, toast } from './ui.js';
import { approvalDialog } from './stage-report.js';
import { byCustomer, byProduct, window12 } from './charts.js';
import { block, headline, attention, cash } from './finance-dash.js';
import { ageingBars, brief, spendRing } from './finance-charts.js';
import { orderCounts } from './order-progress.js';
import { plain } from './finance-kit.js';

const settle = promise => promise.then(data => ({ data }), error => ({ error }));
const money = value => format(value, 'money');
const sum = (rows, key = 'value') => rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
const shortSite = name => String(name).split(' - ').pop();
const MOSTLY = 0.8, DECISIONS_SHOWN = 4, CUSTOMERS_SHOWN = 4, PRODUCTS_SHOWN = 4;
const REVIEW_EXPENSES = '#/expenses?review=waiting';
// Where each kind of waiting decision lives on the order line.
const DECISION_STOP = { sales_orders: 'assignment', requests: 'budget', purchase_orders: 'purchasing' };

function greeting() {
  const hour = new Date().getHours();
  const name = String(state.me?.user?.name || '').split(' ')[0];
  return `${hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'}${name ? ', ' + name : ''}`;
}
/** Today by the reader's own clock. */
const today = (now = new Date()) => [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-');
const top = () => h('header', { class: 'mdb-top', 'data-key': 'top' }, h('div', {}, h('h1', {}, greeting()), h('p', {}, format(today(), 'date'), ' · ', 'Changes are against the same days of last month.')),
  h('div', { class: 'acts' }, h('a', { class: 'btn', href: '#/progress' }, 'Order progress'), h('a', { class: 'btn', href: '#/finance' }, 'Finance')));

/** What a card shows when its figures could not be read: one sentence and a way to try again. */
const failed = (text, refresh) => [empty(text), h('button', { type: 'button', class: 'btn sm mdb-retry', onclick: refresh }, 'Try again')];

/* ---------- decisions ---------- */

let busy = false;
const decide = (row, decision, refresh) => () => {
  if (busy || document.querySelector('dialog[open]')) return;
  busy = true;
  return attempt(async () => approvalDialog(row, decision, async note => {
    await api(`/approvals/${row.id}`, { method: 'POST', body: { decision, note } });
    toast(decision === 'approved' ? 'Approved' : 'Rejected');
    await refresh();
  })).finally(() => { busy = false; });
};
const decisionLink = row => {
  if (row.entity === 'expenses') return REVIEW_EXPENSES;
  const stop = DECISION_STOP[row.entity];
  return row.sales_order_id ? `#/order/${row.sales_order_id}${stop ? '?at=' + stop : ''}` : '#/approvals';
};
function decisionRow(row, refresh) {
  const [what, ...about] = String(row.title || 'Decision').split(' · ');
  const amount = row.amountLabel === '' ? null : row.amountLabel ?? row.amount;
  return h('li', { 'data-key': `d-${row.id}` },
    h('a', { href: decisionLink(row) }, h('span', {}, h('b', {}, what), h('small', {}, plain([row.requester, ...about.map(shortSite)].filter(Boolean).join(' · ')))),
      amount == null ? null : h('strong', { title: typeof amount === 'number' ? money(amount) : null }, typeof amount === 'number' ? brief(amount) : plain(amount))),
    h('div', { class: 'acts' }, h('button', { type: 'button', class: 'btn sm pri', onclick: decide(row, 'approved', refresh) }, 'Approve'),
      h('button', { type: 'button', class: 'btn sm', onclick: decide(row, 'rejected', refresh) }, 'Reject')));
}
function decisions(ctx, dash, refresh) {
  const rows = dash.data?.home?.inbox || [], count = Math.max(rows.length, dash.data?.home?.approvals?.count || 0);
  const body = dash.error ? (dash.error.status === 403 ? empty('Ask an administrator for access to approvals.') : failed('Decisions could not be loaded.', refresh))
    : rows.length ? h('ul', { class: 'mdb-decisions' }, rows.slice(0, DECISIONS_SHOWN).map(row => decisionRow(row, refresh))) : empty('You have no decisions waiting.');
  return block(ctx, 'decisions', 'Needs your decision', null, body, { wide: 4, link: count ? [`All ${count}`, '#/approvals'] : null });
}

/* ---------- orders and plants, one card each ---------- */

function orders(ctx, network, refresh) {
  const link = ['Order progress', '#/progress'];
  if (network.error) return block(ctx, 'orders', 'Orders', null, network.error.status === 403 ? empty('Ask an administrator for access to sales orders.') : failed('Orders could not be loaded. Try again.', refresh), { wide: 4 });
  const list = network.data?.orders || [], { ok, needs, late } = orderCounts(list);
  if (!list.length) return block(ctx, 'orders', 'Orders', null, empty('No orders are open'), { wide: 4, link });
  const base = state.me?.base_currency || 'CDF', inBase = key => order => convert(Number(order[key]) || 0, order.currency || base, base);
  const total = key => list.reduce((all, order) => all + inBase(key)(order), 0);
  const biggest = list.reduce((best, order) => (inBase('value')(order) > inBase('value')(best) ? order : best));
  const parts = [['ok', 'On track', ok], ['needs', 'Needs you', needs], ['late', 'Late', late]];
  return block(ctx, 'orders', 'Orders', null, [
    h('p', { class: 'mdb-big' }, h('strong', {}, format(list.length, 'number')), h('span', {}, list.length === 1 ? 'open order' : 'open orders')),
    h('div', { class: 'mdb-share', 'aria-hidden': 'true' }, parts.filter(part => part[2]).map(([key, , n]) => h('i', { class: `is-${key}`, style: `flex:${n}` }))),
    h('ul', { class: 'mdb-legend' }, parts.map(([key, label, n]) => h('li', { class: `is-${key}` }, h('i', { 'aria-hidden': 'true' }), h('span', {}, label), h('b', {}, format(n, 'number'))))),
    h('dl', { class: 'mdb-facts' }, [['Value', total('value')], ['Expected margin', total('expected_profit')]].map(([label, value]) => h('div', {}, h('dt', {}, label), h('dd', { title: money(value) }, brief(value))))),
    // One very large order would otherwise pass for the size of them all.
    list.length > 1 && inBase('value')(biggest) > MOSTLY * total('value') ? h('p', { class: 'fd-foot' }, 'Most of it is one order:', ' ', h('a', { href: `#/order/${biggest.id}` }, plain(biggest.number)), ', ', brief(inBase('value')(biggest))) : null
  ], { wide: 4, link });
}

const LINE = { running: ['running', 'Running'], down: ['stopped', 'Stopped'] };
const lineLook = status => LINE[status] || ['idle', 'Idle'];
function plants(ctx, dash, refresh) {
  const link = ['Open plant', '#/plant'], lines = dash.data?.home?.plants || [];
  if (dash.error || !lines.length) return block(ctx, 'plants', 'Plants', null, dash.error ? failed('Plants could not be loaded.', refresh) : empty('No plant lines to show.'), { wide: 4, link });
  const running = lines.filter(line => line.status === 'running').length;
  return block(ctx, 'plants', 'Plants', `${running} of ${lines.length} lines running`, h('ul', { class: 'mdb-plants' }, Object.entries(Object.groupBy(lines, line => shortSite(line.site || 'Plant'))).map(([site, rows]) => h('li', { 'data-key': `p-${site}` }, h('b', {}, plain(site)),
    h('ul', {}, rows.map(line => { const [look, word] = lineLook(line.status); return h('li', { class: `is-${look}` }, h('i', { 'aria-hidden': 'true' }), h('span', {}, plain(line.name), look === 'stopped' && line.issue ? h('small', {}, plain(line.issue)) : null), h('em', {}, word)); }))))),
  { wide: 4, link });
}

/* ---------- sales ---------- */

const soldInYear = total => [brief(total), ' ', 'in the last 12 months'];
function salesByProduct(ctx, products, refresh) {
  const link = ['Sales report', '#/reports/revenue_by_product'], rows = products.data ? byProduct(products.data, PRODUCTS_SHOWN) : [], total = sum(rows);
  return block(ctx, 'product', 'Sales by product', total ? soldInYear(total) : null, products.error ? failed('Sales could not be loaded right now.', refresh)
    : total ? spendRing(rows, { name: 'Sales by product', share: 'Share of sales' }) : empty('No product has been sold in the last 12 months.'), { wide: 4, link });
}
function topCustomers(ctx, invoices, win, refresh) {
  const link = ['Customers', '#/r/customers'], rows = invoices.data ? byCustomer(invoices.data.rows, win, CUSTOMERS_SHOWN) : [], total = sum(rows), most = Math.max(...rows.map(row => row.value));
  return block(ctx, 'customers', 'Top customers', total ? soldInYear(total) : null, invoices.error ? failed('Sales could not be loaded right now.', refresh)
    : total ? h('ol', { class: 'mdb-bars' }, rows.map(row => h('li', { 'data-key': row.label, title: money(row.value) }, h('span', {}, row.other ? 'Others' : plain(row.label)), h('b', {}, brief(row.value)), h('small', {}, format(Math.round(row.value / total * 100), 'percent')),
      h('div', { 'aria-hidden': 'true' }, h('i', { class: row.other ? 'is-other' : null, style: `width:${Math.max(1, row.value / most * 100)}%` }))))) : empty('No customer has been invoiced in the last 12 months.'), { wide: 4, link });
}

/* ---------- money owed ---------- */

function owed(ctx, { owed_to_us: us, we_owe: we }) {
  const { node, cut } = ageingBars([{ ...us, label: 'Owed to us', href: '#/reports/receivables' }, { ...we, label: 'We owe', href: '#/accounting/bills' }]);
  return block(ctx, 'owed', 'Owed to us and owed by us', 'Unpaid amounts today, by how late they are', [node,
    h('ul', { class: 'fd-legend' }, us.ageing.map((age, i) => h('li', {}, h('i', { class: `fd-key k-age-${i}` }), h('span', {}, age.label)))),
    cut.length ? h('p', { class: 'fd-foot' }, 'One part is drawn shorter than its true length so the rest can be read.') : null], { wide: 4 });
}

export async function mdHome(ctx) {
  const win = window12(), refresh = () => ctx.refresh();
  const [dash, finance, network, invoices, products] = await Promise.all(['/dashboard', '/finance/overview', '/orders/network', '/insights/invoices', `/reports/revenue_by_product?from=${win.from}&to=${win.to}`].map(path => settle(api(path))));
  ctx.state.dash = dash.data;
  const figures = finance.data;
  // Expenses waiting for a decision already stand in the decisions card.
  const deciding = (dash.data?.home?.inbox || []).some(row => row.entity === 'expenses');
  const noMoney = finance.error ? card(null, finance.error.status === 403 ? empty('Ask an administrator for access to the finance figures.') : failed('The money figures could not be loaded.', refresh)) : null;
  return [h('div', { class: 'mdb' }, top(), figures ? headline(figures.kpis) : noMoney,
    h('div', { class: 'fd-page', 'data-key': 'page' },
      figures ? cash(ctx, figures) : null, decisions(ctx, dash, refresh),
      figures ? attention(ctx, figures.attention.filter(row => !(deciding && row.href === REVIEW_EXPENSES))) : null,
      orders(ctx, network, refresh), plants(ctx, dash, refresh),
      salesByProduct(ctx, products, refresh), topCustomers(ctx, invoices, win, refresh), figures ? owed(ctx, figures) : null))];
}
