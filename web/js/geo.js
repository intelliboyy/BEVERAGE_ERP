// Network map: plants, customers, suppliers and open orders on a street map (Leaflet, loaded on this page only).
// The map lives inside a shadow root, so the live refresh (morph.js) can patch the panel and drawer around it
// without ever touching, recreating or moving the map.
import { h, s, api, head, empty, notice, short, format, resource } from './ui.js';
import { pickBox } from './pick.js';
import GEO, { place, fan, lookOf, lineStyle, tilesFailed, orderSentence } from './geo-data.js';

const KINDS = [['plants', 'Plants', 'plant'], ['customers', 'Customers', 'customer'], ['suppliers', 'Suppliers', 'supplier'], ['orders', 'Orders', 'order']];
const OPEN = new Set(['issued', 'open', 'partial', 'overdue']);
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const CREDIT = '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';
const DRC_CENTRE = [-3, 23.5];
const OUTLINE = GEO.outline.map(([lon, lat]) => [lat, lon]);

// Only ask for what the role may read; null means not available to this role (or not reachable), which is not the same as none.
const rowsOf = key => (resource(key)?.can.view ? api(`/insights/${key}`).then(d => d?.rows || [], () => null) : Promise.resolve(null));
const nameKey = v => String(v || '').trim().toLowerCase();
const isDark = () => {
  const t = document.documentElement.dataset.theme;
  return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
};

let loading;
export function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  return (loading ??= new Promise((ok, bad) => {
    const tag = h('script', { src: '/vendor/leaflet/leaflet.js' });
    tag.onload = () => ok(window.L);
    tag.onerror = () => { loading = null; tag.remove(); bad(new Error('The map library could not be loaded.')); };
    document.head.append(tag);
  }));
}

/** Everything the page shows, built from what this role may read. */
function model({ sites, customers, suppliers, invoices, pos, net }) {
  const due = new Map();
  for (const v of invoices || []) if (OPEN.has(v.status)) due.set(v.customer_id, (due.get(v.customer_id) || 0) + (Number(v.total) - Number(v.paid || 0)) * (Number(v.fx_rate) || 1));
  const spend = new Map();
  for (const o of pos || []) {
    if (o.status === 'cancelled') continue;
    const t = spend.get(o.supplier_id) || { sum: 0, n: 0 };
    spend.set(o.supplier_id, { sum: t.sum + (Number(o.total) || 0), n: t.n + 1 });
  }
  const mk = (kind, prefix, rows) => (rows || []).map(r => ({ key: `${prefix}:${r.id}`, kind, r, name: r.name || `#${r.id}`, label: kind === 'plants' && r.city ? `${r.city} plant` : r.name || `#${r.id}`, at: place(r) }));
  const plants = mk('plants', 'p', sites);
  const custs = mk('customers', 'c', customers);
  const sups = mk('suppliers', 's', suppliers);
  const plantById = new Map(plants.map(p => [p.r.id, p]));
  const custByName = new Map(custs.map(c => [nameKey(c.name), c]));
  const custById = new Map(custs.map(c => [c.r.id, c]));
  // A route from the server places an end even when this role cannot read the plant or customer record.
  const end = (known, r) => (known?.at ? known : r && place(r) ? { at: place(r), key: null } : null);
  const orders = (net?.orders || []).map(o => {
    const plant = plantById.get(o.site?.id);
    const cust = custById.get(o.customer_id) || custByName.get(nameKey(o.customer));
    const from = end(plant, o.route?.from), to = end(cust, o.route?.to);
    return { key: `o:${o.id}`, kind: 'orders', o, name: o.number || `Order ${o.id}`, label: o.number || `Order ${o.id}`, from, to, plant, cust, look: lookOf(o), line: Boolean(from && to) };
  });
  for (const p of plants) p.open = orders.filter(x => x.o.site?.id === p.r.id).length;
  for (const c of custs) { c.open = orders.filter(x => x.cust === c).length; c.due = due.get(c.r.id) || 0; }
  for (const x of sups) Object.assign(x, spend.get(x.r.id) || { sum: 0, n: 0 });
  const all = [...plants, ...custs, ...sups];
  const points = all.filter(i => i.at);
  return {
    items: { plants, customers: custs, suppliers: sups, orders },
    na: { plants: sites == null, customers: customers == null, suppliers: suppliers == null, orders: net == null },
    points, stages: net?.stations || [], hasDue: invoices != null, hasPos: pos != null,
    unplaced: all.length - points.length, undrawn: orders.filter(x => !x.line).length
  };
}

