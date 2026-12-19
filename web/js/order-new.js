// New order: the person who places it chooses customer, product, recipe, quantity, price and deadline,
// sees what each plant already has on the shelf and the total with excise and VAT, then goes straight to the plant comparison.
import { h, api, dialog, format, head, notice, resource, state } from './ui.js';
import { note, pickOrType, say } from './fields.js';
import { customerIdFor } from './order-logic.js';
import { plantName, withUnit } from './units.js';

const round2 = value => Math.round(value * 100) / 100;
const settle = promise => promise.then(data => ({ data }), error => ({ error }));
const unavailable = text => h('p', { class: 'mute' }, text);

export async function newOrderPage(ctx) {
  const orders = resource('sales_orders');
  if (!orders?.can.create) return notice("You don't have access", 'Ask the Managing Director to place the order.');
  const [customers, items, recipes, sites, stock] = await Promise.all([api('/lookup/customers'), api('/lookup/items'), settle(api('/recipes')), api('/lookup/sites'), settle(api('/reports/stock_on_hand'))]);
  const finished = recipes.data ? recipes.data.items.filter(item => item.kind === 'finished') : (await settle(api('/r/items?f_kind=finished&size=100'))).data?.rows?.map(row => ({ id: row.id, name: row.name })) || items;
  const form = ctx.state.form ||= { customer: '', product: '', recipe: '', qty: '', price: '', due: '', request: '' };
  const err = Object.fromEntries(['customer', 'product', 'qty', 'price', 'due'].map(key => [key, note()]));
  const say_ = (key, text) => say(err[key], text);

  const customer = pickOrType({ options: customers, name: 'customer', label: 'Customer', value: form.customer, placeholder: 'Pick a customer or type a new name' });
  const product = h('select', { name: 'item_id', value: form.product }, h('option', { value: '' }, 'Choose…'), finished.map(i => h('option', { value: i.id }, i.name || i.label)));
  const recipe = h('select', { name: 'recipe_version_id', 'aria-label': 'Recipe' });
  const recipeNote = h('small', { class: 'mute oj-recipe-note', 'aria-live': 'polite' });
  const qty = h('input', { type: 'number', name: 'qty', min: 0, step: 'any', inputmode: 'decimal', value: form.qty });
  const price = h('input', { type: 'number', name: 'unit_price', min: 0, step: 'any', inputmode: 'decimal', value: form.price });
  const due = h('input', { type: 'date', name: 'due_date', value: form.due });
  const where = h('div', { class: 'oj-stock', 'aria-live': 'polite' });
  const total = h('dl', { class: 'oj-figs oj-total', 'aria-live': 'polite' });
  const rates = { excise: 0, vat: 16 };

  // Each approved recipe in words: its version, what differs from the standard, and what one unit costs.
  const items_ = new Map((recipes.data?.items || []).map(item => [item.id, item]));
  const costOf = version => (version.components || []).reduce((sum, line) => sum + line.qty_per_unit * (items_.get(line.component_id)?.std_cost ?? 0), 0);
  const nameOf = id => items_.get(id)?.name || 'an item';
  const difference = (version, standard) => {
    if (!standard || version === standard) return '';
    const base = new Map(standard.components.map(line => [line.component_id, line]));
    const now = new Map(version.components.map(line => [line.component_id, line]));
    const parts = [...[...now.keys()].filter(id => !base.has(id)).map(id => `adds ${nameOf(id)}`), ...[...base.keys()].filter(id => !now.has(id)).map(id => `leaves out ${nameOf(id)}`),
      ...[...now.keys()].filter(id => base.has(id) && Math.abs(now.get(id).qty_per_unit - base.get(id).qty_per_unit) > 1e-9).map(id => `changes the amount of ${nameOf(id)}`)];
    return parts.length ? `differs from the standard: ${parts.slice(0, 3).join(', ')}${parts.length > 3 ? ` and ${parts.length - 3} more` : ''}` : 'same ingredients as the standard';
  };
  const drawRecipes = () => {
    const versions = (recipes.data?.versions?.[product.value] || []).filter(v => v.status === 'approved');
    const standard = versions.find(v => v.kind === 'standard');
    const unit = finished.find(i => String(i.id) === product.value)?.uom || 'unit';
    // The option stays short so it is never cut off; the difference and the cost go on the line below the field.
    const words = v => [v === standard ? 'Same ingredients as the standard recipe' : difference(v, standard)[0].toUpperCase() + difference(v, standard).slice(1),
      recipes.data?.showCost ? `costs ${format(costOf(v), 'money')} per ${unit}` : null].filter(Boolean).join(' · ');
    const custom = versions.filter(v => v.kind === 'custom');
    recipe.replaceChildren(h('option', { value: '' }, standard ? `Standard recipe, version ${standard.version_no}` : 'Standard recipe'),
      ...custom.map(v => h('option', { value: v.id }, `Custom recipe, version ${v.version_no}${v.note ? ` (${v.note})` : ''}`)));
    recipe.value = form.recipe;
    if (recipe.value !== form.recipe) recipe.value = '';
    recipeNote.textContent = !standard ? '' : words(custom.find(v => String(v.id) === recipe.value) || standard);
  };

  const drawStock = () => {
    const name = finished.find(i => String(i.id) === product.value)?.name;
    if (!product.value) return where.replaceChildren(unavailable('Choose a product to see finished stock at each plant.'));
    if (stock.error) return where.replaceChildren(unavailable('Finished stock is not available to you.'));
    const rows = (stock.data.rows || []).filter(row => row.item === name && row.status === 'available');
    const unit = rows[0]?.uom || finished.find(i => String(i.id) === product.value)?.uom;
    where.replaceChildren(h('h3', {}, 'Finished stock now'), h('ul', {}, sites.map(site => {
      const row = rows.find(r => r.site === site.label);
      return h('li', {}, h('span', {}, plantName(site.label)), h('b', {}, withUnit(row?.qty ?? 0, unit, format(row?.qty ?? 0, 'number'))));
    })));
  };

  const drawTotal = () => {
    const amount = round2((Number(qty.value) || 0) * (Number(price.value) || 0));
    const excise = round2(amount * rates.excise / 100);
    const vat = round2((amount + excise) * rates.vat / 100);
    total.replaceChildren(...[['Value before tax', amount], [`Excise${rates.excise ? ` ${rates.excise}%` : ''}`, excise], [`VAT ${rates.vat}%`, vat], ['Total', round2(amount + excise + vat)]]
      .map(([label, value], i, all) => h('div', { class: i === all.length - 1 ? 'oj-grand' : null }, h('dt', {}, label), h('dd', {}, format(value, 'money')))));
  };

  const choose = async () => {
    form.product = product.value;
    drawRecipes(); drawStock();
    if (!product.value) { drawTotal(); return; }
    try {
      const { record } = await api(`/r/items/${product.value}`);
      rates.excise = Number(record.excise_rate) || 0;
      rates.vat = Number(record.gst_rate ?? 16);
      if (!price.value) price.value = record.price ?? '';
    } catch { /* the saved order carries the exact figures */ }
    drawTotal();
  };
  product.addEventListener('change', choose);
  recipe.addEventListener('change', () => { form.recipe = recipe.value; drawRecipes(); });
  for (const [control, key] of [[customer.input, 'customer'], [recipe, 'recipe'], [qty, 'qty'], [price, 'price'], [due, 'due']]) control.addEventListener('input', () => { form[key] = control.value; drawTotal(); });
  product.value = form.product;
  drawRecipes(); drawStock(); drawTotal();
  if (form.product) choose();

  const requested = h('p', { class: 'mute oj-request', role: 'status' });
  const drawRequest = () => {
    requested.replaceChildren(...(form.request ? [`A new recipe will be requested from Quality for this order: "${form.request}" `, h('button', { type: 'button', class: 'btn sm', onclick: () => { form.request = ''; drawRequest(); } }, 'Remove the request')] : []));
  };
  const askRecipe = () => {
    const text = h('textarea', { name: 'note', maxlength: 400, value: form.request || '' });
    const problem = note();
    dialog('Request a new recipe for this order', h('div', {}, h('p', { class: 'mute' }, 'Quality writes and approves the recipe. The stock count waits for it.'),
      h('label', { class: 'fld wide' }, 'What should be different? *', text, problem)), async () => {
      say(problem, text.value.trim() ? '' : 'Say what the new recipe should be.');
      if (!text.value.trim()) throw new Error('Some fields need attention. They are marked below.');
      form.request = text.value.trim();
      drawRequest();
    }, 'Add to the order');
  };
  drawRequest();
  const send = h('button', { type: 'submit', class: 'btn pri oj-save' }, 'Save and compare plants');
  const submit = async event => {
    event.preventDefault();
    const who = customer.read();
    say_('customer', who.name ? '' : 'Customer is required.');
    say_('product', product.value ? '' : 'Product is required.');
    say_('qty', Number(qty.value) > 0 ? '' : 'Quantity must be above zero.');
    say_('price', price.value !== '' && Number(price.value) >= 0 ? '' : 'Selling price is required.');
    say_('due', due.value ? '' : 'Delivery deadline is required.');
    if (Object.values(err).some(box => !box.hidden)) return;
    send.disabled = true;
    try {
      // A name the list does not have is added now, as the screen said ("New: ...").
      const customerId = await customerIdFor(who, (path, body) => api(path, { method: 'POST', body }));
      const out = await api('/r/sales_orders', { method: 'POST', body: {
        customer_id: Number(customerId), ...(form.request ? { recipe_request: { note: form.request } } : {}), site_id: state.me.user.site_id || sites[0].id, date: new Date().toLocaleDateString('en-CA'), due_date: due.value,
        lines: [{ item_id: Number(product.value), qty: Number(qty.value), unit_price: Number(price.value), ...(recipe.value ? { recipe_version_id: Number(recipe.value) } : {}) }]
      } });
      ctx.state.form = null;
      location.hash = `#/order/${out.id}?at=assignment`;
    } catch (e) {
      const field = /^(quantity|unit price|price)/i.test(e.message) ? 'qty' : /customer/i.test(e.message) ? 'customer' : /due|deadline/i.test(e.message) ? 'due' : null;
      if (field) say_(field, e.message);
      else say_('product', e.message);
      send.disabled = false;
    }
  };

  return h('section', { class: 'oj-new' }, head('New order', 'Choose what the customer wants. The plants are compared next.'),
    h('form', { class: 'card oj-form', onsubmit: submit, novalidate: true },
      h('div', { class: 'form' },
        h('label', { class: 'fld' }, 'Customer *', customer.node, err.customer),
        h('label', { class: 'fld' }, 'Product *', product, err.product),
        h('label', { class: 'fld wide' }, 'Recipe', recipe, recipeNote),
        h('div', { class: 'wide oj-ask' }, h('button', { type: 'button', class: 'btn sm', onclick: askRecipe }, 'Request a new recipe for this order'), requested),
        h('label', { class: 'fld' }, 'Quantity *', qty, err.qty),
        h('label', { class: 'fld' }, 'Selling price each *', price, err.price),
        h('label', { class: 'fld' }, 'Delivery deadline *', due, err.due)),
      where, total, h('div', { class: 'acts' }, send)));
}
