// Role-aware source list. Each profile gets a short set of areas; permissions decide what is inside them.
import { h, state, resource, palette } from './ui.js';
import { recordPlaces } from './all-records.js';
import { icon } from './finance-kit.js';
import { addRecord } from './finance-forms.js';

/** One setting. true: the Managing Director, Plant, Finance and Quality logins see only the short menus below, and the search box follows. false: the earlier full menus. */
export const FOCUSED = true;

const screen = (path, label, allowed = () => true) => ({ path, label, show: () => Boolean(allowed()) });
const records = (key, label) => screen(`/r/${key}`, label, () => resource(key)?.can.view || resource(key)?.can.create);
const report = (key, label) => screen(`/reports/${key}`, label, () => state.me?.reports?.some(r => (r.key ?? r) === key));
const can = name => () => Boolean(state.me?.can?.[name]);
const capability = () => {
  const me = state.me;
  if (!me) return 'worker';
  const has = key => Boolean(resource(key)?.can.view || resource(key)?.can.create);
  if (me.user.level === 1) return 'md';
  if (has('accounts') && has('payroll_runs')) return 'finance';
  if (me.can?.qualityWrite && !me.can?.shift) return 'quality';
  if (me.can?.plant && has('expenses') && has('payroll_runs') === false && has('sales_orders')) return 'plant';
  if (me.can?.equipment && !me.can?.plant) return 'technician';
  if (me.can?.quality && !me.can?.plant) return 'quality';
  if (has('payroll_runs') || has('employees') && me.user.roles?.some(r => /HR/i.test(r.name))) return 'people';
  if (has('purchase_orders') && has('suppliers') && !has('sales_orders')) return 'procurement';
  if (has('sales_orders') && !has('purchase_orders')) return 'sales';
  if (me.can?.plant && has('work_orders') && has('tickets')) return 'operations';
  return 'worker';
};

const work = [screen('/plant', 'Live plant', can('plant')), screen('/schedule', 'Schedule', can('plant')), records('work_orders', 'Work orders'), records('production_lines', 'Lines'), screen('/recipes', 'Recipes', () => resource('bom_lines')?.can.view), records('tasks', 'Tasks')];
const quality = [screen('/charts', 'Control charts', can('quality')), records('specs', 'Specifications'), records('inspections', 'Inspections'), records('deviations', 'Deviations'), records('lots', 'Batches')];
const maintenance = [screen('/equipment', 'Equipment health', can('equipment')), records('assets', 'Assets'), records('tickets', 'Tickets')];
const sales = [records('customers', 'Customers'), records('quotations', 'Quotations'), records('sales_orders', 'Orders'), records('invoices', 'Invoices')];
const supply = [records('requests', 'Requests'), records('purchase_orders', 'Purchase orders'), records('suppliers', 'Suppliers'), records('items', 'Items'), records('lots', 'Batches'), records('stock_moves', 'Movements')];
const people = [records('employees', 'People'), records('attendance', 'Attendance'), records('leave', 'Leave'), records('payroll_runs', 'Payroll'), records('payslips', 'Payslips')];
const freight = screen('/freight', 'Freight & Dispatch');
const currency = screen('/currency', 'Currency', () => resource('accounts')?.can.edit);
const finance = [records('expenses', 'Expenses'), records('payments', 'Payments'), records('accounts', 'Accounts'), records('journals', 'Ledger entries'), records('supplier_bills', 'Supplier bills'), currency, screen('/reports', 'Reports', () => state.me?.reports?.length)];
const admin = [screen('/users', 'Users', can('users')), screen('/roles', 'Roles', can('roles')), screen('/rules', 'Approval rules', can('rules')), records('sites', 'Sites'), records('departments', 'Departments'), screen('/integrations', 'Integrations', can('integrations'))];
const orders = screen('/network', 'Order network', () => resource('sales_orders')?.can.view);
const forecast = screen('/forecast', 'Forecast', () => ['md', 'finance', 'plant', 'sales'].includes(capability()));
const network = screen('/geo', 'Network map', () => resource('customers')?.can.view || resource('suppliers')?.can.view);
const reportsAdmin = [screen('/reports', 'Reports', () => state.me?.reports?.length), ...admin];
const area = (label, color, tabs, show = () => true) => [label, color, tabs, show];
const finances = () => Boolean(state.me?.can?.finance);
/* An area that opens in the menu itself: each page has its own icon, and a + where a new record can be added from there. */
const nested = (label, color, mark, pages) => Object.assign(area(label, color, pages), { mark });
const page = (path, label, mark, add = null, allowed = finances) => ({ ...screen(path, label, allowed), mark, add });
const recordPage = (key, label, mark) => ({ ...records(key, label), mark, add: resource(key)?.can.create ? key : null });
const moneyArea = () => area('Finance', 'var(--green)', [screen('/finance', 'Dashboard', finances), screen('/money', 'Money by order', finances), screen('/reports', 'Reports', () => state.me?.reports?.length)]);
const accounting = () => nested('Accounting', 'var(--green)', 'invoice', [
  page('/accounting/estimates', 'Estimates', 'estimate', 'estimates'), page('/accounting/received', 'Estimates received', 'received'), page('/accounting/invoices', 'Invoices', 'invoice', 'invoices'), page('/accounting/bills', 'Invoices received', 'bill'),
  page('/accounting/income', 'Income', 'income', 'income'), page('/expenses', 'Expenses', 'expense', 'expenses'), page('/accounting/recurring', 'Recurring expenses', 'recurring', 'recurring'), page('/accounting/payments', 'Payments', 'payment', 'payments'),
  page('/accounting/hours', 'Billable hours', 'hours', 'hours'), page('/accounting/freight', 'Procurement freight', 'freight')]);
