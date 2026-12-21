// Form inputs built from the server's field metadata.
import { h, api, state, toast, dialog, nice, format, moneyInput, shownCurrency } from './ui.js';
import { t as translate } from './i18n.js';

import { pickBox } from './pick.js';
import { spread } from './order-logic.js';
import { withUnit } from './units.js';

const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const round3 = n => Math.round(n * 1000) / 1000;
const todayIso = () => new Date().toLocaleDateString('en-CA');
const MAX_FILE = 10 * 1024 * 1024;

async function input(f, value, resourceKey) {
  const common = { name: f.name, required: f.required };
  if (f.type === 'ref') {
    const inspecting = f.to === 'lots' && resourceKey === 'inspections';
    const options = (await api(`/lookup/${f.to}${inspecting ? `?for=inspection${value ? '&keep=' + Number(value) : ''}` : ''}`)) || [];
    if (value != null && !options.some(o => o.id === value)) options.unshift({ id: value, label: `#${value}` });
    if (options.length > 20) {
      const kind = ({ sites: 'plants', sales_orders: 'orders' })[f.to] || f.to;
      const remote = ['plants', 'customers', 'suppliers', 'orders', 'items', 'recipes', 'locations', 'vehicles'].includes(kind);
      const pick = pickBox({ kind, name: f.name, label: f.label, options: remote ? undefined : options, value: options.find(o => String(o.id) === String(value)) || '' });
      Object.defineProperty(pick.node, 'value', { get: () => pick.read().id ?? '' });
      return pick.node;
    }
    const option = o => h('option', { value: o.id }, o.label);
    const grouped = options.some(o => o.group) ? [...new Set(options.map(o => o.group))].map(g => h('optgroup', { label: g || 'Chosen' }, options.filter(o => o.group === g).map(option))) : options.map(option);
    return h('select', { ...common, value: value ?? '' }, h('option', { value: '' }, 'Choose…'), grouped);
  }
  if (f.type === 'select') {
    const options = (value == null && f.createOptions) || f.options;
    const initial = value ?? (options.length === 1 ? options[0] : f.required ? '' : options[0]);
    return h('select', { ...common, value: initial }, f.required ? h('option', { value: '' }, 'Choose…') : null, options.map(o => h('option', { value: o }, cap(nice(o)))));
  }
  if (f.type === 'textarea') return h('textarea', { ...common, value: value ?? '' });
  if (f.type === 'bool') return h('input', { name: f.name, type: 'checkbox', checked: value === 1 || value === true });
  if (isMoney(f)) {
    // Typed in the currency on screen, saved in the books' currency. Left alone, it saves exactly what it was.
    const el = moneyInput(value ?? '');
    el.name = f.name;
    el.required = Boolean(f.required);
    el.setAttribute('aria-label', `${f.label}, ${shownCurrency()}`);
    return el;
  }
  const types = { number: 'number', date: 'date', email: 'email', month: 'month', time: 'time' };
  return h('input', { ...common, type: types[f.type] || 'text', step: f.type === 'number' ? 'any' : null, value: value ?? '' });
}

const valueOf = el => (el.type === 'checkbox' ? el.checked : el.readBase ? el.readBase() ?? '' : el.value);
/** An amount says which currency it is typed in. */
const isMoney = f => f.type === 'money' || Boolean(f.money);
const labelOf = f => (isMoney(f) ? [f.label, ` (${shownCurrency()})`] : f.label);
const collect = (fields, controls) => Object.fromEntries(fields.map((f, i) => [f.name, valueOf(controls[i])]));

/* ---------- inline messages ---------- */

export const note = () => h('small', { class: 'field-error', role: 'alert', hidden: true });
export function say(box, message) {
  box.textContent = translate(message || '');
  box.hidden = !message;
}

/* ---------- pick from a list or type a new name ---------- */

/** Names match ignoring case and spaces, so a retyped name never makes a duplicate. */
export const sameName = (a, b) => String(a ?? '').toLowerCase().replace(/\s+/g, '') === String(b ?? '').toLowerCase().replace(/\s+/g, '');
let potSeq = 0;
/**
 * A text field with the list behind it (arrow keys and Enter work as in any list) that also takes a name the list does not have.
 * An unknown name shows "New: name" under the field; nothing is created until the form is saved.
 * options: [{ id, label }]. read() gives { id, name, isNew }.
 */