const where = it => it.r.city || it.r.state || 'City not recorded';
function facts(it, d) {
  const r = it.r;
  if (it.kind === 'plants') return [['City', where(it)], ['Open orders', format(it.open, 'number')], ['Currency', r.currency]];
  if (it.kind === 'customers') return [['City', where(it)], ['Open orders', format(it.open, 'number')], d.hasDue ? ['Receivable', format(it.due, 'money')] : null];
  if (it.kind === 'suppliers') return [['City', where(it)], d.hasPos ? ['Purchase orders', `${format(it.n, 'number')} · ${short(it.sum)}`] : null];
  const o = it.o;
  const left = o.days_left == null ? '' : o.days_left < 0 ? ` (${-o.days_left} days late)` : ` (${o.days_left} days left)`;
  return [o.product ? ['Product', productLine(o)] : null, ['Route', `${o.site?.name || 'Plant'} → ${o.customer || 'Customer'}`],
    ['Status', lineStyle(it.look).label], o.due_date ? ['Due', format(o.due_date, 'date') + left] : null];
}
const productLine = o => `${o.product}${o.qty != null ? ' · ' + format(o.qty, 'number') + (o.uom ? ' ' + o.uom : '') : ''}`;
const linkOf = it => (it.kind === 'orders' ? [`#/order/${it.o.id}`, 'Open the order']
  : [`#/r/${{ plants: 'sites', customers: 'customers', suppliers: 'suppliers' }[it.kind]}/${it.r.id}`, 'Open the record']);

/* Map side: imperative, kept across refreshes */

function pinIcon(L, it, selected) {
  const shape = { plants: s('rect', { x: 4, y: 4, width: 16, height: 16, rx: 3 }), customers: s('circle', { cx: 12, cy: 12, r: 9 }), suppliers: s('polygon', { points: '12,3 22,21 2,21' }) }[it.kind];
  return L.divIcon({
    className: `gm-pin gm-${it.kind}${selected ? ' gm-sel' : ''}`, iconSize: [24, 24], iconAnchor: [12, 12],
    html: h('div', { class: 'gm-pin-in' }, s('svg', { viewBox: '0 0 24 24', width: 24, height: 24, 'aria-hidden': 'true' }, shape), h('span', { class: 'gm-label' }, it.label))
  });
}

export function streetTiles(L, map, onFallback) {
  let loaded = 0, errors = 0, fallback = false;
  const started = Date.now();
  const tiles = L.tileLayer(TILES, { maxZoom: 18, referrerPolicy: 'origin', keepBuffer: 1, updateWhenZooming: false, attribution: CREDIT }).addTo(map);
  const outline = L.polygon(OUTLINE, { className: 'gm-outline', interactive: false });
  const judge = () => {
    const failed = tilesFailed({ errors, loaded, waitedMs: Date.now() - started });
    if (failed === fallback) return;
    fallback = failed;
    if (failed) outline.addTo(map); else outline.remove();
    onFallback(failed);
  };
  tiles.on('tileerror', () => { errors++; judge(); });
  tiles.on('tileload', () => { loaded++; judge(); });
  const timer = setTimeout(judge, 10500);
  map.once('unload', () => clearTimeout(timer));
}

