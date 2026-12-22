// Accounting pages (#/accounting/:kind) and the expenses page: tabs, filters, headline figures, table, and the small panels some pages carry.
import { h, api, empty, moneyInput, segmented } from './ui.js';
import { pageHead, periodBar, period, dataTable, figure, icon, statusLabel, mayFinance } from './finance-kit.js';
import { addRecord, addExpense, billHours } from './finance-forms.js';
import { PAGES, tagLine } from './accounting-pages.js';
import { comparePanel, readyToBill, historyView, spendCharts } from './accounting-panels.js';

const TABS = [['browse', 'Browse'], ['search', 'Search'], ['history', 'History']];
const statusOf = (def, row) => def.statusOf?.(row) ?? row.status;
const unique = (rows, pick) => [...new Map(rows.flatMap(pick).filter(Boolean).map(x => [x.id ?? x, x])).values()];
const selectBox = (label, value, options, onchange) => h('select', { 'aria-label': label, value, onchange: e => onchange(e.target.value) }, h('option', { value: '' }, label), options.map(([v, text]) => h('option', { value: v }, text)));

/** Filters live in ctx.state; changing one goes back to the first page. */
function filterTools(ctx, def, rows) {
  const f = ctx.state.filters ??= {};
  const set = key => value => { f[key] = value; ctx.state.view.table && (ctx.state.view.table.page = 1); ctx.refresh(); };
  const statuses = [...new Set(rows.map(r => statusOf(def, r)))];
  const tags = def.tagged ? unique(rows, r => r.tags || []) : [];
  return [statuses.length > 1 ? selectBox('Any status', f.status || '', statuses.map(v => [v, statusLabel(v, def.own)]), set('status')) : null,
    tags.length ? selectBox('Any tag', f.tag || '', tags.map(tag => [String(tag.id), tag.name]), set('tag')) : null,
    def.kind === 'payments' ? selectBox('Money in and out', f.dir || '', [['in', 'Money in'], ['out', 'Money out']], set('dir')) : null];
}
const applyFilters = (def, rows, f = {}) => rows.filter(r => (!f.status || statusOf(def, r) === f.status) && (!f.tag || r.tags?.some(t => String(t.id) === f.tag)) && (!f.dir || r.direction === f.dir));

function addButton(def, ctx, can) {
  if (!can || !def.add) return null;
  const open = def.kind === 'expenses' ? () => addExpense({ done: ctx.refresh }) : () => addRecord(def.add, ctx.refresh);
  return h('button', { type: 'button', class: 'btn pri sm', onclick: open }, icon('plus', 14), 'Add');
}

function table(ctx, def, rows, data, env) {
  ctx.state.view = ctx.state[`view-${ctx.state.tab || 'browse'}`] ??= {};
  const shown = applyFilters(def, rows, ctx.state.filters);
  return [h('div', { class: 'fk-figures' }, def.figures(shown).map(([label, value, opts]) => figure(label, value, opts))),
    dataTable(ctx.state.view, ctx.refresh, { columns: def.columns(env), rows: shown, href: r => r.href, emptyText: def.emptyText || 'Nothing in this period yet.',
      tools: [addButton(def, ctx, data.can_add), ...filterTools(ctx, def, rows)], gridCard: row => [def.card(row), def.tagged ? tagLine(env, row) : null] })];
}

/* ---------- search over every date ---------- */

const haystack = row => [row.number, row.source, row.description, row.notes, row.reference, row.item, row.category, row.order_number, row.supplier, row.employee, row.contact?.name, ...(row.tags || []).map(t => t.name)].filter(Boolean).join(' ').toLowerCase();
function searchForm(ctx, def, rows) {
  const draft = ctx.state.draft ??= {};
  const amount = key => { const input = moneyInput(draft[key]); input.addEventListener('input', () => { draft[key] = input.readBase(); }); return input; };
  const field = (label, control) => h('label', { class: 'ac-field' }, h('span', {}, label), control);
  const q = h('input', { type: 'search', value: draft.q || '', placeholder: 'Number, name, note…', oninput: e => { draft.q = e.target.value; } });
  const status = selectBox('Any status', draft.status || '', [...new Set(rows.map(r => statusOf(def, r)))].map(v => [v, statusLabel(v, def.own)]), v => { draft.status = v; });
  const who = selectBox('Anyone', draft.contact || '', unique(rows, r => (r.contact ? [r.contact.name] : [])).sort().map(n => [n, n]), v => { draft.contact = v; });
  const reset = () => { ctx.state.draft = {}; ctx.state.applied = null; ctx.state['view-search'] = {}; ctx.refresh(); };
  return h('form', { class: 'card ac-search', onsubmit: e => { e.preventDefault(); ctx.state.applied = { ...draft }; ctx.state['view-search'] = {}; ctx.refresh(); } },
    field('Search', q), field('Status', status), field('Contact', who), field('Amount from', amount('from')), field('Amount to', amount('to')),
    h('div', { class: 'ac-search-go' }, h('button', { class: 'btn pri', type: 'submit' }, 'Search'), h('button', { class: 'btn', type: 'button', onclick: reset }, 'Clear')));
}
function matches(def, rows, a) {
  const words = (a.q || '').toLowerCase().split(/\s+/).filter(Boolean);
  const value = r => r.value ?? r.amount;
  return rows.filter(r => words.every(w => haystack(r).includes(w)) && (!a.status || statusOf(def, r) === a.status) && (!a.contact || r.contact?.name === a.contact)
    && (a.from == null || a.from === '' || value(r) >= a.from) && (a.to == null || a.to === '' || value(r) <= a.to));
}