export function pickOrType({ options, value = '', label, name, allowNew = true, placeholder = 'Pick from the list or type a new name', onChange }) {
  const listId = `pot-${++potSeq}`;
  const input = h('input', { type: 'text', name, list: listId, autocomplete: 'off', 'aria-label': label, placeholder, value, maxlength: 120 });
  const hint = h('small', { class: 'mute pot-hint', role: 'status' });
  const read = () => {
    const text = input.value.trim();
    const found = options.find(option => sameName(option.label, text));
    return { id: found?.id ?? null, name: found?.label ?? text, isNew: Boolean(text && !found) };
  };
  const sync = () => {
    const now = read();
    hint.textContent = !now.isNew ? '' : allowNew ? translate(`New: ${now.name}`) : translate('This name is not in the list.');
    onChange?.(now);
  };
  input.addEventListener('input', sync);
  sync();
  return { node: h('div', { class: 'pot' }, input, h('datalist', { id: listId }, options.map(option => h('option', { value: option.label }))), hint), input, read };
}

/* ---------- entry tables for receipts and material use ---------- */

const numberBox = (value, label, extra = {}) => h('input', { type: 'number', step: 'any', min: 0, inputmode: 'decimal', 'aria-label': label, value: value ?? '', ...extra });
const cellText = (v, uom) => withUnit(v, uom, format(v, 'number'));

/** Quantity and supplier lot for each purchase order line. read() gives { quantities, lots }. */
export function receiptControl(lines = []) {
  const rows = lines.map(l => {
    const left = round3(Number(l.qty) - Number(l.received_qty || 0));
    const name = l._labels?.item_id || `line ${l.id}`;
    return {
      l, left, err: note(),
      qty: numberBox(left > 0 ? left : 0, `Quantity received, ${name}`, { max: left }),
      lot: h('input', { type: 'text', 'aria-label': `Supplier lot, ${name}`, placeholder: 'Automatic', maxlength: 40 })
    };
  });
  const body = rows.length ? rows.map(r => h('tr', {},
    h('td', { 'data-label': 'Item' }, r.l._labels?.item_id || `Line ${r.l.id}`),
    h('td', { class: 'num', 'data-label': 'Ordered' }, cellText(r.l.qty)),
    h('td', { class: 'num', 'data-label': 'Received so far' }, cellText(r.l.received_qty || 0)),
    h('td', { class: 'num', 'data-label': 'Left' }, cellText(r.left)),
    h('td', { 'data-label': 'Receive now' }, r.qty, r.err),
    h('td', { 'data-label': 'Supplier lot' }, r.lot))) : h('tr', {}, h('td', { colspan: 6, class: 'mute' }, 'This order has no lines.'));
  return {
    node: h('div', { class: 'table entry' }, h('table', {}, h('thead', {}, h('tr', {}, ['Item', 'Ordered', 'Received so far', 'Left', 'Receive now', 'Supplier lot'].map(t => h('th', {}, t)))), h('tbody', {}, body))),
    validate() {
      let ok = true;
      let any = false;
      for (const r of rows) {
        const v = r.qty.value === '' ? 0 : Number(r.qty.value);
        let msg = '';
        if (!Number.isFinite(v) || v < 0) msg = 'Enter a number, zero or more.';
        else if (v > r.left) msg = `At most ${r.left} is left on this line.`;
        else if (v > 0) any = true;
        say(r.err, msg);
        if (msg) ok = false;
      }
      if (ok && !any && rows.length) { say(rows[0].err, 'Receive a quantity on at least one line.'); ok = false; }
      return ok;
    },
    read() {
      const quantities = {};
      const lots = {};
      for (const r of rows) {
        quantities[r.l.id] = r.qty.value === '' ? 0 : Number(r.qty.value);
        if (r.lot.value.trim()) lots[r.l.id] = r.lot.value.trim();
      }
      return { quantities, lots };
    }
  };
}

