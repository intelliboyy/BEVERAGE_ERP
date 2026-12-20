// Role-specific home surfaces. The payload stays compatible with the original dashboard fields.
import { h, api, state, attempt, dialog, format, short, nice, chip, head, card, empty, sparkline, bullet, lane, timeline, stepper, heatStrip } from './ui.js';
import { onePlant } from './plant-switch.js';
import { refreshMenu } from './nav.js';
import { mdHome } from './md-home.js';
import { roleHome } from './role-home.js';
import { homeChartsSection, loadHomeCharts } from './home-charts.js';

const item = (row, path = null) => h('li', { class: 'row-item' }, h(path ? 'a' : 'div', { class: 'row-main', href: path ? `#/r/${path}/${row.id}` : null }, h('b', {}, row.title || row.name || `#${row.id}`), row.sub ? h('small', {}, row.sub) : null), row.status ? chip(row.status) : null, h('span', { class: 'chevron', 'aria-hidden': 'true' }, '›'));
const listCard = (title, rows = [], path, emptyText = 'Nothing needs attention.') => card(title, rows.length ? h('ul', { class: 'list' }, rows.map(row => item(row, path || row.link))) : empty(emptyText));
async function assignTask(row, refresh) {
  const people = await api('/lookup/people');
  const select = h('select', { value: row.assignee_id ?? '' }, h('option', { value: '' }, 'Unassigned'), people.map(person => h('option', { value: person.id }, person.label)));
  dialog(`Assign ${row.title}`, h('label', { class: 'fld' }, 'Person', select), async () => {
    if (!select.value) throw new Error('Choose a person first.');
    await api(`/r/tasks/${row.id}`, { method: 'PATCH', body: { version: row.version, assignee_id: Number(select.value) } });
    refresh();
  }, 'Assign');
}
const taskList = (title, rows, refresh) => card(title, rows.length ? h('ul', { class: 'list' }, rows.map(row => {
  const node = item(row, 'tasks');
  node.insertBefore(h('button', { class: 'btn sm', type: 'button', onclick: () => attempt(() => assignTask(row, refresh)) }, 'Assign'), node.lastElementChild);
  return node;
})) : empty('No open tasks.'));
const kpiRail = (rows, home) => h('div', { class: 'metric-strip' }, rows.map(k => {
  const series = home?.metricSeries?.[k.label] || [];
  const current = series.at(-1)?.value;
  const first = series[0]?.value;
  const delta = current != null && first != null ? current - first : null;
  return h('div', { class: `metric ${k.tone || ''}` }, h('div', { class: 'metric-label' }, h('span', {}, k.label), h('b', {}, k.format === 'money' ? short(k.value) : format(k.value, k.format))), h('small', {}, k.hint || (delta == null ? 'Current' : `${delta >= 0 ? '+' : ''}${format(delta, k.format)}`)), series.length ? sparkline(series, k.tone === 'bad' ? 'var(--red)' : 'var(--blue)', k.format) : null);
}));

function pulse(home) {
  return h('div', { class: 'pulse-grid' }, home.pulse?.map(p => card(p.title, p.type === 'compare' ? h('div', { class: 'cash-bars' }, p.data.map(d => h('div', {}, h('span', {}, d.label), h('i', { style: `width:${Math.max(3, Math.abs(d.value) / Math.max(1, ...p.data.map(x => Math.abs(x.value))) * 100)}%` }), h('b', {}, short(Math.abs(d.value)))))) : p.type === 'stock' ? h('div', { class: 'bullet-list' }, p.data.slice(0, 5).map(d => h('div', {}, h('span', {}, d.label), bullet(d.value, d.target || 0, 'reorder')))) : sparkline(p.data, p.format === 'money' ? 'var(--green)' : 'var(--blue)', p.format))) || empty('No pulse data yet.'));
}

