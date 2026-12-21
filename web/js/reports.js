// Report catalogue, a single report, and lot traceability.
import { h, api, state, attempt, toast, table, chip, nice, format, head, card, empty, notice, tabUrl } from './ui.js';
import { meters } from './viz.js';

// Report rows may point at their order; orders open their progress view.
const orderHref = href => (typeof href === 'string' ? href.replace(/^#\/r\/sales_orders\/(\d+)/, '#/order/$1') : null);

function catalogue() {
  const groups = Object.groupBy(state.me.reports, r => r.module);
  return [head('Reports'), h('div', { class: 'grid' }, Object.entries(groups).map(([m, list]) =>
    card(m === 'hr' ? 'HR' : nice(m).replace(/^./, c => c.toUpperCase()), h('ul', { class: 'list' }, list.map(r =>
      h('li', {}, h('a', { href: `#/reports/${r.key}` }, r.title), r.export ? h('span', { class: 'mute' }, 'PDF · Excel · CSV') : null))))))];
}

function siteFilter(q, sites, refresh) {
  const createOrders = () => confirm('Create draft purchase orders for all suggested quantities?') && attempt(async () => {
    const r = await api('/mrp/orders', { method: 'POST', body: { site_id: q.site_id } });
    toast(r.created.length ? `Drafts created: ${r.created.join(', ')}` : 'Nothing needs ordering');
    await refresh();
  });
  return [
    h('label', { class: 'fld' }, 'Site', h('select', { value: q.site_id, onchange: e => { q.site_id = e.target.value; refresh(); } }, sites.map(x => h('option', { value: x.id }, x.label)))),
    state.me.can.mrp ? h('button', { class: 'btn pri', onclick: createOrders }, 'Create draft purchase orders') : null
  ];
}

export async function reports(ctx) {
  const [key] = ctx.args;
  if (!key) return catalogue();
  const def = state.me.reports.find(r => r.key === key);
  if (!def) return notice("You don't have access", `Ask ${state.me.user.roles?.map(r => r.name).join(', ') || 'an administrator'} if you need this report.`);

  const today = new Date().toLocaleDateString('en-CA');
  const bySite = key === 'material_plan';
  const sites = bySite ? await api('/lookup/sites') : null;
  const q = (ctx.state.q ??= bySite ? { site_id: state.me.user.site_id || sites[0]?.id || '' } : { from: today.slice(0, 4) + '-01-01', to: today });
  const report = await api(`/reports/${key}?${new URLSearchParams(q)}`);
  const amount = report.columns.find(c => c.type === 'money');
  const label = report.columns.find(c => c.type === 'text');
  const date = (name, text) => h('label', { class: 'fld' }, text, h('input', { type: 'date', value: q[name], onchange: e => { q[name] = e.target.value; ctx.refresh(); } }));
  const download = fmt => location.assign(tabUrl(`/api/reports/${key}?${new URLSearchParams({ ...q, format: fmt })}`));

  return [
    head(def.title, null,
      def.export ? ['csv', 'xlsx', 'pdf'].map(f => h('button', { class: 'btn sm', onclick: () => download(f) }, f.toUpperCase())) : null,
      h('button', { class: 'btn sm', onclick: () => print() }, 'Print')),
    h('div', { class: 'tools' }, sites ? siteFilter(q, sites, ctx.refresh) : [date('from', 'From'), date('to', 'To')]),
    h('div', { class: 'stack-v' },
      amount && label && report.rows.length > 1 && report.rows.length <= 15
        ? card(amount.label, meters(report.rows.map(x => ({ label: x[label.key], value: Math.max(0, x[amount.key]) })), true)) : null,
      card(report.title, empty(report.subtitle), table(report.columns, report.rows, { totals: report.totals, href: row => orderHref(row.href) })))
  ];
}

/* ---------- traceability ---------- */

const node = (title, sub) => h('div', { class: 'node' }, h('b', {}, title), h('small', {}, sub));

export async function trace(ctx) {
  const [id] = ctx.args;
  const t = await api(`/trace/${id}`);
  return [
    head(`Trace lot ${t.lot.code}`, null, h('a', { class: 'btn', href: `#/r/lots/${id}` }, 'Open lot')),
    h('section', { class: 'card gapb' }, h('div', { class: 'genealogy' },
      h('div', {}, h('h3', {}, 'Materials used'), t.inputs.length ? t.inputs.map(i => node(i.item, i.lot)) : h('div', { class: 'node' }, 'Received from supplier')),
      h('span', { class: 'arrow' }, '→'),
      h('div', {}, h('h3', {}, t.work_order || 'Stock lot'), h('div', { class: 'node main' }, h('b', {}, t.lot.code), h('small', {}, t.lot.item), chip(t.lot.status))),
      h('span', { class: 'arrow' }, '→'),
      h('div', {}, h('h3', {}, 'Customers'), t.shipments.length ? t.shipments.map(x => node(x.customer, `${format(x.qty, 'number')} ${t.lot.uom} · ${x.sales_order}`)) : h('div', { class: 'node' }, 'Not shipped yet')))),
    h('div', { class: 'grid' },
      card('Made from', table([{ key: 'item', label: 'Material' }, { key: 'lot', label: 'Lot consumed' }, { key: 'qty', label: 'Quantity', type: 'number' }, { key: 'uom', label: 'Unit' }, { key: 'supplier', label: 'Supplier' }], t.inputs)),
      card('Went to', table([{ key: 'customer', label: 'Customer' }, { key: 'sales_order', label: 'Order' }, { key: 'qty', label: `Quantity (${t.lot.uom})`, type: 'number' }, { key: 'date', label: 'Date' }], t.shipments))),
    h('p', {}, `${t.lot.item}. Still in the warehouse: ${format(t.lot.qty, 'number')} ${t.lot.uom} `, chip(t.lot.status))
  ];
}
