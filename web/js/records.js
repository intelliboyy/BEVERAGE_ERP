// Generic list and detail screens driven by the server's resource metadata.
import { h, api, state, attempt, table, chip, nice, format, head, card, empty, notice, resource, tabUrl, segmented } from './ui.js';
import { openForm, runAction } from './fields.js';
import { insights } from './insights.js';
import { attachments } from './documents.js';

/** Where a record opens: orders open their lifecycle, everything else its plain record. */
export const recordHref = (key, id) => (key === 'sales_orders' ? `#/order/${id}` : `#/r/${key}/${id}`);
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const denied = () => notice("You don't have access", `Ask ${state.me?.user?.roles?.map(r => r.name).join(', ') || 'an administrator'} if you need this area.`);

const column = (r, name) => {
  const f = r.fields.find(x => x.name === name) || r.computed.find(x => x.name === name);
  return { key: name, label: f?.label || nice(name), type: f?.type };
};


/* ---------- list ---------- */

function toolbar(r, q, set) {
  const status = r.fields.find(f => ['status', 'result'].includes(f.name));
  const options = Array.isArray(status?.options) ? status.options : [];
  const active = options.find(o => ['open', 'draft', 'planned', 'released', 'pending_approval', 'pending_finance', 'in_progress', 'confirmed', 'allocated', 'partial', 'quarantine', 'pending'].includes(o));
  const hasDate = r.fields.some(f => ['date', 'datetime'].includes(f.type));
  const date = (key, label) => h('label', { class: 'fld' }, label, h('input', { type: 'date', value: q[key], onchange: e => set(key, e.target.value) }));
  return h('div', { class: 'tools' },
    h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search', value: q.q, oninput: e => set('q', e.target.value) }),
    status && active ? segmented([['active', 'Open'], ['all', 'All']], q['f_' + status.name] === active ? 'active' : 'all', value => set('f_' + status.name, value === 'active' ? active : '')) : status && options.length ? h('select', { 'aria-label': status.label, value: q['f_' + status.name] || '', onchange: e => set('f_' + status.name, e.target.value) },
      h('option', { value: '' }, `All ${status.label.toLowerCase()}`), options.map(o => h('option', { value: o }, nice(o)))) : null,
    hasDate ? [date('from', 'From'), date('to', 'To')] : null);
}

export async function listPage(ctx) {
  const key = ctx.args[0];
  const r = resource(key);
  if (!r) return denied();
  const status = r.fields.find(f => ['status', 'result'].includes(f.name));
  const active = status?.options?.find(o => ['open', 'draft', 'planned', 'released', 'pending_approval', 'pending_finance', 'in_progress', 'confirmed', 'allocated', 'partial', 'quarantine', 'pending'].includes(o));
  const q = (ctx.state.q ??= { page: 1, sort: 'id', dir: 'desc', q: '', from: '', to: '', ['f_' + (status?.name || 'status')]: active || '', ...Object.fromEntries(ctx.query) });
  const query = () => new URLSearchParams(Object.entries(q).filter(([, v]) => v !== '')).toString();

  const set = (name, value) => {
    q[name] = value;
    q.page = 1;
    clearTimeout(ctx.state.timer);
    ctx.state.timer = setTimeout(ctx.refresh, 250);
  };
  const goTo = page => { q.page = page; ctx.refresh(); };
  const sortBy = field => {
    q.dir = q.sort === field && q.dir === 'asc' ? 'desc' : 'asc';
    q.sort = field;
    goTo(1);
  };
  const create = () => attempt(() => openForm(r, null, id => { if (r.can.view) location.hash = recordHref(key, id); else ctx.refresh(); }));

  const title = head(r.label, null,
    r.can.export ? ['csv', 'xlsx', 'pdf'].map(fmt => h('a', { class: 'btn sm', href: '#', onclick: e => { e.preventDefault(); location.assign(tabUrl(`/api/export/${key}?${query()}&format=${fmt}`)); } }, fmt.toUpperCase())) : null,
    r.can.create ? h('button', { class: 'btn pri', onclick: create }, 'New') : null);
  if (!r.can.view) return [title, empty('You can create these records but not browse them.')];

  const [data, summary] = await Promise.all([
    api(`/r/${key}?${query()}`),
    // Charts are an extra: a failure here must not hide the table.
    insights(r).catch(e => console.error(e))
  ]);
  const pages = Math.max(1, Math.ceil(data.total / data.size));
  // A record removed elsewhere can leave us past the last page.
  if (q.page > pages) { q.page = pages; return listPage(ctx); }
  if (ctx.query.get('new') === '1' && r.can.create) { ctx.query.delete('new'); queueMicrotask(create); }
  return [title, h('div', {}, summary), card(null,
    toolbar(r, q, set),
    table(r.list.map(n => column(r, n)), data.rows, { href: row => recordHref(key, row.id), sort: { key: q.sort, dir: q.dir }, onSort: sortBy }),
    h('div', { class: 'pager' }, h('span', { class: 'mute' }, `${data.total} records · page ${data.page} of ${pages}`),
      h('button', { class: 'btn sm', disabled: data.page <= 1, onclick: () => goTo(data.page - 1) }, 'Previous'),
      h('button', { class: 'btn sm', disabled: data.page >= pages, onclick: () => goTo(data.page + 1) }, 'Next')))];
}

/* ---------- detail ---------- */

