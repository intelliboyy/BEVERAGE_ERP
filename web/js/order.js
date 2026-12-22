import { stageReport, summaryFold, freightPanel, approvalDialog, decorateOrderForm } from './stage-report.js';
// One order, read from its twelve steps: header, the order line, the step you are on, and the money, files, batches and history below.
// Nothing here is typed in as a status; every sentence, button and record comes from the order's own records through the server.
import { h, api, attempt, chip, dialog, empty, format, head, notice, resource, sheet, state, table, tabUrl, toast } from './ui.js';
import { openForm, runAction } from './fields.js';
import { LOOKS, atIndex, createDestination, dueText, lineStops, metroLine } from './metro.js';
import { callAction, chooseQuote, orderStep, quoteForm, receiveGoods, withdrawRecipe } from './order-forms.js';
import { newOrderPage } from './order-new.js';
import { billsByOrder, estimatedProfit, labStories, marginOf } from './order-logic.js';
import { plantName, withUnit } from './units.js';
import { tracking } from './freight.js';
import { dispatchLocations } from './dispatch-locations.js';
import { moneyOverview, moneyPhase } from './money-flow.js';

const NA = 'Not available';
const quantity = (value, uom) => value == null ? NA : withUnit(value, uom, format(value, 'number'));
const money = (value, currency) => value == null ? NA : format(value, 'money', currency).replace(/^([A-Z]{3}) /, '$1\u00a0');
const requestTypes = () => resource('requests')?.fields.find(field => field.name === 'type')?.createOptions || [];
const canCreate = key => resource(key)?.can.create;
const roleText = role => { const text = String(role ?? '').replaceAll('_', ' ').trim(); return text ? text[0].toUpperCase() + text.slice(1).toLowerCase() : ''; };

export function dueLabel(days, date, closedAt = null) {
  if (closedAt) return dueText(null, null, closedAt);
  if (days == null) return date ? `Due ${format(date, 'date')}` : 'Due date unavailable';
  if (days < 0) return `${format(-days, 'number')} ${days === -1 ? 'day' : 'days'} late`;
  if (days === 0) return 'Due today';
  return `Due in ${format(days, 'number')} ${days === 1 ? 'day' : 'days'}`;
}

async function read(path) {
  try { return { data: await api(path) }; } catch (error) { return { error }; }
}

function unavailable(result, subject, refresh) {
  if (result.error.status === 403) return empty(`Ask an administrator for access to ${subject}.`);
  return h('div', { class: 'order-message' }, empty(`${subject[0].toUpperCase() + subject.slice(1)} is unavailable. Try again.`),
    h('button', { type: 'button', class: 'btn sm', onclick: refresh }, 'Retry'));
}

// Keep the gate while opening an action or sending a direct mutation. The shared
// dialog holds it for form submissions once the dialog is open.
function guarded(ctx, task) {
  return () => {
    if (ctx.state.orderBusy || document.querySelector('dialog[open]')) return;
    ctx.state.orderBusy = true;
    return attempt(task).finally(() => { ctx.state.orderBusy = false; });
  };
}

/** The one place a button's action runs, for the order page and the home pages alike. */
export function actionRunner(ctx, record, action, defaults = {}) {
  return guarded(ctx, async () => {
    const done = () => ctx.refresh();
    if (action.kind === 'approval' || record.entity === 'approvals') {
      const id = action.approval_id ?? record.id;
      const approve = action.key === 'approve';
      approvalDialog({ stage: ctx.stage, title: action.label, sales_order_id: ctx.orderId }, approve ? 'approved' : 'rejected', async note => {
        await api(`/approvals/${id}`, { method: 'POST', body: { decision: approve ? 'approved' : 'rejected', note } });
        toast(approve ? 'Approved' : 'Rejected');
        await done();
      });
      return;
    }
    if (record.entity === 'orders') return orderStep({ ...ctx, refresh: done }, record.id, action.key, defaults);
    if (record.entity === 'purchase_orders' && action.key === 'receive') return receiveGoods({ ...ctx, refresh: done }, record);
    if (record.entity === 'requests' && action.key === 'quote') return quoteForm({ ...ctx, refresh: done }, record);
    const detail = await api(`/r/${record.entity}/${record.id}`);
    const liveAction = (detail.actions || []).find(candidate => candidate.key === action.key);
    if (!liveAction) throw new Error('This action is no longer available. Refresh the order.');
    const input = liveAction.input?.map(field => ({ ...field, default: defaults[field.name] ?? field.default }));
    if (!input && ctx.orderId) return dialog(action.label, summaryFold(ctx.orderId, ctx.stage, { open: true }), async () => {
      await callAction(record.entity, record.id, action.key);
      await done();
    }, action.label);
    await runAction(record.entity, detail.record, { ...liveAction, input }, done);
    decorateOrderForm(ctx.orderId, ctx.stage);
  });
}

