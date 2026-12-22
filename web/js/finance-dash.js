// Finance dashboard: one page for the Finance Head and the Managing Director. The most urgent things first, then one chart per question.
import { h, api, format, empty } from './ui.js';
import { t } from './i18n.js';
import { pageHead, period, periodBar, icon, plain } from './finance-kit.js';
import { monthLabel } from './viz.js';
import { brief, trend, cashBars, waterfall, spendRing, budgetBars, ageingBars } from './finance-charts.js';

const money = v => format(v, 'money');
const sum = (rows, key) => rows.reduce((total, r) => total + r[key], 0);
const ATTENTION_SHOWN = 6, RECENT_SHOWN = 7, BEFORE_THE_BOOKS = '2000-01-01';

/** One card: a heading, one plain sentence with the message, the chart, and the same figures as a table. */
export function block(ctx, key, title, message, body, { wide = 12, link = null, table = null } = {}) {
  const open = (ctx.state.open ??= {});
  return h('section', { class: `card fd-block fd-w${wide}`, 'data-key': key, 'aria-labelledby': `fd-${key}` },
    h('header', {}, h('div', {}, h('h2', { id: `fd-${key}` }, title), message ? h('p', {}, message) : null), link ? h('a', { href: link[1] }, link[0]) : null),
    body,
    table ? h('details', { class: 'fd-table', open: Boolean(open[key]), ontoggle: e => { open[key] = e.currentTarget.open; } }, h('summary', {}, 'Show the figures'),
      h('div', {}, h('table', {}, h('thead', {}, h('tr', {}, table[0].map(c => h('th', { scope: 'col' }, c)))), h('tbody', {}, table[1].map(row => h('tr', {}, row.map((c, i) => h(i ? 'td' : 'th', { scope: i ? null : 'row' }, c)))))))) : null);
}

/* ---------- headline figures ---------- */

/** The change in words. `good` says whether the way it went is welcome: more money out is not. */
function change(kpi) {
  const [before] = kpi.series.slice(-2), now = kpi.value;
  if (kpi.key === 'profit' && Math.sign(now) !== Math.sign(before) && before && now) return now < 0 ? { way: 'down', text: 'From a profit to a loss', good: false } : { way: 'up', text: 'From a loss to a profit', good: true };
  const own = kpi.change_pct ?? (before ? (now - before) / Math.abs(before) * 100 : null);
  if (own == null) return { way: 'same', text: 'Nothing to compare with last month', good: null };
  if (Math.abs(own) < 0.05) return { way: 'same', text: 'Same as last month', good: null };
  const up = own > 0;
  return { way: up ? 'up' : 'down', text: [up ? 'Up' : 'Down', ' ', format(Math.abs(own), 'percent'), ' ', kpi.key === 'cash' ? 'since last month' : 'on last month'], good: kpi.key === 'out' ? !up : up };
}
const ARROW = { up: '↑', down: '↓', same: '→' };
export const headline = kpis => h('section', { class: 'card fd-kpis', 'data-key': 'kpis', 'aria-label': 'Main figures' }, kpis.map(kpi => {
  const { way, text, good } = change(kpi);
  return h('a', { class: `fd-kpi ${good === true ? 'is-good' : good === false ? 'is-bad' : ''}`, href: kpi.href, 'data-key': kpi.key },
    h('span', { class: 'fd-kpi-name' }, kpi.label), h('strong', { title: money(kpi.value) }, brief(kpi.value)),
    h('span', { class: 'fd-change' }, h('i', { 'aria-hidden': 'true' }, ARROW[way]), h('span', {}, text)), trend(kpi.series, kpi.label));
}));

/* ---------- needs attention ---------- */

