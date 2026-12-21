import * as ui from './ui.js';
import { t as translate } from './i18n.js';
import { h, api, format, sheet, resource, state } from './ui.js';
import { pickBox } from './pick.js';
import { plantName } from './units.js';
import { customerIdFor, orderPayload } from './order-logic.js';
import { loadLeaflet, streetTiles } from './geo.js';
import GEO from './geo-data.js';

const field = (label, control) => h('label', { class: 'fld' }, label, control);
const button = (label, onclick) => h('button', { class: 'btn sm', type: 'button', onclick }, label);
const number = (name, value = '') => h('input', { type: 'number', name, min: 0, step: 'any', value });
const post = (path, body) => api(path, { method: 'POST', body });
const roles = { finished: ['Final product', '#198754'], raw: ['Raw material', '#b56800'], pack: ['Packaging', '#6e47ae'] };

const cities = Object.entries(GEO.cities);

export function nearestCity(point) {
  let nearest, distance = Infinity;
  for (const [city, coords] of cities) {
    const metres = point.distanceTo(coords);
    if (metres < distance) { nearest = city; distance = metres; }
  }
  return nearest;
}

// openForm sets the hash. Handle it before the router replaces the current view.
if (typeof window !== 'undefined' && window.navigation) window.navigation.addEventListener('navigate', event => {
  if (!event.hashChange || !event.cancelable || !state.me || new URL(event.destination.url).hash !== '#/order/new') return;
  event.preventDefault();
  openOrder();
});
else if (typeof window !== 'undefined') window.addEventListener('hashchange', event => {
  if (location.hash !== '#/order/new' || !state.me) return;
  event.stopImmediatePropagation();
  history.replaceState(history.state, '', event.oldURL);
  openOrder();
}, true);

// A bookmark has no previous screen to keep behind the dialog.
export function newOrderPage() {
  addEventListener('erp:route', () => openOrder(), { once: true });
  location.replace('#/r/sales_orders');
  return [];
}