// Fields that the order already fixes are not asked again.
const FIXED = ['sales_order_id', 'site_id', 'product_id'];

function create(ctx, key, prefill) {
  return guarded(ctx, async () => {
    await openForm(resource(key), null, id => {
      const to = createDestination(key, id, ctx.args[0] != null);
      if (to) location.hash = to;
      else ctx.refresh();
    }, prefill, { hide: key === 'work_orders' && prefill?.sales_order_id ? FIXED : [] });
    decorateOrderForm(ctx.orderId, ctx.stage);
  });
}

export function raiseMenu(ctx, order) {
  const entries = [];
  const add = (label, key, prefill = {}) => {
    if (canCreate(key)) entries.push({ label, run: create(ctx, key, prefill) });
  };
  const site = order?.site?.id ? { site_id: order.site.id } : {};
  const linked = order ? { ...site, sales_order_id: order.id } : site;
  add('Sales order', 'sales_orders', site);
  if (requestTypes().includes('material')) add('Material request', 'requests', { ...linked, type: 'material', needed_by: order?.due_date });
  add('Purchase order', 'purchase_orders', linked);
  add('Work order', 'work_orders', linked);
  if (state.me?.can?.recipeCreate) entries.push({ label: 'Recipe', run: () => { location.hash = '#/recipes?new=1'; } });
  add('Expense', 'expenses', site);
  if (requestTypes().includes('lab')) add('Lab spend', 'requests', { ...linked, type: 'lab' });
  const menu = sheet('Raise', entries.length ? h('div', { class: 'order-raise' }, entries.map(({ label, run }) =>
    h('button', { type: 'button', class: 'btn', onclick: () => { menu.close(); run(); } }, label)))
    : empty('No items are available to raise. Ask an administrator if you need to create one.'));
  return menu;
}

/* ---------- plant comparison ---------- */

const siteName = option => plantName(option.site?.name ?? option.site_name);
const siteId = option => option.site?.id ?? option.site_id;