function renderReplenishment(d) {
  return [head(d.home.title, d.home.subtitle), h('div', { class: 'lane-board' }, d.home.lanes.map(l => lane(l.label, l.rows, row => h('a', { class: 'lane-item', href: `#/r/${row.po_id ? 'purchase_orders' : 'requests'}/${row.id}` }, h('b', {}, row.title), h('small', {}, `${row.supplier || row.sub || 'Request'} · ${row.date || 'date pending'}`), row.status ? chip(row.status) : null)))),
    h('div', { class: 'home-grid' }, card('Stock cover at risk', h('div', { class: 'bullet-list' }, d.home.risk.slice(0, 7).map(x => h('div', {}, h('span', {}, x.label), bullet(x.value, x.target, 'reorder'))))), card('Supplier ETA', timeline(d.home.etas)))];
}

function renderPeople(d) {
  const days = [...new Set(d.home.attendance.map(x => x.date))].slice(-14);
  const names = [...new Set(d.home.attendance.map(x => x.name))];
  const rows = names.map(name => ({ label: name, values: Object.fromEntries(days.map(day => [day, d.home.attendance.find(x => x.name === name && x.date === day)?.status === 'present' ? 'present' : 'empty'])) }));
  return [head(d.home.title, d.home.subtitle), kpiRail([{ label: 'Headcount', value: d.home.headcount, format: 'number' }, { label: 'Present today', value: d.home.present, format: 'number', tone: 'good' }], d.home), h('div', { class: 'home-grid people-grid' }, card('Attendance · last 14 days', heatStrip(rows, days)), listCard('Leave queue', d.home.leave, 'leave'), card('Payroll', h('p', {}, d.home.payroll.note), stepper(d.home.payroll.rows.map(r => ({ label: r.period, state: r.status === 'paid' ? 'done' : 'on', note: nice(r.status) })))) )];
}

function renderCashflow(d) {
  return [head(d.home.title, d.home.subtitle), h('div', { class: 'lane-board cashflow-board' }, d.home.lanes.map(l => lane(nice(l.label), l.rows, row => h('a', { class: 'lane-item', href: `#/r/sales_orders/${row.id}` }, h('b', {}, row.title), h('small', {}, `${row.account} · ${short(row.amount)}`), chip(row.status))))), h('div', { class: 'home-grid' }, listCard('Orders to fulfil today', d.home.fulfil, 'sales_orders'), card('Top accounts', h('div', { class: 'cash-bars' }, d.home.accounts.slice(0, 6).map(a => h('div', {}, h('span', {}, a.label), h('i', { style: `width:${Math.max(3, Math.abs(a.value) / Math.max(1, ...d.home.accounts.slice(0, 6).map(x => Math.abs(x.value))) * 100)}%` }), h('b', {}, short(Math.abs(a.value))))))))];
}

function renderOperations(d, ctx) {
  const plant = onePlant(d.lines, ctx.refresh);
  const isShift = d.home.kind === 'shift';
  const lanes = ['planned', 'in_progress', 'completed'].map(status => lane(status === 'in_progress' ? 'Running' : status === 'completed' ? 'Done today' : 'Planned', d.home.schedule.filter(r => r.status === status), row => h('a', { class: 'lane-item', href: `#/r/work_orders/${row.id}` }, h('b', {}, row.title), h('small', {}, row.sub || ''), chip(row.status))));
  const body = isShift ? [card('Current shift', h('div', { class: 'shift-header' }, h('b', {}, 'Day shift'), h('span', {}, new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })), chip('in_progress'))), h('div', { class: 'lane-board shift-board' }, lanes), taskList('Tasks to assign', d.home.tasks, ctx.refresh) ] : [d.home.exceptions.length ? card('Exceptions first', timeline(d.home.exceptions)) : null, card('Live plant', plant.switcher, lineMap(plant.lines, { onSelect: l => (location.hash = `#/plant?line=${l.id}`) })), card("Today's schedule", timeline(d.home.schedule)), listCard('Open tasks', d.home.tasks, 'tasks')];
  return [head(d.home.title, d.home.subtitle), ...body.filter(Boolean)];
}