/* ---------- the page frame ---------- */

function frame(ctx, def, tabs, actions = []) {
  return [pageHead(def.title, { crumbs: [['Accounting', '#/accounting']], actions: [...actions, periodBar(ctx.refresh)] }),
    h('div', { class: 'ac-tabs' }, segmented(tabs, ctx.state.tab || 'browse', v => { ctx.state.tab = v; ctx.refresh(); }), ctx.state.tab === 'search' ? h('small', { class: 'mute' }, 'Searches all dates') : null)];
}
const extras = kind => (kind === 'received' ? api('/finance/supplier-quotes') : kind === 'hours' ? api('/finance/accounting').then(r => r.hours || []) : null);
const FREIGHT_NOTE = 'The plant approves the freight cost when it orders the goods. Finance deducts it here.';

async function body(ctx, kind, def, env, charts) {
  const tab = ctx.state.tab || 'browse';
  if (tab === 'history') return historyView(ctx, kind);
  const range = tab === 'browse' ? period() : { from: '', to: '' };
  const [data, extra] = await Promise.all([api(`/finance/accounting/${kind}${range.from ? `?from=${range.from}&to=${range.to}` : ''}`), extras(kind)]);
  Object.assign(env, { canTag: Boolean(data.can_add) && Boolean(def.tagged), canReview: Boolean(data.can_review) });
  if (tab === 'search') {
    const form = searchForm(ctx, def, data.rows);
    return [form, ctx.state.applied ? table(ctx, def, matches(def, data.rows, ctx.state.applied), data, env) : empty('Type something or choose a filter, then press Search. Every date is searched.')];
  }
  return [charts?.(data), kind === 'received' ? comparePanel(extra) : null, kind === 'hours' ? readyToBill(extra, ctx.refresh, billHours) : null,
    kind === 'freight' ? h('p', { class: 'ac-note card' }, icon('truck', 16), FREIGHT_NOTE) : null, table(ctx, def, data.rows, data, env)];
}

export async function accountingPage(ctx) {
  const kind = ctx.args[0] || 'estimates';
  if (kind === 'expenses') return expensesPage(ctx);
  if (!PAGES[kind]) return [pageHead('Accounting', {}), empty('There is no such page.')];
  const def = { ...PAGES[kind], kind };
  if (!mayFinance()) return [pageHead(def.title, { crumbs: [['Accounting', '#/accounting']] }), empty('This page is for Finance.')];
  const env = { ctx, canDeduct: true };
  return h('div', { class: 'ac-page' }, frame(ctx, def, TABS), await body(ctx, kind, def, env));
}

/* ---------- expenses: open to everyone ---------- */

const SCOPE = { own: 'You see the expenses you added yourself.', plant: 'You see the expenses of your plant.' };
export async function expensesPage(ctx) {
  const def = { ...PAGES.expenses, kind: 'expenses' };
  if (ctx.query.get('review') === 'waiting') ctx.state.filters ??= { status: 'waiting' };
  const tabs = TABS.filter(([key]) => key !== 'history' || mayFinance());
  const actions = mayFinance() ? [h('a', { class: 'btn sm', href: '#/r/accounts' }, 'Manage categories')] : [];
  const charts = data => [SCOPE[data.scope] ? h('p', { class: 'mute ac-scope' }, icon('people', 14), SCOPE[data.scope]) : null, spendCharts(data)];
  return h('div', { class: 'ac-page' }, frame(ctx, def, tabs, actions), await body(ctx, 'expenses', def, { ctx }, charts));
}