const organization = () => nested('Organization', 'var(--blue)', 'globe', [
  recordPage('sites', 'Manage', 'globe'), recordPage('assets', 'Equipment', 'gear'), recordPage('items', 'Inventory', 'box'), recordPage('tags', 'Tags', 'tag'), recordPage('suppliers', 'Vendors', 'truck'), recordPage('purchase_orders', 'Purchase orders', 'receipt'),
  recordPage('departments', 'Departments', 'briefcase'), recordPage('employees', 'Teams', 'people'), recordPage('budgets', 'Budgets', 'chart')]);
const myExpenses = () => area('Expenses', 'var(--amber)', [screen('/expenses', 'Expenses')]);

/* The short menus: plain labels, at most four tabs in an area, and every tab is a page that already exists. */
const focusedAreas = () => {
  const home = area('Home', null, [screen('/', 'Home')]);
  const mine = area('Orders', 'var(--blue)', [screen('/network', 'Orders', () => resource('sales_orders')?.can.view)]);
  // The Managing Director's orders in three tabs, so the home page can stay about the whole business.
  const sees = () => resource('sales_orders')?.can.view;
  const orderTabs = area('Orders', 'var(--blue)', [screen('/progress', 'Order progress', sees), screen('/network', 'All orders', sees), screen('/order-charts', 'Order charts', sees)]);
  const approvals = area('Approvals', 'var(--amber)', [screen('/approvals', 'Approvals')]);
  const recipes = area('Recipes', 'var(--green)', [screen('/recipes', 'Recipes', () => resource('bom_lines')?.can.view)]);
  return {
    md: [home, moneyArea(), accounting(), orderTabs, approvals,
      area('Plants and forecast', 'var(--red)', [screen('/plant', 'Live plant', can('plant')), screen('/schedule', 'Schedule', can('plant')), screen('/forecast', 'Forecast')]),
      area('Map', 'var(--blue)', [screen('/geo', 'Map', () => resource('customers')?.can.view || resource('suppliers')?.can.view), freight]),
      recipes, organization(), area('All records', 'var(--mute)', [screen('/all', 'All records')])],
    plant: [home, mine,
      area('Materials and purchasing', 'var(--amber)', [records('requests', 'Requests'), records('purchase_orders', 'Purchase orders'), records('items', 'Materials'), records('lots', 'Batches')]),
      area('Production', 'var(--red)', [screen('/plant', 'Live plant', can('plant')), screen('/schedule', 'Schedule', can('plant')), records('work_orders', 'Work orders'), records('production_lines', 'Lines')]),
      area('Dispatch', 'var(--green)', [freight, records('dispatches', 'Shipments'), report('unbilled_dispatches', 'Not yet billed')]),
      myExpenses(), recipes],
    finance: [home, moneyArea(), accounting(), mine, approvals,
      area('Supplier bills', 'var(--amber)', [records('supplier_bills', 'Supplier bills'), records('purchase_orders', 'Purchase orders'), report('today_purchases', "Today's purchases")]),
      organization()],
    quality: [home, mine,
      area('Incoming materials', 'var(--amber)', [records('lots', 'Received stock'), records('stock_moves', 'Movements')]),
      area('Batch testing', 'var(--green)', [records('inspections', 'Tests'), screen('/charts', 'Control charts', can('quality')), records('deviations', 'Deviations'), records('specs', 'Specifications')]),
      myExpenses(), recipes]
  };
};

