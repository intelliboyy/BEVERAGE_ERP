import { api, attempt, dialog, h, state } from './ui.js';
import { pickBox } from './pick.js';
import { unitWord } from './units.js';

const button = (label, onclick) => h('button', { type: 'button', class: 'btn sm', onclick }, label);
const title = 'Edit delivery locations';

export function dispatchLocations(ctx, order, station, freight) {
  const user = state.me.user;
  if (station.look === 'locked' || !freight?.data?.can.forward || !freight.data.can.estimate ||
      !user.roles.some(r => r.key === 'managing_director' || (r.key === 'site_manager' && user.site_id === order.site.id))) return null;
  return button(title, () => attempt(() => edit(ctx, order.id, order.uom)));
}

async function edit(ctx, id, uom) {
  const path = `/orders/${id}/locations`;
  const current = await api(path);
  const list = h('div', { class: 'lines' });
  const stops = [];
  function add(row) {
    const qty = h('input', { type: 'number', min: '0.001', step: '0.001', value: row.qty ?? '', disabled: row.locked });
    const stop = { row, qty };
    const node = h('div', { class: 'line' },
      h('div', { class: 'loc-name' }, h('b', {}, document.createTextNode(row.label || row.name || '')), (row.address || row.city) && h('small', { class: 'mute' }, document.createTextNode(row.address || row.city))),
      h('label', { class: 'fld' }, 'Quantity (optional)', h('span', { class: 'unit-input' }, qty, uom ? h('span', { class: 'mute' }, unitWord(uom, 2)) : null)),
      row.locked ? h('span', { class: 'mute' }, 'Shipped · Locked') : button('Remove location', () => {
        stops.splice(stops.indexOf(stop), 1);
        node.remove();
      }));
    stops.push(stop);
    list.append(node);
  }
  current.forEach(add);
  const picker = pickBox({
    label: 'Search delivery locations', placeholder: 'Search or enter a location', allowNew: true,
    search: async q => {
      const { matches } = await api(path + '/suggest?' + new URLSearchParams({ q }));
      return { rows: matches, total: matches.length };
    },
    onPick: ({ row }) => { add(row); picker.input.value = ''; }
  });
  const addTyped = () => {
    const { name, row } = picker.read();
    if (name) add(row || { label: name });
    picker.input.value = '';
  };
  picker.input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.defaultPrevented) { e.preventDefault(); addTyped(); }
  });
  dialog(title, h('div', { class: 'lines' },
    h('p', { class: 'mute', tabindex: -1, autofocus: true }, 'Changing a location or its quantity requires a new freight estimate and approval.'),
    h('div', { class: 'line' }, picker.node, button('Add location', addTyped)), list), async () => {
    addTyped();
    const locations = [];
    for (const { row, qty } of stops) {
      if (!row.id) row.id = (await api(path, { method: 'POST', body: {
        name: row.label, city: row.city, lat: row.lat, lon: row.lon
      } })).id;
      locations.push({ location_id: row.id, qty: qty.value === '' ? null : Number(qty.value) });
    }
    await api(path, { method: 'PUT', body: { locations } });
    await ctx.refresh();
  });
}
