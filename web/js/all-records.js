// All records: one searchable page that lists every list and screen the signed-in person may open, with one line each.
import { h, state, resource, head, card, empty, nice } from './ui.js';

const GROUPS = [
  ['Selling', [['customers', 'The companies and people you sell to.'], ['quotations', 'Prices offered before an order.'], ['sales_orders', 'Every customer order and where it stands.'], ['dispatches', 'Each shipment and its delivery.'], ['invoices', 'What customers owe and have paid.']]],
  ['Buying and stock', [['suppliers', 'The companies you buy from.'], ['requests', 'Materials asked for, with quotes and budget.'], ['purchase_orders', 'Orders placed with suppliers and what arrived.'], ['supplier_bills', 'Bills from suppliers, matched to what arrived.'], ['items', 'Every material and product.'], ['lots', 'Each batch or lot in stock and its test result.'], ['stock_moves', 'Every movement in and out of stock.']]],
  ['Making', [['production_lines', 'The lines in each plant.'], ['bom_lines', 'What goes into each product.'], ['work_orders', 'Production jobs, planned and done.'], ['tasks', 'Jobs handed to people.']]],
  ['Quality and upkeep', [['specs', 'What each product must measure.'], ['inspections', 'Test results for batches and arrivals.'], ['deviations', 'Things that went off specification.'], ['assets', 'Machines and equipment.'], ['tickets', 'Faults and repair jobs.']]],
  ['People', [['employees', 'Everyone who works here.'], ['attendance', 'Who was in and when.'], ['leave', 'Leave requests and balances.'], ['payroll_runs', 'Each pay period.'], ['payslips', 'What each person was paid.']]],
  ['Money', [['expenses', 'Costs claimed and approved.'], ['payments', 'Money paid and received.'], ['accounts', 'The chart of accounts.'], ['journals', 'Every ledger entry.']]],
  ['Company', [['sites', 'The plants and offices.'], ['departments', 'How people are grouped.']]]
];
const SCREENS = [
  ['Reports', '/reports', 'Numbers for any period, ready to download.', () => state.me?.reports?.length],
  ['Currency', '/currency', 'Exchange rates in use.', () => resource('accounts')?.can.edit],
  ['Users', '/users', 'Who can sign in.', () => state.me?.can?.users],
  ['Roles', '/roles', 'What each job may do.', () => state.me?.can?.roles],
  ['Approval rules', '/rules', 'Who approves what, and up to how much.', () => state.me?.can?.rules],
  ['Integrations', '/integrations', 'Connections to other systems.', () => state.me?.can?.integrations]
];
const cap = text => text[0].toUpperCase() + text.slice(1);
const openable = key => resource(key)?.can?.view || resource(key)?.can?.create;

/** Groups of { label, path, about } for everything this person may open. */
export function recordGroups() {
  const known = new Set(GROUPS.flatMap(([, rows]) => rows.map(([key]) => key)));
  const groups = GROUPS.map(([title, rows]) => ({
    title, places: rows.filter(([key]) => openable(key)).map(([key, about]) => ({ label: cap(nice(resource(key).label)), path: `#/r/${key}`, about }))
  }));
  const other = (state.me?.resources || []).filter(r => !known.has(r.key) && openable(r.key)).map(r => ({ label: cap(nice(r.label)), path: `#/r/${r.key}`, about: 'A list of records.' }));
  const screens = SCREENS.filter(([, , , show]) => show()).map(([label, path, about]) => ({ label, path: `#${path}`, about }));
  return [...groups, { title: 'Other', places: other }, { title: 'Settings and reports', places: screens }].filter(g => g.places.length);
}
export const recordPlaces = () => recordGroups().flatMap(g => g.places);

export function allRecords(ctx) {
  const list = h('div', { class: 'all-groups' });
  const draw = () => {
    const q = (ctx.state.q || '').trim().toLowerCase();
    const groups = recordGroups().map(g => ({ ...g, places: g.places.filter(p => !q || `${p.label} ${p.about} ${g.title}`.toLowerCase().includes(q)) })).filter(g => g.places.length);
    list.replaceChildren(...(groups.length ? groups.map(g => h('section', { class: 'card all-group', 'data-key': `all-${g.title}` }, h('h2', {}, g.title),
      h('ul', { class: 'all-list' }, g.places.map(p => h('li', {}, h('a', { href: p.path }, h('b', {}, p.label), h('small', {}, p.about))))))) : [card(null, empty(`Nothing matches "${ctx.state.q}". Try a shorter word.`))]));
  };
  draw();
  const search = h('input', { type: 'search', class: 'all-search', value: ctx.state.q || '', placeholder: 'Type to narrow the list', 'aria-label': 'Search all records', oninput: e => { ctx.state.q = e.target.value; draw(); } });
  return [head('All records', 'Every list you can open, in one place.'), h('label', { class: 'fld all-find' }, 'Search', search), list];
}