/** Actual material used per component. The recipe amount is prefilled and shown beside it; only changed lines are sent. */
export function usageControl(materials = [], plannedQty, get) {
  const factor = () => {
    const made = Number(get?.('qty_good') || 0) + Number(get?.('qty_rejected') || 0);
    return plannedQty > 0 && made > 0 ? made / plannedQty : 1;
  };
  const rows = materials.map(m => {
    const row = { m, input: numberBox(round3(m.need * factor()), `Used, ${m.name}`), auto: true, err: note(), recipe: h('small', { class: 'mute' }) };
    row.input.addEventListener('input', () => { row.auto = false; });
    return row;
  });
  const sync = () => {
    for (const r of rows) {
      const expected = round3(r.m.need * factor());
      r.recipe.textContent = cellText(expected, r.m.uom);
      if (r.auto) r.input.value = expected;
    }
  };
  sync();
  return {
    node: h('div', { class: 'table entry' }, h('table', {}, h('thead', {}, h('tr', {}, ['Material', 'Recipe amount', 'Actually used'].map(t => h('th', {}, t)))),
      h('tbody', {}, rows.length ? rows.map(r => h('tr', {}, h('td', { 'data-label': 'Material' }, r.m.name), h('td', { 'data-label': 'Recipe amount' }, r.recipe), h('td', { 'data-label': 'Actually used' }, r.input, r.err)))
        : h('tr', {}, h('td', { colspan: 3, class: 'mute' }, 'No recipe materials are listed for this work order.'))))),
    sync,
    validate() {
      let ok = true;
      for (const r of rows) {
        const v = Number(r.input.value);
        const msg = r.input.value === '' || !Number.isFinite(v) || v < 0 ? 'Enter the amount used, zero or more.' : '';
        say(r.err, msg);
        if (msg) ok = false;
      }
      return ok;
    },
    read() {
      const used = {};
      for (const r of rows) if (!r.auto) used[r.m.component_id] = Number(r.input.value);
      return Object.keys(used).length ? { used } : {};
    }
  };
}


/** Quantity to ship from each reserved batch, and a plain statement of whether this is the final shipment. */
export function shipmentControl(reservations = [], remaining = null) {
  const rows = reservations.map(r => ({ r, err: note(), qty: numberBox(r.qty, `Ship from batch ${r.lot}`, { max: r.qty }) }));
  const summary = h('p', { class: 'ship-summary', role: 'status' });
  const total = () => rows.reduce((a, x) => a + (Number(x.qty.value) || 0), 0);
  const sync = () => {
    const t = round3(total());
    const final = remaining != null && t > 0 && t >= round3(remaining) - 0.0005;
    summary.textContent = translate(t <= 0 ? 'Nothing is selected to ship.'
      : remaining == null ? `Shipping ${format(t, 'number')} in total.`
        : final ? `This ships everything left on the order (${format(t, 'number')}). The one invoice for the whole order will be issued.`
          : `This ships ${format(t, 'number')} of ${format(round3(remaining), 'number')} left. No invoice yet: it is issued with the final shipment.`);
    summary.classList.toggle('bad', t <= 0);
  };
  sync();
  return {
    node: h('div', {}, h('div', { class: 'table entry' }, h('table', {}, h('thead', {}, h('tr', {}, ['Item', 'Batch', 'Reserved', 'Ship now'].map(t => h('th', {}, t)))),
      h('tbody', {}, rows.map(x => h('tr', {}, h('td', { 'data-label': 'Item' }, x.r.item), h('td', { 'data-label': 'Batch' }, x.r.lot), h('td', { class: 'num', 'data-label': 'Reserved' }, cellText(x.r.qty, x.r.uom)),
        h('td', { 'data-label': 'Ship now' }, x.qty, x.err)))))), summary),
    sync,
    validate() {
      let ok = true;
      for (const x of rows) {
        const v = x.qty.value === '' ? 0 : Number(x.qty.value);
        const msg = !Number.isFinite(v) || v < 0 ? 'Enter a number, zero or more.' : v > x.r.qty ? `At most ${x.r.qty} is reserved from this batch.` : '';
        say(x.err, msg);
        if (msg) ok = false;
      }
      if (ok && total() <= 0) { say(rows[0].err, 'Ship a quantity from at least one batch.'); ok = false; }
      return ok;
    },
    /** Fills the boxes with an agreed load. */
    fill(load) { spread(load, rows.map(x => x.r.qty)).forEach((v, i) => { rows[i].qty.value = v; }); sync(); },
    read: () => ({ quantities: Object.fromEntries(rows.map(x => [x.r.allocation_id, Number(x.qty.value) || 0])) })
  };
}