const TONES = { bad: ['alert', 'Urgent'], warn: ['receipt', 'To do'], info: ['hours', 'Good to know'] };
const RANK = ['bad', 'warn', 'info'];
export function attention(ctx, list) {
  const rows = [...list].sort((a, b) => RANK.indexOf(a.tone) - RANK.indexOf(b.tone));
  const shown = ctx.state.all ? rows : rows.slice(0, ATTENTION_SHOWN);
  return block(ctx, 'attention', 'Needs attention', null, rows.length ? [h('ul', { class: 'fd-todo' }, shown.map(row => { const [mark, word] = TONES[row.tone] || TONES.info; return h('li', { 'data-key': row.title }, h('a', { href: row.href, class: `is-${row.tone}` },
    h('span', { class: 'fd-mark-round', role: 'img', 'aria-label': word, title: word }, icon(mark, 15)), h('span', { class: 'fd-todo-text' }, h('b', {}, row.title), h('small', {}, row.detail)), row.amount == null ? null : h('span', { class: 'fd-todo-sum', title: money(row.amount) }, brief(row.amount)))); })),
    rows.length > ATTENTION_SHOWN ? h('button', { type: 'button', class: 'btn sm', onclick: () => { ctx.state.all = !ctx.state.all; ctx.refresh(); } }, ctx.state.all ? 'Show fewer' : 'Show all') : null]
    : empty('Nothing needs your attention right now.'), { wide: 4 });
}

/* ---------- charts ---------- */

const legend = items => h('ul', { class: 'fd-legend' }, items.map(([key, label, value]) => h('li', {}, h('i', { class: `fd-key k-${key}` }), h('span', {}, label), value == null ? null : h('b', {}, brief(value)))));

export function cash(ctx, { cash_flow: flow, today }) {
  const [inn, out] = [sum(flow, 'in'), sum(flow, 'out')], none = !inn && !out;
  return block(ctx, 'cash', 'Money in and out by month', 'Last 12 months. The paler bars are the month still running.', none ? empty('No money has moved in the last 12 months.')
    : [legend([['in', 'Money in', inn], ['out', 'Money out', out], ['net', 'Left over', inn - out]]), cashBars(flow, today.slice(0, 7))],
  { wide: 8, link: ['Cash flow report', '#/reports/cash_flow'], table: none ? null : [['Month', 'Money in', 'Money out', 'Left over', 'In bank at the end'], flow.map(m => [monthLabel(m.month, true), money(m.in), money(m.out), money(m.net), money(m.closing)])] });
}

function profit(ctx, { waterfall: steps }, dates) {
  const sales = steps[0]?.value || 0, left = steps.at(-1)?.value || 0, none = steps.every(r => !r.value);
  const message = none ? dates : [dates, ' · ', left < 0 ? 'Costs were higher than income.' : sales > 0 ? [format(Math.round(left / sales * 100), 'percent'), ' ', 'of sales is left as profit'] : null];
  return block(ctx, 'profit', 'From sales to profit', message, none ? empty('Nothing in this period yet.') : waterfall(steps),
    { wide: 6, link: ['Profit and loss', '#/reports/profit_and_loss'], table: none ? null : [['Step', 'Amount'], steps.map(r => [r.label, money(r.value)])] });
}

function spending(ctx, { spending: list }, dates) {
  const rows = list.filter(r => r.value > 0).sort((a, b) => b.value - a.value), total = sum(rows, 'value');
  return block(ctx, 'spending', 'Where the money goes', dates, rows.length ? spendRing(rows) : empty('Nothing in this period yet.'),
    { wide: 6, table: rows.length ? [['Type of cost', 'Amount', 'Share'], rows.map(r => [r.label, money(r.value), format(r.value / total * 100, 'percent')])] : null });
}

const listed = names => names.flatMap((name, i) => [i ? ', ' : '', name]);
function budget(ctx, { budget: list, today }) {
  const spent = list.filter(r => r.actual > 0).sort((a, b) => b.used_pct - a.used_pct), idle = list.filter(r => r.actual <= 0);
  return block(ctx, 'budget', 'Budget this month', list.length ? [monthLabel(today.slice(0, 7), true), ' · ', brief(sum(list, 'actual')), ' ', 'spent of', ' ', brief(sum(list, 'budget'))] : null,
    list.length ? [spent.length ? budgetBars(spent) : null, spent.length ? legend([['spent', 'Spent'], ['excess', 'Over budget'], ['band', 'Budget']]) : null, idle.length ? h('p', { class: 'fd-foot' }, 'Nothing spent yet:', ' ', listed(idle.map(r => t(r.label)))) : null] : empty('No budget has been set for this month.'),
    { wide: 7, link: ['Budget report', '#/reports/budget_vs_actual'], table: list.length ? [['Type of cost', 'Budget', 'Spent', 'Left', 'Used'], list.map(r => [r.label, money(r.budget), money(r.actual), money(r.left), format(r.used_pct, 'percent')])] : null });
}