const areasFor = () => {
  const k = capability();
  const focused = FOCUSED && focusedAreas()[k];
  if (focused) return focused;
  const home = area('Home', null, [screen('/', 'Overview')]);
  const decisions = area('Decisions', 'var(--amber)', [screen('/approvals', 'Approvals', () => state.approvals?.visible)]);
  const reports = area('Reports', 'var(--blue)', [screen('/reports', 'Reports', () => state.me?.reports?.length)]);
  const by = {
    md: [area('Network', 'var(--blue)', [orders, screen('/', 'Overview'), forecast, network]), decisions, area('Operations', 'var(--red)', work, can('plant')), area('Commercial', 'var(--blue)', [...sales, ...supply]), area('People & Finance', 'var(--amber)', [...people, ...finance]), area('Reports & Admin', 'var(--green)', reportsAdmin)],
    finance: [home, decisions, area('Close', 'var(--green)', [orders, forecast, ...finance, ...sales]), area('Supply', 'var(--amber)', [...supply, network]), area('People', 'var(--blue)', people), reports],
    procurement: [home, decisions, area('Supply', 'var(--green)', [...supply, records('supplier_bills', 'Supplier bills')]), area('Operations', 'var(--red)', work), area('Inventory', 'var(--amber)', [records('items', 'Items'), records('lots', 'Batches'), records('stock_moves', 'Movements')]), reports],
    quality: [home, area('Quality', 'var(--green)', quality), area('Operations', 'var(--red)', work), area('Supply', 'var(--amber)', [records('items', 'Items'), records('lots', 'Batches'), records('requests', 'Requests')]), reports],
    people: [home, decisions, area('People', 'var(--amber)', people), reports],
    sales: [home, area('Sales', 'var(--blue)', [orders, ...sales, forecast]), area('Supply', 'var(--amber)', [records('items', 'Items'), records('lots', 'Batches')]), reports],
    plant: [home, area('Operations', 'var(--red)', [orders, ...work, forecast]), area('Quality', 'var(--green)', quality), area('Maintenance', '#8b5cf6', maintenance), area('Supply', 'var(--amber)', supply), area('People', 'var(--blue)', people)],
    operations: [home, area('Shift', 'var(--red)', work), area('Quality', 'var(--green)', quality), area('Maintenance', '#8b5cf6', maintenance), area('People', 'var(--amber)', people), reports],
    technician: [home, area('Maintenance', '#8b5cf6', maintenance), area('Supply', 'var(--amber)', [records('requests', 'Requests'), records('items', 'Items')]), area('People', 'var(--blue)', [records('attendance', 'Attendance'), records('leave', 'Leave')])],
    worker: [home, area('My work', 'var(--red)', [records('work_orders', 'My jobs'), records('tasks', 'My tasks')]), area('Maintenance', '#8b5cf6', [records('tickets', 'Faults'), records('assets', 'Machines')]), area('People', 'var(--amber)', [records('attendance', 'Attendance'), records('leave', 'Leave'), records('payslips', 'Payslips')])]
  };
  // Everyone can add an expense, whatever the role.
  return [...(by[k] || by.worker), myExpenses()];
};

const visible = () => areasFor().map(found => { const [label, color, tabs, show] = found; return { label, color, mark: found.mark, tabs: tabs.filter(t => t.show()), show }; }).filter(g => g.show() && g.tabs.length);
const isFocused = () => FOCUSED && Boolean(focusedAreas()[capability()]);