function plantPanel(ctx, order, result, canAssign) {
  if (result.error) return unavailable(result, 'the plant comparison', ctx.refresh);
  const { options = [], recommended } = result.data;
  if (!options.length) return empty('No plant options are available. Check the order lines.');
  const best = options.find(option => siteId(option) === (recommended?.id ?? recommended?.site_id));
  const short = option => (option.materials || []).filter(material => material.short > 0).length;
  const cost = option => option.estimated_unit_cost == null ? null : option.estimated_unit_cost * option.to_produce;
  const rows = [
    ['Finished stock', option => quantity(option.free_stock, option.uom)],
    ['To produce', option => quantity(option.to_produce, option.uom)],
    ['Materials', option => short(option) ? `${short(option)} of ${option.materials.length} short` : 'All ready'],
    ['Ready date', option => option.earliest_ready ? format(option.earliest_ready, 'date') : NA],
    ['Estimated cost', option => money(cost(option), option.currency || order.currency)]
  ];
  const why = best ? `${siteName(best)} is recommended, based on stock, capacity, materials and cost: ${quantity(best.free_stock, best.uom)} in stock, ready ${best.earliest_ready ? format(best.earliest_ready, 'date') : 'date not available'}, ${short(best) ? `${short(best)} materials short` : 'all materials ready'}.`
    : 'No plant can make this order yet. Open the details to see why.';
  const assign = option => guarded(ctx, () => dialog('Assign to ' + siteName(option), summaryFold(order.id, 'assignment', { open: true }), async () => {
    await callAction('sales_orders', order.id, 'assign', { site_id: siteId(option) });
    toast(`Assigned to ${siteName(option)}`);
    await ctx.refresh();
  }, 'Assign'));
  return h('section', { class: 'oj-compare', 'data-key': 'plants' },
    h('p', { class: 'oj-why' }, why),
    h('div', { class: 'order-compare', role: 'region', 'aria-label': 'Plant comparison', tabindex: 0 }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, ''), options.map(option => h('th', { scope: 'col', 'data-key': `plant-${siteId(option)}` }, siteName(option),
        option === best ? h('span', { class: 'oj-pick' }, 'Recommended') : null)))),
      h('tbody', {}, rows.map(([label, render]) => h('tr', {}, h('th', { scope: 'row' }, label), options.map(option => h('td', {}, render(option))))),
        canAssign ? h('tr', {}, h('th', { scope: 'row' }, ''), options.map(option => h('td', {}, h('button', { type: 'button', class: `btn${option === best ? ' pri' : ''}`, 'data-key': `assign-${siteId(option)}`, onclick: assign(option) }, `Assign to ${siteName(option)}`)))) : null))),
    h('details', { class: 'oj-details' }, h('summary', {}, 'Details behind the comparison'),
      (result.data.items || []).length ? h('div', { class: 'oj-detail' }, h('h3', {}, 'What each plant holds of what this order needs'),
        table([{ key: 'name', label: 'Item' }, { key: 'need', label: 'Needed here', type: 'number' }, { key: 'other', label: 'Held at the other plant', render: row => quantity(row.other_plant_qty, row.uom) }],
          result.data.items.map(item => ({ ...item, id: item.item_id })))) : null,
      options.map(option => h('div', { class: 'oj-detail' }, h('h3', {}, siteName(option)),
        h('p', { class: 'mute' }, [option.line_name && `Line: ${option.line_name}`, option.capacity_days != null && `${format(option.capacity_days, 'number')} days of capacity before the deadline`, option.transport_note].filter(Boolean).join(' · ')),
        (option.blockers || []).length ? h('ul', {}, option.blockers.map(text => h('li', {}, text))) : h('p', { class: 'mute' }, 'Nothing stands in the way.'),
        (option.materials || []).length ? table([{ key: 'name', label: 'Material' }, { key: 'need', label: 'Needed', type: 'number' }, { key: 'usable', label: 'In stock', type: 'number' },
          { key: 'inbound', label: 'Coming', type: 'number' }, { key: 'short', label: 'Short', type: 'number' }], option.materials.map(material => ({ ...material, id: material.item_id }))) : null))));
}

function materialPanel(result) {
  if (!result || result.error) return null;
  const materials = result.data.materials || [];
  return materials.length ? h('section', { class: 'order-subsection' }, h('h3', {}, 'Materials for this order'), table([
    { key: 'name', label: 'Material' }, { key: 'need', label: 'Needed', type: 'number' }, { key: 'usable', label: 'In stock', type: 'number' },
    { key: 'inbound', label: 'Coming', type: 'number' }, { key: 'requested', label: 'Requested', type: 'number' }, { key: 'short', label: 'Short', type: 'number' }, { key: 'uom', label: 'Unit' }
  ], materials.map(row => ({ ...row, id: row.item_id })))) : null;
}

/* ---------- the quotes of a budget ---------- */

function quoteCards(ctx, requests) {
  return h('ul', { class: 'oj-quotes', 'aria-label': 'Quotes per material' }, requests.map(({ row, detail }) => {
    const quotes = detail.quotes || [];
    const can = key => (row.actions || []).some(action => action.key === key);
    return h('li', { class: 'oj-quote', 'data-key': `rq-${row.id}` },
      h('div', { class: 'oj-quote-head' }, h('b', {}, detail.record._labels?.item_id || row.label), h('span', { class: 'mute' }, quantity(row.qty, row.uom)), chip(row.status)),
      quotes.length ? h('ul', {}, quotes.map(quote => h('li', {},
        h('span', {}, `${quote.supplier} · ${money(quote.unit_price)} each${quote.lead_days != null ? ` · ${quote.lead_days} days` : ''}`),
        quote.chosen ? h('b', { class: 'oj-chosen' }, 'Chosen') : can('choose_quote') ? h('button', { type: 'button', class: 'btn sm', onclick: guarded(ctx, () => chooseQuote(ctx, row, quote.id)) }, 'Choose') : null)))
        : h('p', { class: 'mute' }, 'No quote yet.'),
      can('quote') ? h('button', { type: 'button', class: 'btn sm', 'data-key': `quote-${row.id}`, onclick: actionRunner(ctx, row, { key: 'quote', label: 'Add supplier quote' }) }, 'Add a quote') : null);
  }));
}