const flowSteps = (steps, current) => h('ol', { class: 'flow' }, steps.map((step, i) =>
  h('li', { class: step === current ? 'on' : steps.indexOf(current) > i ? 'done' : '' }, nice(step))));

function facts(r, record) {
  return h('dl', { class: 'facts' }, r.fields.filter(f => !f.showFor || f.showFor.includes(record.type)).map(f => {
    const value = record._labels?.[f.name] ?? record[f.name];
    return h('div', {}, h('dt', {}, f.label), h('dd', {}, f.type === 'status' && value ? chip(value) : f.type === 'select' ? cap(nice(value)) || '–' : format(value, f.type)));
  }));
}

function lineTable(r, record) {
  const columns = (r.lines || r.lineView).map(f => ({ key: f.name, label: f.label, type: f.type }));
  if (record.lines.some(l => l.amount != null)) columns.push({ key: 'amount', label: 'Amount', type: 'money' });
  if (record.lines.some(l => l.received_qty != null)) columns.push({ key: 'received_qty', label: 'Received', type: 'number' });
  if (record.lines.some(l => l.shipped_qty != null)) columns.push({ key: 'shipped_qty', label: 'Shipped', type: 'number' });
  return card('Lines', table(columns, record.lines));
}

const tracker = steps => card('Progress', h('ol', { class: 'flow track' }, steps.map(s =>
  h('li', { class: s.state }, h('b', {}, s.label), s.who ? h('small', {}, s.who) : s.state === 'on' ? h('small', {}, 'Waiting') : null, s.note ? h('small', {}, s.note) : null))));

const quoteTable = quotes => card('Supplier quotes', table([
  { key: 'supplier', label: 'Supplier' }, { key: 'unit_price', label: 'Unit price', type: 'money' }, { key: 'lead_days', label: 'Delivery (days)', type: 'number' },
  { key: 'note', label: 'Note' }, { key: 'by_name', label: 'Added by' }], quotes));

const materialCheck = materials => card('Material check', table([
  { key: 'name', label: 'Material' }, { key: 'need', label: 'Needed', type: 'number' }, { key: 'have', label: 'Available', type: 'number' }, { key: 'uom', label: 'Unit' },
  { key: 'short', label: 'State', render: m => chip(m.short ? 'blocked' : 'available') }], materials));

export async function detailPage(ctx) {
  const [key, id] = ctx.args;
  const r = resource(key);
  if (!r) return denied();
  const d = await api(`/r/${key}/${id}`);
  const rec = d.record;

  const run = a => attempt(() => runAction(key, rec, a, out => { if (out.goto) location.hash = out.goto; else ctx.refresh(); }));
  const edit = () => attempt(() => openForm(r, rec, () => ctx.refresh()));
  const remove = () => confirm('Delete this record?') && attempt(async () => { await api(`/r/${key}/${id}`, { method: 'DELETE' }); location.hash = `#/r/${key}`; });
  const title = r.title === 'id' ? `${r.label} #${rec.id}` : String(rec[r.title] ?? rec.id);

  return [
    h('div', { class: 'head' },
      h('div', {}, h('a', { href: `#/r/${key}` }, '← ' + r.label), h('h1', {}, title, ' ', rec.status ? chip(rec.status) : null)),
      h('div', { class: 'acts' },
        d.actions.map((a, i) => h('button', { class: `btn ${a.danger ? 'danger' : i === 0 ? 'pri' : ''}`, 'data-key': `act-${a.key}`, onclick: () => run(a) }, a.label)),
        d.can.edit ? h('button', { class: 'btn', 'data-key': 'edit', onclick: edit }, 'Edit') : null,
        d.can.delete ? h('button', { class: 'btn danger', 'data-key': 'delete', onclick: remove }, 'Delete') : null,
        r.pdf && r.can.export ? [h('a', { class: 'btn', href: tabUrl(`/api/print/${key}/${id}`) }, 'Download PDF'), h('a', { class: 'btn', href: tabUrl(`/api/print/${key}/${id}?inline=1`), target: '_blank', rel: 'noopener' }, 'Print view')] : null,
        key === 'sales_orders' ? h('a', { class: 'btn', href: `#/order/${id}` }, 'Open order progress') : null,
        key === 'inspections' && resource('inspections')?.can.create ? h('button', { class: 'btn', 'data-key': 'retest', onclick: () => attempt(() => openForm(r, null, newId => { location.hash = `#/r/inspections/${newId}`; }, { lot_id: rec.lot_id, site_id: rec.site_id })) }, 'Retest this batch') : null,
        key === 'lots' && rec.status === 'quarantine' && resource('inspections')?.can.create ? h('button', { class: 'btn pri', 'data-key': 'test', onclick: () => attempt(() => openForm(resource('inspections'), null, newId => { location.hash = `#/r/inspections/${newId}`; }, { lot_id: rec.id, site_id: rec.site_id })) }, 'Record a test') : null,
        key === 'lots' && state.me.can.traceability ? h('a', { class: 'btn', href: `#/trace/${id}` }, 'Trace') : null)),
    h('div', { class: 'stack-v' },
      r.flow?.includes(rec.status) ? flowSteps(r.flow, rec.status) : null,
      d.track ? tracker(d.track) : null,
      card(null, facts(r, rec)),
      rec.lines ? lineTable(r, rec) : null,
      d.materials ? materialCheck(d.materials) : null,
      d.quotes && rec.type === 'material' ? quoteTable(d.quotes) : null,
      await attachments(key, id, ctx.refresh))
  ];
}