async function openOrder() {
  if (!resource('sales_orders')?.can.create) return ui.toast("You don't have access", true);
  const content = h('div', { class: 'oj-form' }, 'Loading…');
  const dialog = sheet('New order', content);
  dialog.classList.add('oj-new');
  const close = dialog.querySelector('.sheet-head button');
  close.type = 'button';
  close.onclick = () => dialog.close();
  let sites, catalogue, stock;
  try {
    [sites, catalogue, stock] = await Promise.all([api('/lookup/sites'), api('/recipes').catch(() => null), api('/reports/stock_on_hand').catch(() => null)]);
  } catch (err) { content.textContent = err.message; return; }
  if (!dialog.open) return;
  const customer = pickBox({ kind: 'customers', name: 'customer', label: 'Customer', allowNew: true });
  const site = h('select', { value: state.me.user.site_id || sites[0]?.id }, sites.map(s => h('option', { value: s.id }, plantName(s.label))));
  const due = h('input', { type: 'date', name: 'due_date', required: true });
  const distance = h('small', {}), message = h('p', { role: 'alert' });
  const request = h('textarea', { name: 'recipe_request', maxlength: 400, placeholder: 'What should be different?' });
  const lines = [], stops = [];
  const lineBox = h('div', {}), stopBox = h('div', {}), total = h('dl', { class: 'oj-figs' });
  const totals = () => {
    let net = 0, excise = 0, vat = 0;
    for (const l of lines) {
      const amount = Number(l.qty.value) * Number(l.price());
      const tax = amount * Number(l.meta.excise_rate || 0) / 100;
      net += amount; excise += tax; vat += (amount + tax) * Number(l.meta.gst_rate ?? 16) / 100;
    }
    total.replaceChildren(...[['Value before tax', net], ['Excise', excise], ['VAT', vat], ['Total', net + excise + vat]].map(([label, v]) => h('div', {}, h('dt', {}, label), h('dd', {}, format(v, 'money')))));
  };
  function updateLines() {
    for (const line of lines) line.remove.hidden = lines.length === 1;
    totals();
  }
  function addLine() {
    const qty = number('qty'), priceBox = h('div', {}), recipeBox = h('div', {}), stockNote = h('small', {});
    const badge = h('span', { class: 'order-role' });
    let price, recipe, picked;
    const line = { qty, meta: {}, price: () => price.readBase ? price.readBase() : price.value };
    function setPrice(v) { price = ui.moneyInput ? ui.moneyInput(v) : number('unit_price', v); priceBox.replaceChildren(price.node || price); }
    const kind = h('select', {}, Object.entries(roles).map(([k, [label]]) => h('option', { value: k }, label)));
    const unit = h('input', { placeholder: 'Unit' }), code = h('input', { placeholder: 'Item code' });
    const details = h('div', { class: 'form', hidden: true }, field('New item type', kind), field('Code', code), field('Unit', unit));
    function showRole(k) { badge.hidden = !k; const [word, color] = roles[k] || ['Other item', '#657482']; badge.textContent = translate(word); badge.style.setProperty('--role-color', color); }
    kind.onchange = () => showRole(kind.value);
    function update({ row, name }) {
      picked = row;
      const info = (catalogue?.items || []).find(i => i.id === row?.id) || {};
      line.meta = { ...info, ...row?.extra };
      details.hidden = !name || !!row || !resource('items')?.can.create;
      showRole(info.kind || ({ final_product: 'finished', raw_material: 'raw', packaging: 'pack' })[line.meta.role] || (!details.hidden ? kind.value : null));
      if (row) setPrice(line.meta.price ?? '');
      const versions = (catalogue?.versions?.[row?.id] || []).filter(v => v.status === 'approved');
      recipe = pickBox({ label: 'Recipe', allowNew: true, options: versions.map(v => ({ id: v.id, label: v.kind + ' recipe, version ' + v.version_no, sub: [v.customer, v.note].filter(Boolean).join(' · ') })) });
      recipeBox.replaceChildren(recipe.node);
      stockNote.textContent = row && stock ? sites.map(s => s.label + ': ' + ((stock.rows || []).filter(r => r.item === (info.name || row.label) && r.site === s.label && r.status === 'available').reduce((n,r) => n + Number(r.qty), 0)) + ' ' + (line.meta.uom || 'units')).join(' · ') : '';
      totals();
    }
    const item = pickBox({ kind: 'items', name: 'item_id', label: 'Item', allowNew: true, onPick: update, onEdit: update });
    item.input.addEventListener('blur', () => { const found = item.read(); if (found.row && found.row !== picked) update(found); });
    setPrice(''); update({}); lines.push(line);
    line.read = async () => {
      const choice = item.read();
      let id = choice.id;
      if (!id && choice.name) {
        if (!resource('items')?.can.create || !code.value.trim() || !unit.value.trim()) throw new Error('Choose a listed item or supply the code and unit for a new item.');
        const saved = await post('/r/items', { name: choice.name, code: code.value.trim(), uom: unit.value.trim(), kind: kind.value });
        id = saved.id; item.choose({ id, label: choice.name, extra: line.meta }, true);
      }
      const r = recipe.read();
      return { item: id, qty: qty.value, price: line.price(), recipe: r.id, request: r.isNew ? r.name : '' };
    };
    line.remove = button('Remove line', () => {
      lines.splice(lines.indexOf(line), 1);
      node.remove();
      updateLines();
    });
    line.remove.classList.add('danger');
    line.remove.prepend('× ');
    const node = h('fieldset', {}, h('legend', {}, h('span', {}, 'Order line', line.remove)), h('div', { class: 'form' }, field('Item *', item.node), badge, details, field('Recipe', recipeBox), field('Quantity *', qty), h('label', { class: 'fld' }, 'Selling price each', ` (${ui.shownCurrency()}) *`, priceBox)), stockNote);
    node.addEventListener('input', totals); lineBox.append(node); updateLines();
  }

  let nearestSeq = 0, distances = [];
  function showDistance() {
    const found = distances.find(r => String(r.site_id) === site.value);
    distance.textContent = found?.distance_km != null ? translate(found.distance_km + ' km from first delivery location') : '';
  }
  site.onchange = () => { nearestSeq++; showDistance(); };
  async function nearest() {
    const seq = ++nearestSeq, row = stops[0]?.row;
    distances = []; showDistance();
    if (!row) return;
    try {
      const d = await api('/nearest-plant?' + new URLSearchParams(Object.entries({ lat: row.lat, lon: row.lon, city: row.city || row.label }).filter(([,v]) => v != null)));
      if (seq !== nearestSeq) return;
      distances = [d, ...(d.others || [])];
      if (sites.some(s => Number(s.id) === Number(d.site_id))) site.value = d.site_id;
      showDistance();
    } catch { if (seq === nearestSeq) distance.textContent = translate('Nearest plant unavailable. Choose a plant.'); }
  }
  function addStop(row) {
    const qty = number('location_qty');
    const stop = { row, qty };
    stops.push(stop);
    const node = h('div', { class: 'form' }, h('b', {}, row.label), field('Quantity (optional)', qty), button('Remove location', () => {
      const i = stops.indexOf(stop); stops.splice(i, 1); node.remove(); if (i === 0) nearest();
    }));
    stopBox.append(node); if (stops.length === 1) nearest();
  }
  let anchor;
  const locations = pickBox({ label: 'Search delivery locations', placeholder: 'Search a city, address or recent location', search: async (q, page) => {
    const params = new URLSearchParams({ q });
    if (customer.read().id) params.set('customer_id', customer.read().id);
    if (anchor) { params.set('lat', anchor.lat); params.set('lon', anchor.lon); }
    const data = await api('/locations/suggest?' + params);
    // Another customer's address is not offered once this order has a customer.
    const who = customer.read(), rows = [], seen = new Set();
    for (const [group, desc] of [['matches','Match'],['recent','Recent'],['nearest','Nearest']]) for (const row of data?.[group] || []) {
      if (who.name && row.customer_id && row.customer_id !== who.id) continue;
      const key = row.id || [row.label,row.lat,row.lon].join('|');
      if (!seen.has(key)) rows.push({ ...row, sub: [desc, row.sub, row.distance_km != null ? row.distance_km + ' km' : ''].filter(Boolean).join(' · ') });
      seen.add(key);
    }
    return { rows: rows.slice((page-1)*20,page*20), total: rows.length };
  }, onPick: ({ row }) => { addStop(row); if (row.lat != null) anchor = row; locations.input.value = ''; } });
  const pin = h('div', { class: 'order-pin' }), coordinates = h('output', {});
  let map, marker, pinned;
  const city = pickBox({ label: 'Search city', placeholder: 'Search city', options: cities.map(([label, point]) => ({ label, point })),
    onPick: ({ row }) => map.setView(row.point, 12) });
  const mapBox = h('div', { hidden: true }, city.node, pin, coordinates);
  dialog.addEventListener('close', () => { map?.off(); map?.stop(); map?.remove(); });
  async function openMap() {
    mapBox.hidden = !mapBox.hidden;
    if (mapBox.hidden) return;
    if (map) return map.invalidateSize();
    try {
      if (!document.querySelector('link[href="/vendor/leaflet/leaflet.css"]')) document.head.append(h('link', { rel: 'stylesheet', href: '/vendor/leaflet/leaflet.css' }));
      const [L, plants] = await Promise.all([loadLeaflet(), api('/search/plants?size=100').catch(() => null)]);
      if (!dialog.open || mapBox.hidden || map) return;
      const plant = plants?.rows.find(r => String(r.id) === site.value);
      const who = customer.read().row;
      const centre = GEO.cities[who?.sub] || GEO.cities[plant?.sub] ||
        (plant?.lat != null ? [plant.lat, plant.lon] : cities.find(([name]) => site.selectedOptions[0]?.text.includes(name))?.[1]);
      map = L.map(pin, { maxZoom: 18 });
      const labels = L.layerGroup();
      for (const [name, point] of cities) L.circleMarker(point, { radius: 3, interactive: false }).bindTooltip(h('span', {}, name), { permanent: true }).addTo(labels);
      streetTiles(L, map, failed => {
        if (failed) { labels.addTo(map); map.fitBounds(cities.map(([, point]) => point)); }
        else labels.remove();
      });
      map.setView(centre || [-3, 23], centre ? 12 : 5);
      map.on('click', ({ latlng }) => {
        anchor = pinned = { lat: latlng.lat, lon: latlng.lng, label: 'Pin ' + latlng.lat.toFixed(4) + ', ' + latlng.lng.toFixed(4) };
        coordinates.replaceChildren(pinned.label, ' · ', translate('Nearest city'), ': ', nearestCity(latlng));
        if (marker) marker.remove();
        marker = L.marker(latlng).addTo(map);
        pinAdd.hidden = false;
      });
    } catch { message.textContent = translate('The delivery map is unavailable.'); }
  }
  const pinAdd = button('Add pinned location', () => { addStop(pinned); pinAdd.hidden = true; });
  pinAdd.hidden = true;
  const send = h('button', { type: 'submit', class: 'btn pri' }, 'Save and compare plants');
  async function submit(e) {
    e.preventDefault(); if (send.disabled) return; send.disabled = true; message.textContent = '';
    try {
      const who = customer.read();
      if (!who.name) throw new Error('Choose or type a customer.');
      if (!lines.length) throw new Error('Add an item to the order.');
      if (lines.some(l => !(Number(l.qty.value) > 0) || l.price() == null || l.price() === '' || !(Number(l.price()) >= 0))) throw new Error('Each line needs a positive quantity and a selling price.');
      const id = await customerIdFor(who, post);
      const values = [];
      for (const l of lines) values.push(await l.read());
      const locations = [];
      for (const { row, qty } of stops) {
        if (!(Number(row.id) > 0) || row.customer_id && row.customer_id !== id) row.id = (await post('/locations', { name: row.label, address: row.address, city: row.city, lat: row.lat, lon: row.lon, customer_id: id })).id, row.customer_id = id;
        locations.push({ id: row.id, qty: qty.value });
      }
      const body = orderPayload({ customer: id, site: site.value, due: due.value, request: [request.value.trim(), ...values.map(l => l.request)].filter(Boolean).join('; '), lines: values, locations });
      const out = await post('/r/sales_orders', body);
      const comparison = await api('/orders/' + out.id + '/plant-options').catch(() => null);
      const chosen = (comparison?.options || []).find(o => Number(o.site_id ?? o.site?.id) === body.site_id);
      if (chosen?.earliest_ready > body.due_date) ui.toast('The selected plant can be ready on ' + chosen.earliest_ready + ', after the delivery deadline.', true);
      location.hash = '#/order/' + out.id + '?at=assignment';
    } catch (err) { message.textContent = translate(err.message); send.disabled = false; }
  }
  addLine();
  dialog.querySelector('form').addEventListener('submit', submit);
  content.replaceChildren(
    field('Customer *', customer.node), lineBox, button('Add line', addLine), h('details', {}, h('summary', {}, 'Request a new recipe'), request),
    h('h3', {}, 'Delivery locations'), locations.node, button('Pin on map', openMap), mapBox, pinAdd, stopBox,
    field('Plant', site), distance, field('Delivery deadline *', due), total, message,
    h('div', { class: 'sheet-actions' }, button('Cancel', () => dialog.close()), send));
}
