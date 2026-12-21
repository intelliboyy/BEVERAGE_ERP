// Currency settings: the books' base currency and the USD rate shown on invoices.
import { h, api, state, toast, head, card, notice, attempt } from './ui.js';

const BASES = [['CDF', 'Congolese franc (CDF)'], ['INR', 'Indian rupee (INR)']];

export async function currencyPage(ctx) {
  const current = await api('/settings/currency');
  const canEdit = Boolean(state.me?.resources?.find(r => r.key === 'accounts')?.can.edit);
  const form = ctx.state.form ??= { base_currency: current.base_currency, usd_rate: String(current.usd_rate ?? '') };
  const problem = ctx.state.problem;
  // The API does not say whether the books have entries. A 409 on a base change tells us, and from then on the base is plain text.
  const locked = ctx.state.locked ??= false;
  const save = () => attempt(async () => {
    const rate = Number(form.usd_rate);
    if (!(rate > 0)) { ctx.state.problem = 'Enter a USD rate above zero.'; return ctx.refresh(); }
    ctx.state.problem = '';
    let out;
    try {
      out = await api('/settings/currency', { method: 'POST', body: { base_currency: form.base_currency, usd_rate: rate } });
    } catch (e) {
      if (e.status !== 409) throw e;
      ctx.state.locked = true;
      form.base_currency = current.base_currency;
      return ctx.refresh();
    }
    state.me.base_currency = out.base_currency;
    state.usdRate = Number(out.usd_rate);
    toast('Currency settings saved');
    ctx.state.form = null;
    ctx.refresh();
  });
  if (!canEdit) return [...notice('Currency', `Books are kept in ${current.base_currency}. One USD is ${current.usd_rate} ${current.base_currency}.`)];
  return [head('Currency'), card(null, h('div', { class: 'form' },
    locked
      ? h('div', { class: 'fld' }, h('span', {}, 'Base currency'), h('b', {}, BASES.find(([v]) => v === current.base_currency)?.[1] || current.base_currency), h('small', { class: 'mute' }, 'Fixed, because the books already have entries.'))
      : h('label', { class: 'fld' }, 'Base currency', h('select', { value: form.base_currency, onchange: e => { form.base_currency = e.target.value; } },
        BASES.map(([v, l]) => h('option', { value: v }, l))), h('small', { class: 'mute' }, 'It cannot change once the first ledger entry exists.')),
    h('label', { class: 'fld' }, `${form.base_currency} per 1 USD`, h('input', { type: 'number', step: 'any', min: 0, value: form.usd_rate, oninput: e => { form.usd_rate = e.target.value; } }),
      problem ? h('small', { class: 'error' }, problem) : null)),
  h('div', { class: 'acts' }, h('button', { class: 'btn pri', onclick: save }, 'Save')))];
}