/* ---------- field sets ---------- */

/**
 * Builds the inputs for `fields`. `extra` carries what the entry tables need:
 * { lines } for po_receipt, { materials, planned } for component_usage.
 */
export async function fieldSet(fields, values = {}, extra = {}, resourceKey) {
  const usable = fields.filter(f => !(f.name === 'site_id' && state.me?.user?.site_id && !state.me.user.org_access));
  const entry = f => ['po_receipt', 'component_usage', 'dispatch_lines'].includes(f.type);
  const controls = await Promise.all(usable.map(f => (entry(f) ? null : input(f, values[f.name] ?? (values.id ? null : f.default ?? (f.from ? state.me.user[f.from] : null)), resourceKey))));
  const get = name => {
    const i = usable.findIndex(f => f.name === name);
    return i < 0 || !controls[i] ? '' : valueOf(controls[i]);
  };
  const custom = new Map();
  usable.forEach((f, i) => {
    if (f.type === 'po_receipt') custom.set(i, receiptControl(extra.lines));
    if (f.type === 'dispatch_lines') custom.set(i, shipmentControl(extra.reservations, extra.remaining));
    if (f.type === 'component_usage') custom.set(i, usageControl(extra.materials, extra.planned, get));
  });
  const notes = usable.map(() => note());
  const labels = usable.map((f, i) => (custom.has(i)
    ? h('div', { class: 'fld wide' }, h('span', {}, f.label), custom.get(i).node)
    : h('label', { class: 'fld' + (f.type === 'textarea' ? ' wide' : '') }, labelOf(f), f.required ? ' *' : '', controls[i], notes[i])));
  const node = h('div', { class: 'form' }, labels);
  // Some fields only matter for one kind of record.
  const kind = controls[usable.findIndex(f => f.name === 'type')];
  if (kind && usable.some(f => f.showFor)) {
    const show = () => usable.forEach((f, i) => { if (f.showFor) labels[i].hidden = !f.showFor.includes(kind.value); });
    kind.addEventListener('change', show);
    show();
  }
  node.addEventListener('input', () => custom.forEach(c => c.sync?.()));

  const at = name => usable.findIndex(f => f.name === name);
  return {
    node,
    control: name => controls[at(name)],
    holder: name => labels[at(name)],
    table: name => custom.get(at(name)),
    /** Shows a message next to the named field. */
    problem(name, message) { if (at(name) >= 0) say(notes[at(name)], message); },
    /** A server message that starts with a field's label is shown beside that field. */
    blame(message) {
      const i = usable.findIndex((f, n) => !custom.has(n) && message.startsWith(f.label + ' '));
      if (i >= 0) say(notes[i], message);
      return i >= 0;
    },
    /** Checks required fields and numbers; true when nothing is wrong. */
    check() {
      let ok = true;
      usable.forEach((f, i) => {
        if (custom.has(i)) { if (!custom.get(i).validate()) ok = false; return; }
        if (labels[i].hidden) return say(notes[i], '');
        const v = valueOf(controls[i]);
        const numeric = ['number', 'money'].includes(f.type) && v !== '';
        let msg = '';
        if (f.required && f.type !== 'bool' && String(v).trim() === '') msg = `${f.label} is required.`;
        else if (numeric && !Number.isFinite(Number(v))) msg = `${f.label} must be a number.`;
        else if (numeric && f.min != null && Number(v) < f.min) msg = `${f.label} cannot be below ${f.min}.`;
        else if (numeric && f.positive && !(Number(v) > 0)) msg = `${f.label} must be above zero.`;
        say(notes[i], msg);
        if (msg) ok = false;
      });
      return ok;
    },
    // A hidden field is sent empty.
    read() {
      const out = {};
      usable.forEach((f, i) => {
        if (!custom.has(i)) { out[f.name] = labels[i].hidden ? '' : valueOf(controls[i]); return; }
        const c = custom.get(i).read();
        if (f.type === 'po_receipt') Object.assign(out, { [f.name]: c.quantities, lots: c.lots });
        else if (f.type === 'dispatch_lines') Object.assign(out, c);
        else if (c.used) out[f.name] = c.used;
      });
      return out;
    }
  };
}

