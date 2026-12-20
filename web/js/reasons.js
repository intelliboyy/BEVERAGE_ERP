import { h, api } from './ui.js';

let catalogue;
export function reasonField(kind, decision = 'approved', existing) {
  const input = existing || h('textarea', { name: 'note', maxlength: 500, 'aria-label': 'Note' });
  const select = h('select', { 'aria-label': 'Common reasons', onchange: () => { if (select.value) input.value = select.value; } });
  const node = h('div', {}, select, existing ? null : input);
  let mode = decision;
  const populate = async next => {
    mode = next;
    const data = await (catalogue ||= api('/reasons').catch(() => { catalogue = null; return {}; }));
    const choices = data[mode === 'rejected' ? 'reject' : 'approve'] || {};
    select.replaceChildren(h('option', { value: '' }, 'Choose a common reason'), ...(choices[kind] || choices.general || []).map(value => h('option', { value }, value)));
  };
  populate(mode);
  return { node, setDecision: populate, read: () => {
    const value = input.value.trim();
    if (mode === 'rejected' && !value) throw new Error('Enter a reason for rejection.');
    return value;
  } };
}