/* ---------- the step you are on ---------- */

const QUIET = new Set(['adjust', 'block', 'cancel', 'confirm', 'set_plant', 'assign']);
const recordActions = (record, station) => (record.actions || []).filter(action => !QUIET.has(action.key)
  && !(record.entity === 'requests' && ['submit', 'quote', 'choose_quote', 'approve', 'reject'].includes(action.key))
  && !(station.next || []).some(next => next.entity === record.entity && next.id === record.id && next.action === action.key));

const recordLink = record => record.href ? h('a', { href: record.href }, record.label) : record.label;

function recordTable(ctx, records, station, currency) {
  return table([
    { key: 'label', label: 'Record', render: recordLink }, { key: 'status', label: 'Status' }, { key: 'date', label: 'Date', type: 'date' },
    ...(records.some(row => row.qty != null) ? [{ key: 'qty', label: 'Quantity', type: 'number', render: row => row.qty == null ? '–' : quantity(row.qty, row.uom) }] : []),
    ...(records.some(row => row.amount != null) ? [{ key: 'amount', label: 'Amount', type: 'money' }] : []),
    ...(records.some(row => recordActions(row, station).length) ? [{ key: 'actions', label: '', render: row => h('div', { class: 'acts' }, recordActions(row.record, station).map(action =>
      h('button', { type: 'button', class: 'btn sm', 'data-key': `act-${row.record.entity}-${row.record.id}-${action.key}`, onclick: actionRunner(ctx, row.record, action) }, action.label || (action.key === 'approve' ? 'Approve' : 'Reject')))) }] : [])
  ], records.map(record => ({ ...record, id: `${record.entity}/${record.id}`, record })), { currency });
}

function documents(list) {
  return h('ul', { class: 'order-documents' }, list.map(file => h('li', { 'data-key': file.id },
    h('div', {}, h('strong', {}, file.name), h('small', { class: 'mute' }, [file.record, file.uploaded_by, file.at && format(file.at, 'datetime')].filter(Boolean).join(' · '))),
    h('div', { class: 'acts' },
      file.preview ? h('a', { href: tabUrl(`/api/files/${file.id}?inline=1`), target: '_blank', rel: 'noopener' }, 'Preview') : null,
      h('a', { href: tabUrl(`/api/files/${file.id}`) }, 'Download')))));
}

function mainButtons(ctx, station, records) {
  if (station.look === 'locked') return [];
  return (station.next || []).map((next, index) => {
    if (next.kind === 'link' && next.href) return h('a', { class: 'btn pri', href: next.href }, next.label);
    if (next.kind === 'create') {
      if (next.entity === 'recipes' || next.entity === 'recipe_versions') return h('a', { class: 'btn pri', href: next.href || '#/recipes?new=1' }, next.label);
      return resource(next.entity) ? h('button', { type: 'button', class: 'btn pri', 'data-key': `next-create-${next.entity}`, onclick: create(ctx, next.entity, next.prefill) }, next.label) : null;
    }
    if (next.kind !== 'action' || next.id == null) return null;
    const record = records.find(row => row.entity === next.entity && row.id === next.id) || { entity: next.entity, id: next.id, label: next.label };
    const action = (record.actions || []).find(candidate => candidate.key === next.action) || { key: next.action, label: next.label };
    const quiet = next.prefill?.decision === 'rejected' || index > 0;
    return h('button', { type: 'button', class: `btn${quiet ? '' : ' pri'}`, 'data-key': `next-${next.action}${next.prefill?.decision ? '-' + next.prefill.decision : ''}${['purchase_orders', 'dispatches'].includes(next.entity) ? '-' + next.id : ''}`,
      onclick: actionRunner(ctx, record, action, next.prefill) }, station.next.filter(other => other.label === next.label).length > 1 && record.label !== next.label ? [next.label, ' · ', record.label] : next.label);
  }).filter(Boolean);
}