async function lineEditor(fields, existing) {
  const rows = [];
  const box = h('div', { class: 'lines' });
  const add = async (values = {}) => {
    const controls = await Promise.all(fields.map(f => input(f, values[f.name])));
    const row = { controls };
    const node = h('div', { class: 'line' }, fields.map((f, i) => h('label', { class: 'fld' }, labelOf(f), controls[i])),
      h('button', { type: 'button', class: 'btn sm danger', onclick: () => { rows.splice(rows.indexOf(row), 1); node.remove(); } }, 'Remove'));
    rows.push(row);
    box.append(node);
  };
  for (const l of existing?.length ? existing : [{}]) await add(l);
  return {
    node: h('div', {}, h('h2', {}, 'Lines'), box, h('button', { type: 'button', class: 'btn sm', onclick: () => add() }, 'Add line')),
    read: () => rows.map(r => collect(fields, r.controls))
  };
}

/* ---------- files next to the step that needs them ---------- */

/** What can be attached when a form is saved. Keyed by resource, or resource:action. */
export const ATTACH = {
  sales_orders: 'Customer purchase order', quotations: 'Quote document', supplier_bills: 'Supplier bill', inspections: 'Lab report',
  'dispatches:deliver': 'Proof of delivery', 'purchase_orders:receive': 'Receipt or delivery note', 'requests:quote': 'Supplier quotation'
};