/** Names the bill behind a part that had to be drawn cut, so the reader can go and check it. */
function cutNote(cut, bill) {
  if (!cut.length) return null;
  return h('p', { class: 'fd-foot fd-warn' }, icon('alert', 15), h('span', {}, bill
    ? ['One bill, ', h('a', { href: bill.href }, plain(bill.number)), ', is ', brief(bill.due), '. ', 'It is drawn shorter than its true length so the rest can be read.']
    : 'One part is drawn shorter than its true length so the rest can be read.'));
}
function owed(ctx, { owed_to_us: us, we_owe: we }, bill) {
  const sides = [{ ...us, label: 'Owed to us', href: '#/reports/receivables' }, { ...we, label: 'We owe', href: '#/accounting/bills' }];
  const { node, cut } = ageingBars(sides);
  return block(ctx, 'owed', 'Owed to us and owed by us', 'Unpaid amounts today, by how late they are', [node, cutNote(cut, bill), h('table', { class: 'fd-ages' },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Days late'), h('th', { scope: 'col' }, 'Owed to us'), h('th', { scope: 'col' }, 'We owe'))),
    h('tbody', {}, us.ageing.map((a, i) => h('tr', {}, h('th', { scope: 'row' }, h('i', { class: `fd-key k-age-${i}` }), a.label), [a, we.ageing[i]].map(x => h('td', { title: money(x.value) }, x.value ? brief(x.value) : '–'))))))], { wide: 5 });
}

/* ---------- latest movements ---------- */

function recent(ctx, rows) {
  const open = row => e => { if (!e.target.closest('a')) location.hash = row.href; };
  return block(ctx, 'recent', 'Latest money movements', null, rows.length ? h('table', { class: 'fd-moves' },
    h('thead', {}, h('tr', {}, ['Date', 'What', 'Order', 'Amount'].map((c, i) => h('th', { scope: 'col', class: i === 3 ? 'num' : null }, c)))),
    h('tbody', {}, rows.slice(0, RECENT_SHOWN).map(row => h('tr', { 'data-key': row.id, onclick: open(row) },
      h('td', { class: 'fd-date' }, format(row.date, 'date')), h('td', { class: 'fd-what' }, h('a', { href: row.href }, plain(row.description)), row.party ? h('small', {}, plain(row.party)) : null),
      h('td', { class: `fd-order ${row.order_id ? '' : 'is-none'}` }, row.order_id ? h('a', { href: `#/order/${row.order_id}` }, plain(row.order_number)) : '–'),
      h('td', { class: `num fd-sum is-${row.direction}` }, h('i', { 'aria-hidden': 'true' }, row.direction === 'in' ? '↓' : '↑'), h('span', {}, h('small', {}, row.direction === 'in' ? 'In' : 'Out'), ' ', h('b', {}, money(row.direction === 'in' ? row.in : row.out)))))))) : empty('No money has moved yet.'),
  { link: ['All payments', '#/accounting/payments'] });
}

/** Only asked for when one supplier amount dwarfs the rest. The page still works when the bill cannot be read. */
async function largestBill(ageing) {
  const [first, ...rest] = ageing.map(a => a.value).sort((a, b) => b - a);
  if (!(first > 100 * rest.reduce((a, b) => a + b, 0))) return null;
  const bills = await api('/finance/accounting/bills').catch(() => null);
  const top = bills?.rows.reduce((best, row) => (row.due > (best?.due || 0) ? row : best), null);
  return top && top.due > first * 0.9 ? top : null;
}

export async function financeDashboard(ctx) {
  const { unit, from, to } = period();
  // Without a first day the server answers for this year, so "All time" asks from before the books began.
  const data = await api(`/finance/overview?${new URLSearchParams({ from: from || BEFORE_THE_BOOKS, to })}`);
  const bill = await largestBill(data.we_owe.ageing);
  const dates = unit === 'all' ? ['All time'] : [format(from, 'date'), ' – ', format(to, 'date')];
  return [
    pageHead('Finance', { sub: 'Changes are against the same days of last month.', actions: [periodBar(ctx.refresh), h('a', { class: 'btn', href: '#/reports' }, icon('chart'), 'Reports')] }),
    headline(data.kpis),
    h('div', { class: 'fd-page', 'data-key': 'page' }, attention(ctx, data.attention), cash(ctx, data), profit(ctx, data, dates), spending(ctx, data, dates), budget(ctx, data), owed(ctx, data, bill), recent(ctx, data.recent))
  ];
}