function renderDispatch(d) {
  const tickets = d.home.tickets.map(t => {
    const actions = h('div', { class: 'acts' }, h('a', { class: 'btn sm pri', href: `#/r/tickets/${t.id}` }, 'Start / close'));
    return h('article', { class: 'ticket-card' }, h('div', {}, h('b', {}, t.title), h('small', {}, `${t.asset} · ${t.sub}`)), chip(t.status), actions);
  });
  const health = card('Asset health', h('div', { class: 'plant-strip' }, d.home.assets.map(a => h('span', { class: `plant-pill ${a.status}` }, h('i', {}), a.name))));
  return [head(d.home.title, d.home.subtitle, h('a', { class: 'btn sm', href: '#/r/attendance' }, 'Attendance')), h('div', { class: 'ticket-board' }, tickets), h('div', { class: 'home-grid' }, health, card('PM due next', timeline(d.home.pm)))];
}

function renderWorker(d, ctx) {
  const clock = d.home.clock;
  const punch = () => attempt(async () => { await api('/clock', { method: 'POST', body: {} }); ctx.refresh(); });
  const jobSteps = d.home.job ? ['planned', 'in_progress', 'completed'].map(status => ({ label: nice(status), state: d.home.job.status === status ? 'on' : ['planned', 'in_progress', 'completed'].indexOf(status) < ['planned', 'in_progress', 'completed'].indexOf(d.home.job.status) ? 'done' : '', note: status === d.home.job.status ? 'Current status' : null })) : [];
  return [head(d.home.title, d.home.subtitle), h('div', { class: 'worker-grid' }, card('My shift', h('div', { class: 'clock-card' }, h('b', {}, clock?.check_in ? clock.check_out ? 'Shift complete' : clock.check_in : 'Not clocked in'), h('button', { class: 'btn pri clock-btn', disabled: Boolean(clock?.check_out), onclick: punch }, clock?.check_in ? 'Clock out' : 'Clock in'))), card('Current job', d.home.job ? h('div', { class: 'job-card' }, h('b', {}, d.home.job.title), h('small', {}, d.home.job.sub), stepper(jobSteps)) : empty('No job assigned yet.')), listCard('My tasks', d.home.tasks, 'tasks'), h('div', { class: 'worker-actions' }, h('button', { class: 'btn danger', onclick: () => location.hash = '#/r/tickets' }, 'Report a machine fault'), h('a', { class: 'btn', href: d.home.leave.link }, d.home.leave.label)) )];
}

/** The menu shows Approvals, and how many wait, from what the dashboard says. */
function syncApprovals(d) {
  const next = { visible: Boolean(d?.home?.approvals?.count || d?.home?.approvals?.history), count: d?.home?.approvals?.count || 0 };
  if (state.approvals.visible !== next.visible || state.approvals.count !== next.count) { state.approvals = next; refreshMenu(); }
}

const ROLE_HOMES = new Set(['command', 'close', 'release']);

export async function dashboard(ctx) {
  if (state.me.user.level === 1) { const view = await mdHome(ctx); syncApprovals(ctx.state.md?.cache?.dash?.data); return view; }
  const [d, charts] = await Promise.all([api('/dashboard'), loadHomeCharts()]);
  syncApprovals(d);
  if (!d.home) return [head(`Hello, ${state.me.user.name.split(' ')[0]}`), empty('Your dashboard is loading.')];
  if (ROLE_HOMES.has(d.home.kind)) return roleHome(d, ctx);
  const renderers = { replenishment: renderReplenishment, people: renderPeople, cashflow: renderCashflow, shift: renderOperations, dispatch: renderDispatch, 'shift-worker': renderWorker };
  const view = (await renderers[d.home.kind]?.(d, ctx)) || [head(d.home.title), kpiRail(d.kpis, d.home), pulse(d.home)];
  const section = homeChartsSection(charts, state.me?.base_currency);
  if (!section) return view;
  // The operator's clock-in stays first, so the charts go after that board.
  const at = d.home.kind === 'shift-worker' ? view.length : 1;
  return [...view.slice(0, at), section, ...view.slice(at)];
}