async function createMap(ctx) {
  const st = ctx.state;
  const L = await loadLeaflet();
  const root = st.host.shadowRoot;
  await Promise.all([...root.querySelectorAll('link')].map(l => (l.sheet ? 1 : new Promise(ok => { l.onload = l.onerror = ok; }))));
  if (st.gone || !st.host.isConnected) return null;
  const canvas = root.querySelector('.gm-canvas');
  const map = L.map(canvas, { zoomControl: false, attributionControl: false, minZoom: 4, maxZoom: 18 });
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  L.control.attribution({ prefix: false }).addAttribution(CREDIT).addTo(map);
  const m = { L, map, canvas, markers: new Map(), lines: new Map(), groups: {}, offs: new Map(), fitted: false };
  m.customers = L.canvas();
  for (const [k] of KINDS) m.groups[k] = L.layerGroup().addTo(map);
  streetTiles(L, map, failed => { st.fallback = failed; ctx.refresh(); });
  const sizing = new ResizeObserver(() => map.invalidateSize());
  sizing.observe(canvas);
  // A zoom still animating when the page is left would finish on a removed map and throw; stop it first.
  m.stop = () => { sizing.disconnect(); map.off(); map.stop(); map.remove(); };
  map.on('zoomend', () => arrange(ctx));
  map.setView(DRC_CENTRE, 5);
  return m;
}

/** Puts every pin and line where it belongs without recreating anything. */
function arrange(ctx) {
  const st = ctx.state, m = st.m, d = st.data;
  if (!m || st.gone || !d) return;
  const { L, map } = m;
  m.canvas.dataset.dark = isDark() ? '1' : '';
  m.canvas.classList.toggle('gm-names', map.getZoom() >= 7);
  m.offs = fan(d.points.map(i => ({ key: i.key, at: i.at })));
  const spot = it => {
    const z = map.getZoom(), o = (it.key && m.offs.get(it.key)) || { dx: 0, dy: 0 };
    return map.unproject(map.project(it.at, z).add([o.dx, o.dy]), z);
  };
  const seen = new Set();
  for (const it of d.points) {
    seen.add(it.key);
    const selected = st.sel === it.key, sig = `${it.label}|${selected}`;
    let rec = m.markers.get(it.key);
    if (!rec) {
      const marker = it.kind === 'customers' ? L.circleMarker(spot(it), { renderer: m.customers, radius: selected ? 9 : 6, color: '#2563eb', fillOpacity: .8 }).bindTooltip(h('span', {}, it.label)) : L.marker(spot(it), { icon: pinIcon(L, it, selected), keyboard: true, title: it.label, alt: `${it.kind.replace(/s$/, '')}: ${it.label}` });
      marker.on('click', () => select(ctx, it.key, 'map'));
      marker.on('keypress', e => { if (e.originalEvent.key === 'Enter' || e.originalEvent.key === ' ') select(ctx, it.key, 'map'); });
      rec = { marker, sig, kind: it.kind };
      m.markers.set(it.key, rec);
    } else {
      rec.marker.setLatLng(spot(it));
      if (sig !== rec.sig) { if (it.kind === 'customers') rec.marker.setRadius(selected ? 9 : 6); else rec.marker.setIcon(pinIcon(L, it, selected)); rec.sig = sig; }
    }
    if (st.on[it.kind]) m.groups[it.kind].addLayer(rec.marker); else m.groups[it.kind].removeLayer(rec.marker);
  }
  for (const [key, rec] of m.markers) if (!seen.has(key)) { m.groups[rec.kind].removeLayer(rec.marker); m.markers.delete(key); }

  const drawn = new Set();
  for (const it of d.items.orders) {
    if (!it.line) continue;
    drawn.add(it.key);
    const style = lineStyle(it.look), selected = st.sel === it.key, sig = `${style.cls}|${selected}`;
    const ends = [spot(it.from), spot(it.to)];
    let rec = m.lines.get(it.key);
    if (!rec) {
      const line = L.polyline(ends, { className: `gm-line ${style.cls}`, weight: 3, dashArray: style.dash, bubblingMouseEvents: false });
      line.on('click', () => select(ctx, it.key, 'map'));
      rec = { line };
      m.lines.set(it.key, rec);
    } else rec.line.setLatLngs(ends);
    if (rec.sig !== sig) {
      rec.line.setStyle({ weight: selected ? 6 : 3, dashArray: style.dash });
      rec.line.getElement()?.setAttribute('class', `gm-line ${style.cls}${selected ? ' gm-line-sel' : ''} leaflet-interactive`);
      rec.sig = sig;
    }
    if (selected) {
      // Centre of the line, nudged sideways (up when it can) so the label sits clear of both ends.
      const a = map.latLngToContainerPoint(ends[0]), b = map.latLngToContainerPoint(ends[1]);
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      let nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len;
      if (ny > 0) { nx = -nx; ny = -ny; }
      const gap = Math.min(54, 26 + 40 / Math.max(1, len / 40));
      const tipSig = `${map.getZoom()}|${ends.map(e => e.lat + ',' + e.lng)}`;
      if (rec.tipSig !== tipSig || !rec.line.getTooltip()) {
        const text = [it.o.product ? productLine(it.o) : it.name, orderSentence(it.o, d.stages)].join(' — ');
        rec.line.unbindTooltip();
        rec.line.bindTooltip(text, { permanent: true, direction: 'center', offset: [nx * gap, ny * gap], className: 'gm-tip' }).openTooltip();
        rec.tipSig = tipSig;
      }
    } else if (rec.line.getTooltip()) { rec.line.unbindTooltip(); rec.tipSig = null; }
    if (st.on.orders) m.groups.orders.addLayer(rec.line); else m.groups.orders.removeLayer(rec.line);
  }
  for (const [key, rec] of m.lines) if (!drawn.has(key)) { m.groups.orders.removeLayer(rec.line); m.lines.delete(key); }

  if (!m.fitted) {
    m.fitted = true;
    const pts = d.points.map(spot);
    const wide = innerWidth > 768;
    const panelW = 30;
    map.fitBounds(L.latLngBounds(pts.length ? pts : OUTLINE), pts.length ? { paddingTopLeft: [panelW, 40], paddingBottomRight: [wide && st.sel ? 376 : 30, 40], maxZoom: 9 } : {});
  }
}