function stepPanel(ctx, station, model) {
  const { order } = model;
  ctx = { ...ctx, orderId: order.id, stage: station.key, money: model.money };
  const records = (station.records || []).filter(record => record.entity !== 'sales_orders');
  const files = (model.documents || []).filter(file => (station.records || []).some(row => row.entity === file.entity && row.id === file.entity_id) || (station.key === 'order' && file.entity === 'sales_orders'));
  const who = station.holder ? [roleText(station.holder.role), station.holder.name && `(${station.holder.name})`].filter(Boolean).join(' ') : '';
  const locked = station.look === 'locked' && station.locked_by;
  // The plant comparison carries the one button per plant, so the step lists none of its own.
  const buttons = station.key === 'assignment' && station.look !== 'done' ? [] : mainButtons(ctx, station, station.records || []);
  const body = [];
  if (station.key === 'assignment' && station.look !== 'done' && model.plant) body.push(plantPanel(ctx, order, model.plant, !locked && order.status === 'draft' && (station.next || []).some(next => next.action === 'assign')));
  if (station.key === 'materials' && model.requirements) body.push(materialPanel(model.requirements));
  const requests = records.filter(record => record.entity === 'requests');
  if (station.key === 'budget' && requests.length && model.requests) body.push(quoteCards(ctx, requests.map(row => ({ row, detail: model.requests.get(row.id) })).filter(entry => entry.detail)));
  body.push(moneyPhase(ctx, order.id, station.key));
  const shown = station.key === 'budget' ? records.filter(record => record.entity !== 'requests') : records;
  if (shown.length) body.push(h('section', { class: 'order-subsection' }, h('h3', {}, 'Records'), recordTable(ctx, shown, station, order.currency)));
  if (files.length) body.push(h('section', { class: 'order-subsection' }, h('h3', {}, 'Files'), documents(files)));
  return h('section', { id: 'order-station', class: `card oj-step is-${station.look || 'na'}`, 'data-key': 'station', 'aria-labelledby': 'order-station-title' },
    h('div', { class: 'oj-step-head' }, h('h2', { id: 'order-station-title', tabindex: -1 }, station.label, station.look && LOOKS[station.look]?.word ? h('span', { class: 'oj-word' }, ` · ${LOOKS[station.look].word}`) : null),
      h('button', { type: 'button', class: 'btn sm', onclick: () => sheet('Order summary', stageReport(order.id, station.key)) }, 'Summary'),
      h('button', { type: 'button', class: 'btn sm', onclick: () => selectStation(ctx, null) }, 'Close')),
    station.visible === false ? empty('Ask an administrator for access to this step.') : [
      // A step that cannot start yet says what it waits for, not what its owner will do later.
      locked ? h('p', { class: 'oj-locked' }, h('b', {}, `Locked until ${station.locked_by.label}`), station.locked_by.reason ? h('small', { class: 'mute' }, station.locked_by.reason) : null)
        : h('p', { class: 'oj-say' }, station.sentence || station.summary || NA),
      station.signoff?.needed ? h('p', { class: 'oj-signoff-note' }, `Waiting for a sign-off: ${station.signoff.label}${station.signoff.role ? ` (${roleText(station.signoff.role)})` : ''}.`) : null,
      station.signoff?.result ? h('p', { class: 'mute' }, `Signed ${station.signoff.result === 'fail' ? 'as failed' : 'as passed'} by ${station.signoff.by}${station.signoff.note ? `: ${station.signoff.note}` : ''}`) : null,
      station.key === 'materials' && order.recipe_request?.status === 'open' ? h('div', { class: 'oj-recipe-request', 'data-key': 'recipe-request' },
        h('p', {}, `A new recipe has been requested from Quality: "${order.recipe_request.note}". The stock count waits for it.`),
        h('div', { class: 'acts' },
          state.me?.can?.recipesWrite && order.lines?.[0]?.item_id ? h('a', { class: 'btn sm pri', 'data-key': 'write-recipe', href: `#/recipes?for_order=${order.id}&product=${order.lines[0].item_id}` }, 'Write the recipe') : null,
          state.me?.user?.level === 1 ? h('button', { type: 'button', class: 'btn sm', onclick: () => withdrawRecipe(ctx, order.id) }, 'Withdraw the request') : null)) : null,
      who && !locked ? h('p', { class: 'mute' }, `With ${who}${station.since ? ', since ' + format(station.since, 'datetime') : ''}`) : null,
      station.key === 'dispatch' ? [model.trips?.length ? tracking(model.trips) : null, dispatchLocations(ctx, order, station, model.freight), freightPanel(ctx, order.id, model.freight, order.uom)] : null,
      buttons.length ? h('div', { class: 'acts oj-main' }, buttons) : null,
      body]);
}

/* ---------- the finished order and the tabs ---------- */

