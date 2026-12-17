// Form inputs built from the server's field metadata.
import { h, api, state, toast, dialog, nice } from './ui.js';

const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

async function input(f, value) {
  const common = { name: f.name, required: f.required };
  if (f.type === 'ref') {
    const options = await api(`/lookup/${f.to}`);
    if (value != null && !options.some(o => o.id === value)) options.unshift({ id: value, label: `#${value}` });
    return h('select', { ...common, value: value ?? '' }, h('option', { value: '' }, 'Choose…'), options.map(o => h('option', { value: o.id }, o.label)));
  }
  if (f.type === 'select') {
    const options = (value == null && f.createOptions) || f.options;
    const initial = value ?? (options.length === 1 ? options[0] : f.required ? '' : options[0]);
    return h('select', { ...common, value: initial }, f.required ? h('option', { value: '' }, 'Choose…') : null, options.map(o => h('option', { value: o }, cap(nice(o)))));
  }
  if (f.type === 'textarea') return h('textarea', { ...common, value: value ?? '' });
  if (f.type === 'bool') return h('input', { name: f.name, type: 'checkbox', checked: value === 1 || value === true });
  const types = { number: 'number', money: 'number', date: 'date', email: 'email', month: 'month', time: 'time' };
  return h('input', { ...common, type: types[f.type] || 'text', step: ['number', 'money'].includes(f.type) ? 'any' : null, value: value ?? '' });
}

const valueOf = el => (el.type === 'checkbox' ? el.checked : el.value);
const collect = (fields, controls) => Object.fromEntries(fields.map((f, i) => [f.name, valueOf(controls[i])]));

export async function fieldSet(fields, values = {}) {
  const controls = await Promise.all(fields.map(f => input(f, values[f.name] ?? (values.id ? null : f.default ?? (f.from ? state.me.user[f.from] : null)))));
  const labels = fields.map((f, i) => h('label', { class: 'fld' + (f.type === 'textarea' ? ' wide' : '') }, f.label + (f.required ? ' *' : ''), controls[i]));
  const node = h('div', { class: 'form' }, labels);
  // Some fields only matter for one kind of record.
  const kind = controls[fields.findIndex(f => f.name === 'type')];
  if (kind && fields.some(f => f.showFor)) {
    const show = () => fields.forEach((f, i) => { if (f.showFor) labels[i].hidden = !f.showFor.includes(kind.value); });
    kind.addEventListener('change', show);
    show();
  }
  // A hidden field is sent empty.
  return { node, read: () => Object.fromEntries(fields.map((f, i) => [f.name, labels[i].hidden ? '' : valueOf(controls[i])])) };
}

async function lineEditor(fields, existing) {
  const rows = [];
  const box = h('div', { class: 'lines' });
  const add = async (values = {}) => {
    const controls = await Promise.all(fields.map(f => input(f, values[f.name])));
    const row = { controls };
    const node = h('div', { class: 'line' }, fields.map((f, i) => h('label', { class: 'fld' }, f.label, controls[i])),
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

/** Create or edit dialog for a record. `done` receives the saved record's id. */
export async function openForm(r, record, done) {
  const main = await fieldSet(r.fields.filter(f => !f.readonly), record || {});
  const lines = r.lines ? await lineEditor(r.lines, record?.lines) : null;
  dialog(`${record ? 'Edit' : 'New'}: ${r.label}`, h('div', {}, main.node, lines?.node), async () => {
    const body = main.read();
    if (!record) for (const [k, v] of Object.entries(body)) if (v === '') delete body[k];
    if (lines) body.lines = lines.read();
    if (record) body.version = record.version;
    const out = await api(`/r/${r.key}${record ? '/' + record.id : ''}`, { method: record ? 'PATCH' : 'POST', body });
    toast('Saved');
    done(out.id);
  });
}

/** Runs a record's workflow action, asking first for whatever it needs. */
export async function runAction(key, record, action, done) {
  const send = async input => {
    const out = await api(`/r/${key}/${record.id}/actions/${action.key}`, { method: 'POST', body: { version: record.version, input } });
    toast(`${action.label}: done`);
    done(out);
  };
  if (action.input) {
    const form = await fieldSet(action.input);
    dialog(action.label, h('div', {}, action.note ? h('p', { class: 'mute' }, action.note) : null, form.node), () => send(form.read()), action.label);
  } else if (!action.danger || confirm(`${action.label}?`)) await send({});
}