async function syncMap(ctx) {
  const st = ctx.state;
  if (st.gone) return;
  if (!st.host.isConnected) {
    if ((st.waits = (st.waits || 0) + 1) < 40) setTimeout(() => syncMap(ctx), 50);
    return;
  }
  try {
    st.m ??= await (st.creating ??= createMap(ctx));
  } catch (e) {
    st.creating = null;
    st.mapError = e.message;
    ctx.refresh();
    return;
  }
  if (st.gone) st.m?.stop();
  else if (st.m) arrange(ctx);
}

/* Page side: panel and drawer are ordinary nodes, rebuilt from state on every refresh */

const find = (d, key) => Object.values(d.items).flat().find(i => i.key === key);

async function select(ctx, key, from) {
  const st = ctx.state;
  st.sel = key;
  st.opener = { key, from };
  await ctx.refresh();
  const pin = st.m?.markers.get(key)?.marker;
  if (from === 'list' && st.m?.lines.has(key)) st.m.map.fitBounds(st.m.lines.get(key).line.getBounds(), { padding: [40, 40], maxZoom: 11 });
  if (pin && (from === 'list' || !st.m.map.getBounds().contains(pin.getLatLng()))) st.m.map.panTo(pin.getLatLng());
  document.querySelector('.gm-drawer h2')?.focus();
}

async function close(ctx) {
  const st = ctx.state, op = st.opener;
  st.sel = null;
  await ctx.refresh();
  if (!op) return;
  const pin = op.from === 'map' && st.m?.markers.get(op.key)?.marker.getElement?.();
  (pin || document.querySelector(`[data-key="gm-pick-${op.key}"]`))?.focus();
}

function makeHost() {
  const host = h('div', { class: 'gm-stage', 'data-key': 'gm-stage' });
  host.attachShadow({ mode: 'open' }).append(h('link', { rel: 'stylesheet', href: '/vendor/leaflet/leaflet.css' }), h('link', { rel: 'stylesheet', href: '/css/geo.css' }), h('div', { class: 'gm-canvas' }));
  return host;
}