const row = (record, { sub, amount, currency }) => h('li', { class: 'oj-row' },
  h('span', { class: 'oj-row-name' }, recordLink(record), sub ? h('small', { class: 'mute' }, sub) : null),
  h('span', { class: 'oj-row-status' }, record.status ? chip(record.status) : null),
  h('span', { class: 'oj-row-amount' }, amount == null ? '' : money(amount, currency)));

function finished(model) {
  const { costs, stations, order, detail } = model;
  const found = detail || { inspections: new Map(), bills: new Map() };
  const stage = (key, ...entities) => (stations.find(station => station.key === key)?.records || []).filter(record => entities.includes(record.entity));
  const unique = records => records.filter((record, i, all) => all.findIndex(other => other.entity === record.entity && other.id === record.id) === i);
  const c = order.currency;
  const section = (title, rows) => h('div', { class: 'oj-done-block' }, h('h3', {}, title), rows.length ? h('ul', { class: 'oj-rows' }, rows) : h('p', { class: 'mute' }, 'None.'));
  const purchases = billsByOrder(unique([...stage('purchasing', 'purchase_orders'), ...stage('billing', 'supplier_bills', 'purchase_orders')]), found.bills)
    .map(po => [row(po, { amount: po.amount, currency: c }), ...po.bills.map(bill => row({ ...bill, label: `Bill ${bill.label}` }, { sub: `For ${po.label}`, amount: bill.amount, currency: c }))]).flat();
  const batches = labStories([...stage('laboratory', 'lots', 'inspections')], found.inspections, date => format(date, 'date'), new Map((model.supply || []).map(batch => [batch.lot_id, batch.lot])))
    .map(lot => row(lot, { sub: lot.story, currency: c }));
  const plain = records => records.map(record => row(record, { sub: record.date ? format(record.date, 'date') : null, amount: record.amount, currency: c }));
  return h('section', { class: 'card oj-done', 'data-key': 'finished', 'aria-label': 'Finished order' },
    h('h2', {}, 'Finished order'),
    costs ? h('dl', { class: 'oj-figs' },
      [['Estimated cost', costs.estimated?.total], ['Actual cost', costs.incurred?.total], ['Estimated profit', estimatedProfit(costs)], ['Actual profit', costs.contribution], ['Invoiced', costs.revenue?.invoiced], ['Received', costs.revenue?.received]]
        .map(([label, value]) => h('div', {}, h('dt', {}, label), h('dd', {}, money(value, costs.currency)))))
      : empty('Cost figures are not available to you.'),
    h('div', { class: 'oj-done-lists' },
      section('Purchase orders and bills', purchases), section('Batches and lab reports', batches),
      section('Delivery', plain(stage('dispatch', 'dispatches'))), section('Invoice and payments', plain(stage('billing', 'invoices', 'payments')))));
}

/** The money flow first, and the cost table under it for those who may see costs. */
function moneyTab(ctx, model) {
  const overview = moneyOverview({ ...ctx, money: model.money }, model.order.id);
  if (!overview) return costTable(model);
  return [overview, model.costs ? h('section', { class: 'mf-box mf-costs', 'data-key': 'box-costs' }, h('h3', {}, 'Estimated and actual cost'), costTable(model)) : null];
}

function costTable(model) {
  const { costs, order } = model;
  if (!costs) return empty('Cost figures are not available to you.');
  const c = costs.currency || order.currency;
  const margin = marginOf(costs);
  const rows = [['Materials', 'material'], ['Production', 'conversion'], ['Freight', 'freight'], ['Total', 'total']].map(([label, key]) => ({ id: key, label, estimated: costs.estimated?.[key], incurred: costs.incurred?.[key] }));
  return [table([{ key: 'label', label: 'Cost' }, { key: 'estimated', label: 'Estimated', type: 'money', render: row => row.estimated == null ? (row.id === 'freight' && costs.freight_estimate && costs.incurred?.freight === 0 ? h('span', {}, money(costs.freight_estimate.amount, c), h('small', { class: 'mute' }, costs.freight_estimate.status === 'approved' ? ' · estimate, approved' : ' · estimate, waiting for approval')) : 'No estimate yet') : money(row.estimated, c) }, { key: 'incurred', label: 'Actual so far', type: 'money', render: row => row.incurred == null ? 'None yet' : money(row.incurred, c) }], rows),
    ...figureGroups(c, [
      ['Revenue and margin', [['Net revenue', costs.revenue?.net], ['Excise', costs.revenue?.excise], ['VAT', costs.revenue?.vat], ['Total with tax', costs.revenue?.total],
        ['Estimated cost', costs.estimated?.total], ['Actual cost so far', costs.incurred?.total], [costs.provisional ? 'Expected margin' : 'Margin', costs.provisional ? margin.amount : costs.contribution, costs.provisional ? margin.pct : costs.contribution_pct]]],
      ['Invoicing', [['Invoiced', costs.revenue?.invoiced], ['Received', costs.revenue?.received], ['Outstanding', costs.revenue?.outstanding]]],
      ['Suppliers', [['On order with suppliers', costs.memo?.po_committed], ['Supplier bills', costs.memo?.billed], ['Paid to suppliers', costs.memo?.paid_suppliers]]]])];
}