const OPEN = 'erp-menu-open';
const openGroups = () => { try { return new Set(JSON.parse(localStorage.getItem(OPEN)) ?? ['Accounting']); } catch { return new Set(['Accounting']); } };
function groupMenu(g) {
  const isOpen = openGroups().has(g.label);
  const toggle = e => {
    const box = e.currentTarget.closest('.nav-group'), now = box.classList.toggle('is-open'), saved = openGroups();
    e.currentTarget.setAttribute('aria-expanded', String(now));
    now ? saved.add(g.label) : saved.delete(g.label);
    localStorage.setItem(OPEN, JSON.stringify([...saved]));
  };
  return h('div', { class: `nav-group ${isOpen ? 'is-open' : ''}`, 'data-area': g.label },
    h('button', { class: 'nav-group-head', type: 'button', style: `--c:${g.color}`, 'aria-expanded': String(isOpen), onclick: toggle }, icon(g.mark), g.label, icon('down', 13)),
    h('div', { class: 'nav-sub' }, g.tabs.map(tab => h('div', { class: 'nav-row' },
      h('a', { href: `#${tab.path}`, 'data-paths': tab.path }, icon(tab.mark, 14), tab.label),
      tab.add ? h('button', { class: 'nav-add', type: 'button', 'aria-label': `Add: ${tab.label}`, title: 'Add', onclick: () => addRecord(tab.add) }, icon('plus', 13)) : null))));
}

export function menu() {
  return h('nav', { 'aria-label': 'Modules' }, visible().map(g => g.mark ? groupMenu(g) :
    h('a', { href: `#${g.tabs[0].path}`, style: g.color ? `--c:${g.color}` : null, 'data-paths': g.tabs.map(t => t.path).join(' '), 'data-area': g.label }, g.label,
      g.tabs[0].path === '/approvals' && state.approvals?.count ? h('span', { class: 'count' }, state.approvals.count) : null)));
}

export function refreshMenu() {
  const old = document.querySelector('.side nav');
  if (old) old.replaceWith(menu());
}

export function dock(more) {
  return h('nav', { class: 'dock', 'aria-label': 'Main' }, visible().filter(g => g.label !== 'Reports').slice(0, 4).map(g =>
    h('a', { href: `#${g.tabs[0].path}`, 'data-paths': g.tabs.map(t => t.path).join(' ') }, g.label === 'Home' ? 'Home' : g.label)), h('button', { class: 'more', type: 'button', onclick: more }, 'More'));
}

const UNDER = { trace: '/r/lots', order: '/network' };
const covers = (path, route) => (path === '/' ? route === '/' : `${route}/`.startsWith(`${path}/`));
// A page no menu names was reached by the Managing Director from All records, so that is where it belongs.
const effective = route => {
  const at = UNDER[route.split('/')[1]] ?? route;
  if (FOCUSED && capability() === 'md' && !visible().some(g => g.tabs.some(t => covers(t.path, at)))) return '/all';
  return at;
};

export function markNav(route) {
  const at = effective(route);
  for (const link of document.querySelectorAll('.side nav a, .dock a')) {
    const on = link.dataset.paths.split(' ').some(p => covers(p, at));
    on ? link.setAttribute('aria-current', 'page') : link.removeAttribute('aria-current');
  }
}

export function tabBar(route) {
  const at = effective(route);
  const group = visible().find(g => g.tabs.some(t => covers(t.path, at)));
  if (!group || group.mark || group.tabs.length < 2) return null;
  return h('nav', { class: 'tabs', 'aria-label': `${group.label} sections` }, group.tabs.map(t => h('a', { class: 'tab', href: `#${t.path}`, 'aria-current': covers(t.path, at) ? 'page' : null }, t.label)));
}

/** The toolbar title: the area the page belongs to, in plain words. */
export function areaTitle(route) {
  const group = visible().find(g => g.tabs.some(t => covers(t.path, UNDER[route.split('/')[1]] ?? route)));
  if (group) return group.label;
  const [page, key] = route.split('/').filter(Boolean);
  const text = String((page === 'r' ? key : page) || 'VISIO-IT').replaceAll('_', ' ');
  return text[0].toUpperCase() + text.slice(1);
}

// With the short menus, the search box opens only what the menus (and, for the Managing Director, All records) offer.
palette.source = () => {
  if (!isFocused()) return null;
  const entries = visible().flatMap(g => g.tabs.map(t => ({ label: `Open ${t.label}`, path: `#${t.path}` })));
  if (capability() === 'md') entries.push(...recordPlaces().map(p => ({ label: `Open ${p.label}`, path: p.path })));
  const seen = new Set();
  return entries.filter(e => !seen.has(e.path) && seen.add(e.path));
};
