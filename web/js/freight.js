import { h, api, head, card, notice, empty, chip, format, photoFallback, reducedMotion } from './ui.js';
import { t } from './i18n.js';
import geo from './geo-data.js';

const amount = value => format(value, 'money', 'CDF');
const distance = value => format(value, 'number') + ' km';
const points = trip => (Array.isArray(trip.route) && trip.route.length > 1 ? trip.route : [trip.from, trip.to].map(p => [p?.lat, p?.lon]))
  .filter(p => Array.isArray(p) && p.length >= 2 && p.every(n => n != null && Number.isFinite(Number(n)))).map(p => p.map(Number));

function chart(title, rows) {
  const maxKm = Math.max(1, ...rows.map(r => r.km));
  const maxCost = Math.max(1, ...rows.map(r => r.amount));
  return card(title, rows.length ? rows.map(r => h('section', { class: 'freight-row' },
    h('b', {}, document.createTextNode(r.label)), h('span', {}, 'Distance'), h('meter', { min: 0, max: maxKm, value: r.km }), distance(r.km),
    h('span', {}, 'Cost'), h('meter', { min: 0, max: maxCost, value: r.amount }), amount(r.amount))) : empty('No trips yet.'));
}

function tripDetails(trip) {
  const report = typeof trip.report === 'string' ? trip.report : Object.entries(trip.report || {})
    .filter(([, v]) => v != null && typeof v !== 'object').map(([k,v]) => k.replaceAll('_', ' ') + ': ' + v).join(' · ');
  return h('section', {}, h('b', {}, 'Trip report'), h('p', {}, trip.order, ' · ', trip.plate, ' · ', trip.from?.name, ' → ', trip.to?.name),
    h('p', {}, distance(trip.distance_km), ' · ', amount(trip.amount)), report ? h('p', {}, report) : null);
}

// The shadow tree keeps Leaflet's DOM intact during live page updates.
function registerTracking() {
  if (customElements.get('freight-tracking')) return;
  class FreightTracking extends HTMLElement {
    static observedAttributes = ['trips'];
    connectedCallback() { this.render(); }
    disconnectedCallback() {
      clearTimeout(this.timer);
      this.map?.remove();
      this.map = null;
    }
    attributeChangedCallback() { if (this.isConnected) this.render(); }
    render() {
      this.disconnectedCallback();
      const trips = JSON.parse(this.getAttribute('trips') || '[]');
      const root = this.shadowRoot || this.attachShadow({ mode: 'open' });
      const canvas = h('div', { class: 'freight-map', 'aria-label': 'Live tracking' });
      const list = h('div', {});
      root.replaceChildren(h('link', { rel: 'stylesheet', href: '/vendor/leaflet/leaflet.css' }),
        h('link', { rel: 'stylesheet', href: '/css/freight.css' }), canvas, list);
      const L = window.L;
      if (!L) { root.replaceChildren(empty('The map library could not be loaded.')); return; }
      const map = this.map = L.map(canvas, { zoomControl: true, attributionControl: false }).setView([-4, 23], 5);
      L.polygon(geo.outline.map(([lon, lat]) => [lat, lon]), { color: '#708a91', weight: 1 }).addTo(map);
      const bounds = [];
      const start = Date.now();
      const vehicles = trips.map(trip => {
        const path = points(trip);
        const row = h('div', { class: 'trip-status' });
        list.append(row);
        if (path.length < 2) { row.append(tripDetails(trip)); return null; }
        bounds.push(...path);
        L.polyline(path, { color: '#3976bf', weight: 3 }).addTo(map);
        const marker = L.circleMarker(path[0], { radius: 6, fillOpacity: 1 }).addTo(map);
        marker.bindTooltip(document.createTextNode(trip.plate || trip.vehicle || ''));
        return { trip, row, marker, path, start: Date.parse(trip.started_at) || start, duration: Math.min(5, Math.max(2, Number(trip.duration_s) || 3)) * 1000 };
      }).filter(Boolean);
      if (bounds.length) map.fitBounds(bounds, { padding: [22, 22], maxZoom: 13 });
      if (!trips.length) list.append(empty('No trips yet.'));
      const tick = () => {
        let pending = false;
        for (const vehicle of vehicles) {
          if (vehicle.done) continue;
          const { trip, marker, row, path, duration } = vehicle;
          const progress = Math.max(0, Math.min(1, (Date.now() - vehicle.start) / duration));
          const index = progress * (path.length - 1);
          const i = Math.min(path.length - 2, Math.floor(index));
          const pos = path[i].map((n, j) => n + (path[i + 1][j] - n) * (index - i));
          if (!reducedMotion() || progress === 1) marker.setLatLng(pos);
          if (progress === 1) {
            row.replaceChildren(tripDetails(trip));
            vehicle.done = true;
          } else {
            pending = true;
            row.textContent = [trip.plate, pos.map(n => n.toFixed(3)).join(', '), t('Speed') + ' ' + Math.round(36 + 18 * Math.sin(progress * Math.PI)) + ' km/h',
              t('ETA') + ' ' + Math.ceil((1 - progress) * duration / 1000) + ' s'].join(' · ');
          }
        }
        if (pending) this.timer = setTimeout(tick, reducedMotion() ? 1000 : 100);
      };
      tick();
      requestAnimationFrame(() => { if (this.map === map) map.invalidateSize(); });
    }
  }
  customElements.define('freight-tracking', FreightTracking);

}

/** Live tracking of the trips given, for the freight page and for one order. */
export function tracking(trips) {
  registerTracking();
  return card(null, h('h2', {}, 'Live tracking', ' ', h('small', { class: 'chip' }, 'Preview')), h('freight-tracking', { trips: JSON.stringify(trips) }));
}

export async function freightPage() {
  let data;
  try { data = await api('/freight/overview'); }
  catch (e) { if (e.status !== 404 && e.status !== 501) throw e; return notice('Freight & Dispatch', 'Freight information is unavailable.'); }
  const { vehicles = [], trips = [], by_location = [] } = data || {};
  const orders = new Map();
  for (const trip of trips) {
    const key = trip.order_id ?? trip.order;
    const row = orders.get(key) || { label: trip.order, amount: 0, km: 0 };
    row.amount += Number(trip.amount) || 0;
    row.km += Number(trip.distance_km) || 0;
    orders.set(key, row);
  }
  return [head('Freight & Dispatch'), card('Vehicles', vehicles.length ? h('div', { class: 'freight-fleet' }, vehicles.map(v =>
    h('article', {}, h('img', { src: v.photo || '/img/vehicles/' + v.type + '.jpg', alt: '', onerror: photoFallback }), h('b', {}, v.name), h('span', {}, v.plate),
      h('small', {}, 'Condition', ' ', format(v.condition_pct, 'percent')), chip(v.status)))) : empty('No vehicles available.')),
    tracking(trips),
    h('div', { class: 'freight-charts' }, chart('By location', by_location), chart('By order', [...orders.values()]))];
}