export function filePicker(label) {
  const picker = h('input', { type: 'file', 'aria-label': label, accept: '.pdf,.png,.jpg,.jpeg,.xlsx,.docx,.csv,.txt' });
  const err = note();
  picker.addEventListener('change', () => say(err, picker.files[0]?.size > MAX_FILE ? 'This file is larger than 10 MB. Choose a smaller one.' : ''));
  return {
    node: h('label', { class: 'fld wide' }, `${label} (optional)`, picker, err),
    check: () => !(picker.files[0]?.size > MAX_FILE),
    /** Uploads after the record is saved. A failed upload never undoes the save. */
    async send(key, id) {
      const file = picker.files[0];
      if (!file) return;
      try {
        await api(`/documents/${key}/${id}?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file, raw: true });
      } catch (e) { toast(e.status === 403 ? 'Saved. Your role cannot attach files here. Ask someone with access to add the file from the record.' : `Saved, but the file was not attached: ${e.message}`, true); }
    }
  };
}

/* ---------- lab readings ---------- */

const READINGS = [['brix', 'brix'], ['co2', 'co2'], ['ph', 'ph'], ['fill_ml', 'fill']];
/** At most 3 decimals, no trailing zeros. Display only; comparisons use the raw numbers. */
export const tidy = v => String(Math.round(Number(v) * 1000) / 1000);
const range = (lo, hi) => (lo != null && hi != null ? `${tidy(lo)} to ${tidy(hi)}` : lo != null ? `at least ${tidy(lo)}` : hi != null ? `at most ${tidy(hi)}` : '');

/** Pass or fail for typed readings against a specification row (null when none is set). */
export function judge(spec, readings, micro) {
  const failed = [];
  let missing = false;
  for (const [name, key] of READINGS) {
    const lo = spec?.[key + '_min'], hi = spec?.[key + '_max'];
    if (lo == null && hi == null) continue;
    const raw = readings[name];
    if (raw === '' || raw == null) { missing = true; continue; }
    if ((lo != null && Number(raw) < lo) || (hi != null && Number(raw) > hi)) failed.push(name);
  }
  if (micro === 'fail') failed.push('micro');
  return { result: failed.length ? 'fail' : missing || micro !== 'pass' ? 'pending' : 'pass', failed };
}

/** Shows each specification beside its reading and the verdict as the values are typed. */
function showReadings(form) {
  let spec = null;
  const verdict = h('p', { class: 'lab-verdict mute', role: 'status' });
  const hints = READINGS.map(([name, key]) => {
    const holder = form.holder(name);
    if (!holder) return null;
    const hint = h('small', { class: 'mute lab-spec' });
    holder.append(hint);
    return { name, key, hint };
  }).filter(Boolean);
  const run = () => {
    const readings = Object.fromEntries(READINGS.map(([name]) => [name, form.control(name)?.value]));
    const micro = form.control('micro')?.value;
    const out = judge(spec, readings, micro);
    for (const { name, key, hint } of hints) {
      const text = range(spec?.[key + '_min'], spec?.[key + '_max']);
      hint.textContent = !spec ? '' : translate(text ? `Specification: ${text}${out.failed.includes(name) ? ' · fails' : readings[name] === '' ? '' : ' · passes'}` : 'No limit set');
      hint.classList.toggle('bad', out.failed.includes(name));
    }
    verdict.textContent = translate(!spec ? 'Choose a batch to see its specification.'
      : out.result === 'fail' ? `Result: fail. ${out.failed.length} reading${out.failed.length > 1 ? 's are' : ' is'} outside the limits.`
        : out.result === 'pending' ? 'Result: pending until every reading and the micro result are entered.' : 'Result: pass.');
    verdict.className = `lab-verdict ${out.result === 'fail' ? 'bad' : out.result === 'pass' ? 'good' : 'mute'}`;
  };
  form.node.addEventListener('input', run);
  form.node.addEventListener('change', run);
  run();
  return { verdict, setSpec(next) { spec = next; run(); } };
}

async function specFor(lotId) {
  if (!lotId) return null;
  const [{ record }, { rows = [] }] = await Promise.all([api(`/r/lots/${lotId}`), api('/insights/specs').catch(() => ({ rows: [] }))]);
  return rows.find(r => r.product_id === record.item_id) || null;
}

/** A delivered material is checked against its delivery; a finished batch against its specification. Only the checks that apply are shown. */
let kinds = null;
async function lotKind(lotId) {
  if (!lotId) return null;
  try {
    const { record } = await api(`/r/lots/${lotId}`);
    kinds ||= new Map((await api('/recipes')).items.map(item => [item.id, item.kind]));
    return ['raw', 'pack'].includes(kinds.get(record.item_id)) ? 'incoming' : 'batch';
  } catch { return null; }
}
function showChecks(form, kind) {
  const incoming = kind === 'incoming';
  for (const name of ['appearance', 'quantity_ok', 'certificate_ok']) if (form.holder(name)) form.holder(name).hidden = kind != null && !incoming;
  for (const name of ['brix', 'co2', 'ph', 'fill_ml', 'micro']) if (form.holder(name)) form.holder(name).hidden = incoming;
}

/** The machines on the chosen line, shown under the line field. */
function machinesNote(form) {
  const line = form.control('line_id');
  const holder = form.holder('line_id');
  if (!line || !holder) return;
  const hint = h('small', { class: 'mute' });
  holder.append(hint);
  const show = async () => {
    hint.textContent = '';
    if (!line.value) return;
    try {
      const { rows = [] } = await api(`/r/assets?f_line_id=${line.value}&size=20`);
      hint.textContent = translate(rows.length ? `Machines on this line: ${rows.map(row => row.name).join(', ')}` : 'No machines are recorded for this line.');
    } catch { hint.textContent = ''; }
  };
  line.addEventListener('change', show);
  show();
}

/* ---------- create / edit ---------- */

/** Create or edit dialog for a record. `done` receives the saved record's id. `prefill` fills a new record and stays editable. */
export async function openForm(r, record, done, prefill, { hide = [] } = {}) {
  // A new order is raised on its own screen, where the customer can be picked or typed. Every "New order" button comes here.
  if (r.key === 'sales_orders' && !record) { location.hash = '#/order/new'; return; }
  const start = record || prefill || {};
  const main = await fieldSet(r.fields.filter(f => !f.readonly && !hide.includes(f.name)), start, {}, r.key);
  const kept = Object.fromEntries(hide.filter(name => start[name] != null).map(name => [name, start[name]]));
  if (r.key === 'work_orders') machinesNote(main);
  const lines = r.lines ? await lineEditor(r.lines, record?.lines || prefill?.lines) : null;
  const file = !record && ATTACH[r.key] ? filePicker(ATTACH[r.key]) : null;
  let lab = null;
  if (r.key === 'inspections' && main.control('lot_id')) {
    const lot = main.control('lot_id');
    lab = showReadings(main);
    const load = async () => { const kind = await lotKind(lot.value); showChecks(main, kind); lab.verdict.hidden = kind === 'incoming'; lab.setSpec(await specFor(lot.value).catch(() => null)); };
    lot.addEventListener('change', load);
    if (lot.value) await load();
  }
  dialog(`${record ? 'Edit' : 'New'}: ${r.label}`, h('div', {}, main.node, lines?.node, lab?.verdict, file?.node), async () => {
    if (!main.check() || file?.check() === false) throw new Error('Some fields need attention. They are marked below.');
    const body = { ...main.read(), ...kept };
    if (!record) for (const [k, v] of Object.entries(body)) if (v === '') delete body[k];
    if (lines) body.lines = lines.read();
    if (record) body.version = record.version;
    let out;
    try {
      out = await api(`/r/${r.key}${record ? '/' + record.id : ''}`, { method: record ? 'PATCH' : 'POST', body });
    } catch (e) { main.blame(e.message); throw e; }
    await file?.send(r.key, out.id);
    if (r.key === 'supplier_bills') await billResult(out.id);
    else toast('Saved');
    done(out.id);
  });
}

/** Tells the person at once whether the bill matches what was received. */
async function billResult(id) {
  try {
    const { record } = await api(`/r/supplier_bills/${id}`);
    const why = String(record.note || '').split('\n').find(l => l.startsWith('Bill matching: '))?.slice('Bill matching: '.length);
    toast(record.status === 'matched' ? 'Saved. The bill matches the receipt.' : `Saved. The bill does not match. ${why || 'Check the receipt and the amount.'}`, record.status !== 'matched');
  } catch { toast('Saved'); }
}

/* ---------- workflow actions ---------- */

const balanceOf = (key, record) => {
  const total = Number(record.total), paid = Number(record.paid || 0);
  if (!Number.isFinite(total)) return null;
  // What a supplier can be paid is what has been received and not yet paid.
  const due = key === 'purchase_orders' && record.received_value != null ? Number(record.received_value) : total;
  return { left: Math.max(0, Math.round((total - paid) * 100) / 100), due: Math.max(0, Math.round((due - paid) * 100) / 100), text: key === 'invoices'
    ? `Invoice total ${format(total, 'money')} · received ${format(paid, 'money')} · balance left ${format(Math.max(0, total - paid), 'money')}`
    : `Order total ${format(total, 'money')} · paid so far ${format(paid, 'money')}` };
};

/** Runs a record's workflow action, asking first for whatever it needs. */
export async function runAction(key, record, action, done) {
  const send = async input => {
    const out = await api(`/r/${key}/${record.id}/actions/${action.key}`, { method: 'POST', body: { version: record.version, input } });
    toast(`${action.label}: done`);
    done(out);
  };
  if (!action.input) {
    if (!action.danger || confirm(`${action.label}?`)) await send({});
    return;
  }
  const balance = ['invoices:receipt', 'purchase_orders:pay'].includes(`${key}:${action.key}`) ? balanceOf(key, record) : null;
  // The exact balance is offered, so paying in full leaves nothing behind whatever currency is on screen.
  if (balance?.due) action = { ...action, input: action.input.map(f => (f.name === 'amount' && f.default == null ? { ...f, default: balance.due } : f)) };
  const types = new Set(action.input.map(f => f.type));
  // Receipts and production completion need the order lines or the recipe materials.
  const shipping = key === 'sales_orders' && action.key === 'dispatch';
  const detail = types.has('po_receipt') || types.has('component_usage') || shipping ? await api(`/r/${key}/${record.id}`) : null;
  const reservations = shipping && Array.isArray(detail.reservations) && detail.reservations.length ? detail.reservations : null;
  const remaining = reservations ? (detail.record.lines || []).reduce((a, l) => a + Math.max(0, Number(l.qty) - Number(l.shipped_qty || 0)), 0) : null;
  const fields = [...(reservations ? [{ name: 'quantities', label: 'Quantity to ship from each batch', type: 'dispatch_lines' }] : []), ...action.input].filter(f => f.name !== 'client_key' && !(shipping && ['vehicle', 'vehicle_id', 'location_id', 'freight_estimate_id'].includes(f.name))).map(f => (f.name === 'delivered_on' && f.default == null ? { ...f, default: todayIso() } : f));
  const form = await fieldSet(fields, {}, { lines: detail?.record.lines, materials: detail?.materials, planned: Number(detail?.record.qty_planned), reservations, remaining });
  let shipment;
  if (shipping) {
    const [locations, freight] = await Promise.all([api('/orders/' + record.id + '/locations').catch(() => null), api('/orders/' + record.id + '/freight').catch(() => null)]);
    const agreed = (freight?.estimates || []).filter(e => e.status === 'approved');
    const stops = Array.isArray(locations) ? [...locations] : [];
    for (const e of agreed) if (!stops.some(l => (l.location_id ?? l.id) === e.location_id)) stops.push({ location_id: e.location_id, name: e.location });
    const stop = h('select', { 'aria-label': 'Delivery location' }, h('option', { value: '' }, 'Choose a location'), stops.map(l => h('option', { value: l.location_id ?? l.id }, l.name || l.label)));
    const preview = h('div', {});
    const driver = form.control('driver');
    const vehicle = pickBox({ kind: 'vehicles', name: 'vehicle', label: 'Vehicle or plate', allowNew: true,
      onEdit: () => { preview.replaceChildren(); if (driver) driver.value = ''; show(); },
      onPick: async ({ row }) => {
        const v = row.extra || {};
        preview.replaceChildren(h('b', {}, v.plate), h('p', {}, v.summary), v.photo ? h('img', { src: v.photo, alt: row.label, width: 120 }) : null);
        show();
        let person = v.driver;
        if (person == null) person = (await api('/r/vehicles/' + row.id).catch(() => null))?.record?.driver;
        if (driver && vehicle.read().id === row.id) driver.value = person || '';
      } });
    const status = h('p', { role: 'status' });
    const approved = () => (freight?.estimates || []).find(e => e.status === 'approved' && (!stop.value || String(e.location_id) === stop.value) && (!vehicle.read().id || Number(e.vehicle_id) === Number(vehicle.read().id)));
    function show() { const e = approved(); status.textContent = translate(!freight ? 'Freight approval information is unavailable.' : e ? 'Approved freight: ' + format(e.amount, 'money') : 'Freight approval is still missing.'); }
    // The approved freight says where the load goes, in which vehicle and how much of it: start from that.
    const take = e => {
      if (!e) return show();
      stop.value = String(e.location_id);
      vehicle.choose({ id: e.vehicle_id, label: e.name, extra: { plate: e.plate, photo: e.photo } });
      form.table('quantities')?.fill(e.qty);
      show();
    };
    stop.addEventListener('change', () => take(agreed.find(e => String(e.location_id) === stop.value)));
    take(agreed[0]);
    form.node.append(h('label', { class: 'fld' }, 'Delivery location', stop), h('label', { class: 'fld' }, 'Vehicle or plate', vehicle.node), preview, status);
    shipment = () => ({ vehicle: vehicle.read().row?.extra?.plate || vehicle.read().name, vehicle_id: vehicle.read().id, location_id: Number(stop.value) || null, freight_estimate_id: approved()?.id ?? null });
  }
  const label = ATTACH[`${key}:${action.key}`];
  const file = label ? filePicker(label) : null;
  const dispatchKey = key === 'sales_orders' && action.key === 'dispatch' ? crypto.randomUUID() : null;
  let balanceNode = null;
  if (balance && form.control('amount')) {
    const amount = form.control('amount');
    balanceNode = h('p', { class: 'mute', role: 'status' });
    const show = () => {
      const typed = Number(valueOf(amount));
      balanceNode.textContent = translate(balance.text + (key === 'invoices' && typed > 0 ? ` · after this payment ${format(Math.max(0, Math.round((balance.left - typed) * 100) / 100), 'money')} left` : ''));
    };
    amount.addEventListener('input', show);
    show();
  }
  dialog(action.label, h('div', {}, action.note ? h('p', { class: 'mute' }, action.note) : null, balanceNode, form.node, file?.node), async () => {
    if (!form.check() || file?.check() === false) throw new Error('Some fields need attention. They are marked below.');
    const input = form.read();
    if (shipment) Object.assign(input, shipment());
    if (dispatchKey && !input.client_key) input.client_key = dispatchKey;
    try { await send(input); } catch (e) { form.blame(e.message); throw e; }
    await file?.send(key, record.id);
  }, action.label);
}
