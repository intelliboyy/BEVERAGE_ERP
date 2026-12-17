// The menu: one entry per area, with the area's screens as tabs across the top of the page.
import { h, state, resource } from './ui.js';

const screen = (path, label, allowed) => ({ path, label, show: () => Boolean(allowed()) });
const records = (key, label) => screen(`/r/${key}`, label, () => resource(key)?.can.view || resource(key)?.can.create);
const can = name => () => state.me.can[name];

const GROUPS = [
  ['Dashboard', null, [screen('/', 'Dashboard', () => true)]],
  ['Approvals', null, [screen('/approvals', 'Approvals', () => true)]],
  ['Requests', null, [records('requests', 'Requests')]],
  ['Reports', null, [screen('/reports', 'Reports', () => state.me.reports.length)]],
  ['Plant', 'var(--red)', [screen('/plant', 'Live', can('plant')), screen('/schedule', 'Schedule', can('plant')),
    records('work_orders', 'Work orders'), records('production_lines', 'Lines'), records('bom_lines', 'Recipes')]],
  ['Quality', 'var(--green)', [screen('/charts', 'Control charts', can('quality')),
    records('specs', 'Specifications'), records('inspections', 'Inspections'), records('deviations', 'Deviations')]],
  ['Maintenance', '#8b5cf6', [screen('/equipment', 'Equipment health', can('equipment')),
    records('assets', 'Assets'), records('tickets', 'Tickets')]],
  ['Sales', 'var(--blue)', [records('customers', 'Customers'), records('quotations', 'Quotations'), records('sales_orders', 'Orders'), records('invoices', 'Invoices')]],
  ['Purchasing', 'var(--green)', [records('purchase_orders', 'Purchase orders'), records('suppliers', 'Suppliers')]],
  ['Inventory', 'var(--amber)', [records('items', 'Items'), records('lots', 'Lots'), records('stock_moves', 'Movements')]],
  ['People', 'var(--amber)', [records('employees', 'Employees'), records('attendance', 'Attendance'), records('leave', 'Leave'),
    records('payroll_runs', 'Payroll'), records('payslips', 'Payslips'), records('tasks', 'Tasks')]],
  ['Finance', 'var(--blue)', [records('expenses', 'Expenses'), records('payments', 'Payments'), records('accounts', 'Accounts'), records('journals', 'Journals')]],
  ['Admin', 'var(--mute)', [screen('/users', 'Users', can('users')), screen('/roles', 'Roles', can('roles')), screen('/rules', 'Approval rules', can('rules')),
    records('sites', 'Sites'), records('departments', 'Departments'), screen('/integrations', 'Integrations', can('integrations'))]]
];

/* Screens without a tab of their own, and the tab they belong under. */
const UNDER = { trace: '/r/lots' };

const covers = (path, route) => (path === '/' ? route === '/' : `${route}/`.startsWith(`${path}/`));
const visible = () => GROUPS.map(([label, color, tabs]) => ({ label, color, tabs: tabs.filter(t => t.show()) })).filter(g => g.tabs.length);
const effective = route => UNDER[route.split('/')[1]] ?? route;

export function menu() {
  return h('nav', { 'aria-label': 'Modules' }, visible().map(g =>
    h('a', { href: `#${g.tabs[0].path}`, style: g.color ? `--c:${g.color}` : null, 'data-paths': g.tabs.map(t => t.path).join(' ') }, g.label)));
}

/** The phone's bottom bar: the first few areas, and More for the rest. */
export function dock(more) {
  return h('nav', { class: 'dock', 'aria-label': 'Main' },
    visible().filter(g => g.label !== 'Reports').slice(0, 4).map(g =>
      h('a', { href: `#${g.tabs[0].path}`, 'data-paths': g.tabs.map(t => t.path).join(' ') }, g.label === 'Dashboard' ? 'Home' : g.label)),
    h('button', { type: 'button', class: 'more', onclick: more }, 'More'));
}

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
  if (!group || group.tabs.length < 2) return null;
  return h('nav', { class: 'tabs', 'aria-label': `${group.label} sections` }, group.tabs.map(t =>
    h('a', { class: 'tab', href: `#${t.path}`, 'aria-current': covers(t.path, at) ? 'page' : null }, t.label)));
}