function panel(ctx, d) {
  const st = ctx.state;
  return h('div', { class: 'gm-chips' }, KINDS.map(([kind, label]) => {
    const items = d.items[kind];
    const pick = pickBox({ label: 'Search ' + label, options: items.map(it => ({ id: it.key, label: it.label, sub: it.kind === 'orders' ? it.o.customer : where(it) })),
      onPick: choice => { st.on[kind] = true; select(ctx, choice.id, 'list'); } });
    const pop = h('div', { class: 'gm-chip-panel', hidden: true }, pick.node);
    const button = h('button', { type: 'button', class: 'btn sm', disabled: d.na[kind], 'aria-expanded': 'false', onclick: () => {
      pop.hidden = !pop.hidden;
      button.setAttribute('aria-expanded', String(!pop.hidden));
      if (!pop.hidden) pick.input.focus();
    } }, label + ' ' + (d.na[kind] ? 'unavailable' : items.length));
    return h('div', { class: 'gm-chip', 'data-key': pick.node.getAttribute('data-key') + '-chip' }, button,
      h('input', { type: 'checkbox', checked: st.on[kind], disabled: d.na[kind], 'aria-label': 'Show ' + label, onchange: e => { st.on[kind] = e.target.checked; arrange(ctx); } }), pop);
  }));
}

function drawer(ctx, d) {
  const it = ctx.state.sel && find(d, ctx.state.sel);
  if (!it) return null;
  const [href, text] = linkOf(it);
  const kind = KINDS.find(([k]) => k === it.kind)[2];
  return h('aside', { class: 'gm-drawer', 'data-key': 'gm-drawer', 'aria-label': `${kind} details` },
    h('div', { class: 'gm-drawer-head' }, h('div', {}, h('small', { class: 'mute' }, kind[0].toUpperCase() + kind.slice(1)), h('h2', { tabindex: -1 }, it.name)),
      h('button', { type: 'button', class: 'btn', onclick: () => close(ctx) }, 'Close')),
    it.kind === 'orders' ? h('p', { class: 'gm-sentence' }, orderSentence(it.o, d.stages)) : null,
    h('dl', { class: 'gm-facts' }, facts(it, d).filter(Boolean).map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
    it.kind !== 'orders' && !it.at ? h('p', { class: 'mute' }, 'This place has no known city in the DRC, so it is not pinned.') : null,
    it.kind === 'orders' && !it.line ? h('p', { class: 'mute' }, 'No line: the plant or the customer has no mapped city.') : null,
    h('a', { class: 'btn pri', href }, text));
}

export async function geo(ctx) {
  const st = ctx.state;
  if (!st.started) {
    st.started = true;
    st.on = { plants: true, customers: true, suppliers: true, orders: true };
    st.open = { orders: true };
    const keys = e => { if (e.key === 'Escape' && st.sel && !document.querySelector('dialog[open]')) { e.preventDefault(); close(ctx); } };
    const leave = () => {
      st.gone = true;
      removeEventListener('erp:route', leave);
      document.removeEventListener('keydown', keys);
      st.m?.stop();
      st.m = null;
    };
    addEventListener('erp:route', leave);
    document.addEventListener('keydown', keys);
    st.host = makeHost();
  }
  const [sites, customers, suppliers, invoices, pos, net] = await Promise.all([
    rowsOf('sites'), rowsOf('customers'), rowsOf('suppliers'), rowsOf('invoices'), rowsOf('purchase_orders'),
    api('/orders/network').then(n => n || null, () => null)]);
  const d = st.data = model({ sites, customers, suppliers, invoices, pos, net });
  if (st.sel && !find(d, st.sel)) st.sel = null;

  if (!Object.values(d.items).some(l => l.length)) {
    return Object.values(d.na).every(Boolean)
      ? notice('Network map', 'You cannot see any plants, customers, suppliers or orders. Ask an administrator if you need them.')
      : [head('Network map', 'Plants, customers, suppliers and open orders'), empty('Nothing to show yet. Add a plant, customer or supplier with a city and it appears here.')];
  }
  setTimeout(() => syncMap(ctx), 0);
  // The map is handed over once; after that an empty twin keeps its place so the live patch leaves the map alone.
  const stage = st.host.isConnected ? h('div', { class: 'gm-stage', 'data-key': 'gm-stage' }) : st.host;
  return [head('Network map', null, panel(ctx, d)),
    st.mapError || st.fallback ? h('p', { role: 'status' }, st.mapError || 'Street tiles unavailable. Showing the country outline.') : null,
    h('div', { class: 'gm-wrap', 'data-key': 'gm-wrap' }, stage, drawer(ctx, d))];
}