/** Figures in captioned groups: label above, amount in the shown currency, and a margin's share beside it. */
const figureGroups = (currency, groups) => groups.map(([title, rows]) => h('section', { class: 'oj-group' }, h('h3', {}, title),
  h('dl', { class: 'oj-figs' }, rows.map(([label, value, pct]) => h('div', {}, h('dt', {}, label), h('dd', {}, money(value, currency), pct == null ? null : h('small', { class: 'mute' }, ` · ${format(pct, 'number')}%`)))))));

function batchesTab(model) {
  const supply = model.supply || [];
  return supply.length ? table([{ key: 'lot', label: 'Batch', render: row => state.me?.can?.traceability && row.lot_id ? h('a', { href: `#/trace/${row.lot_id}` }, row.lot) : row.lot },
    { key: 'item', label: 'Product' }, { key: 'batch_qty', label: 'Made', type: 'number' }, { key: 'qty', label: 'For this order', render: row => quantity(row.qty, row.uom) }, { key: 'status', label: 'Status' }],
  supply.map(row => ({ ...row, id: row.lot }))) : empty('No batch has been made for this order yet.');
}

const TABS = [['money', 'Money'], ['documents', 'Documents'], ['batches', 'Batches and traceability'], ['history', 'History']];

function tabs(ctx, model) {
  const tab = ctx.state.tab ||= 'money';
  const body = tab === 'money' ? moneyTab(ctx, model)
    : tab === 'documents' ? ((model.documents || []).length ? documents(model.documents) : empty('No files are attached to this order yet.'))
      : tab === 'batches' ? batchesTab(model)
        : (model.history || []).length ? h('ol', { class: 'oj-history' }, model.history.map(row => h('li', {}, h('time', {}, format(row.at, 'datetime')), h('span', {}, `${row.user ? row.user + ': ' : ''}${row.text}`)))) : empty('Nothing has happened yet.');
  return h('section', { class: 'card oj-tabs', 'data-key': 'tabs' },
    h('div', { class: 'oj-tablist', role: 'tablist' }, TABS.map(([key, label]) => h('button', { type: 'button', role: 'tab', class: 'oj-tab', 'data-key': `tab-${key}`, 'aria-selected': String(tab === key),
      onclick: () => { ctx.state.tab = key; ctx.state.reuseOrder = true; ctx.refresh(); } }, label))),
    h('div', { class: 'oj-tabbody', role: 'tabpanel' }, body));
}

function orderHeader(ctx, order) {
  const lines = order.lines || [];
  return h('header', { class: 'order-heading', 'data-key': 'order-header' },
    h('a', { href: '#/network' }, 'Orders'),
    head(order.reference || order.number, [order.reference && order.reference !== order.number ? order.number : null, order.customer, order.site?.name && plantName(order.site.name)].filter(Boolean).join(' · '),
      h('button', { type: 'button', class: 'btn', onclick: () => raiseMenu(ctx, order) }, 'Raise')),
    h('div', { class: 'order-heading-facts' }, chip(order.closed_at ? 'closed' : order.status), h('span', { class: order.days_left < 0 ? 'network-late' : null }, dueLabel(order.days_left, order.due_date, order.closed_at)),
      order.total == null ? null : h('strong', {}, money(order.total, order.currency)),
      lines.map(line => h('span', { class: 'mute' }, `${line.item} · ${quantity(line.qty, line.uom)}`))));
}

