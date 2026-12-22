// Small building blocks shared by the finance dialogs: labelled fields, a pick-one row, coloured tag toggles, a searchable list.
import { h, state } from './ui.js';
import { pickBox } from './pick.js';

const toDay = () => new Date().toLocaleDateString('en-CA');
export const today = toDay;

/** A labelled field. `hint` is quiet help text under the control. */
export function field(label, control, { wide = false, hint = null, required = false } = {}) {
  return h('label', { class: `fld ff-field${wide ? ' wide' : ''}` },
    h('span', { class: 'ff-label' }, label, required ? h('i', { class: 'ff-req', 'aria-hidden': 'true' }, ' *') : null),
    control, hint instanceof Node ? hint : hint ? h('small', { class: 'ff-hint' }, hint) : null);
}

export const section = (title, ...children) => h('fieldset', { class: 'ff-section' }, h('legend', {}, title), h('div', { class: 'ff-grid' }, children));

/** One read-only line: a small label above a value. */
export const fact = (label, value, { wide = false } = {}) => h('div', { class: `ff-fact${wide ? ' wide' : ''}` }, h('span', {}, label), h('b', {}, value ?? '–'));

/** Radio cards: choose one of a few. `onChange` gets the new value. */
export function choice(name, options, value, onChange) {
  const box = h('div', { class: 'ff-choice', role: 'radiogroup' });
  for (const [key, label, note] of options) {
    const input = h('input', { type: 'radio', name, value: key, checked: key === value, onchange: () => onChange?.(key) });
    box.append(h('label', { class: 'ff-card' }, input, h('span', {}, h('b', {}, label), note ? h('small', {}, note) : null)));
  }
  box.read = () => box.querySelector('input:checked')?.value;
  return box;
}

/** Coloured toggle buttons for tags. */
export function tagToggles(tags, selected = []) {
  const on = new Set(selected.map(Number));
  const box = h('div', { class: 'ff-tags' });
  const add = tag => box.append(h('button', {
    type: 'button', class: `fk-tag fk-${tag.color} ff-tag`, 'data-id': tag.id, 'aria-pressed': String(on.has(Number(tag.id))),
    onclick: e => { const id = Number(tag.id); on.has(id) ? on.delete(id) : on.add(id); e.currentTarget.setAttribute('aria-pressed', String(on.has(id))); }
  }, document.createTextNode(tag.name)));
  tags.forEach(add);
  box.read = () => [...on];
  box.add = tag => { on.add(Number(tag.id)); add(tag); };
  if (!tags.length) box.append(h('small', { class: 'mute' }, 'No tags yet.'));
  return box;
}

/** A searchable list; empty text means "nothing chosen". */
export function searchBox(label, options, { value = '', placeholder = 'Search…', onPick } = {}) {
  const pick = pickBox({ label, options, value: options.find(o => String(o.id) === String(value)) || '', placeholder, onPick, onEdit: onPick });
  pick.node.classList.add('ff-pick');
  return pick;
}

/** Keeps a button disabled until `ready()` says the form is complete. */
export function gate(dialogEl, ready) {
  const button = dialogEl.querySelector('.acts .btn.pri');
  const update = () => { if (button) button.disabled = !ready(); };
  dialogEl.addEventListener('input', update);
  dialogEl.addEventListener('change', update);
  update();
  return update;
}

export const currencyCode = () => state.currency || state.me?.base_currency || '';