function writeStation(ctx, key) {
  if (key) ctx.query.set('at', key);
  else ctx.query.delete('at');
  history.replaceState(history.state, '', `#/order/${ctx.args[0]}${ctx.query.size ? '?' + ctx.query : ''}`);
}

async function selectStation(ctx, key) {
  ctx.state.selected = ctx.state.selected === key && key ? null : key;
  writeStation(ctx, ctx.state.selected);
  ctx.state.reuseOrder = false;
  await ctx.refresh();
  if (ctx.state.selected) document.getElementById('order-station-title')?.focus();
}

// What the finished card needs beyond the lifecycle: which batch each lab test belongs to and which order each bill was raised on.
async function finishedDetail(stations) {
  const records = stations.flatMap(station => station.records || []);
  const fetchAll = async entity => new Map((await Promise.all(records.filter(record => record.entity === entity).map(async record => {
    try { return [record.id, (await api(`/r/${entity}/${record.id}`)).record]; } catch { return null; }
  }))).filter(Boolean));
  const [inspections, bills] = await Promise.all([fetchAll('inspections'), fetchAll('supplier_bills')]);
  return { inspections, bills };
}

export async function orderPage(ctx) {
  if (ctx.args[0] === 'new') return newOrderPage(ctx);
  const base = `/orders/${ctx.args[0]}`;
  const reuse = ctx.state.reuseOrder && ctx.state.orderModel;
  ctx.state.reuseOrder = false;
  const lifecycle = reuse ? { data: reuse } : await read(`${base}/lifecycle`);
  if (lifecycle.error) {
    // The server says which plant holds the order and who manages it; show that sentence as it is.
    const said = lifecycle.error.message;
    const plain = said && /^This order belongs to the /.test(said);
    if (plain) return notice('This order belongs to another plant', said);
    if (lifecycle.error.status === 404) return notice('This order was not found', 'Open the orders list to find an order you can view.');
    if (lifecycle.error.status === 403) return notice('This order is not part of your work', 'Ask the Managing Director if you need to see it.');
    return [head('Order'), unavailable(lifecycle, 'the order', ctx.refresh)];
  }
  const model = lifecycle.data;
  const { order, stations = [] } = model;
  const line = { ...order, stations };
  if (ctx.state.selected === undefined) {
    const stops = lineStops(line);
    const asked = ctx.query.get('at');
    ctx.state.selected = stops.some(stop => stop.key === asked) ? asked : stops[atIndex(line, stops)]?.key ?? null;
    if (ctx.state.selected && !asked) writeStation(ctx, ctx.state.selected);
  }
  const station = stations.find(candidate => candidate.key === ctx.state.selected);
  // Reads that only one step needs, made again whenever the order itself is read again.
  if (!reuse) {
    const [money, freight, trips, plant, requirements, requests] = await Promise.all([
      read(`${base}/money`),
      station?.key === 'dispatch' && station.visible !== false ? read(`${base}/freight`) : null,
      // The vehicles on the road for this order, shown moving where they were sent from.
      station?.key === 'dispatch' && station.visible !== false ? api('/freight/overview').then(d => d.trips.filter(trip => trip.order_id === order.id && trip.status === 'dispatched'), () => []) : [],
      station?.key === 'assignment' && station.look !== 'done' ? read(`${base}/plant-options`) : null,
      station?.key === 'materials' ? read(`${base}/requirements`) : null,
      station?.key === 'budget' ? Promise.all((station.records || []).filter(row => row.entity === 'requests').map(async row => [row.id, await api(`/r/requests/${row.id}`)])).catch(() => []) : []
    ]);
    Object.assign(model, { money, freight, trips, plant, requirements, requests: new Map(requests) });
    if (stations.find(candidate => candidate.key === 'review')?.look === 'done') model.detail = await finishedDetail(stations);
    ctx.state.orderModel = model;
  }
  const settled = stations.find(candidate => candidate.key === 'review')?.look === 'done';
  return h('article', { class: 'order-lifecycle', onkeydown: e => { if (e.key === 'Escape' && ctx.state.selected && !document.querySelector('dialog[open]')) { e.preventDefault(); selectStation(ctx, null); } } },
    orderHeader(ctx, order),
    metroLine(line, { size: 'full', selected: ctx.state.selected, onSelect: key => selectStation(ctx, key), controls: station ? 'order-station' : null }),
    settled ? finished(model) : null,
    station ? stepPanel(ctx, station, model) : null,
    tabs(ctx, model));
}
