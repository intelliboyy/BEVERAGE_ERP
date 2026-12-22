'use strict';
// Order data in the contract v2 shape (sections 8 and 9), used by tests/metro.test.js, tests/md-home.test.js and the browser check.
const STAGES = [
  ['order', 'Order placed', 'MD'], ['recommendation', 'Plant advice', 'System'], ['assignment', 'Plant assigned', 'MD'],
  ['materials', 'Materials checked', 'Plant Manager'], ['budget', 'Budget approved', 'Finance Head'], ['purchasing', 'Purchasing', 'Plant Manager'],
  ['incoming', 'Materials inspected', 'Quality Manager'], ['production', 'Production', 'Plant Manager'], ['laboratory', 'Lab test', 'Quality Manager'],
  ['dispatch', 'Dispatch', 'Plant Manager'], ['billing', 'Billing and payment', 'Finance Head'], ['review', 'Final review', 'Finance Head']
];
const KEYS = STAGES.map(([key]) => key);
const day = 864e5;
const iso = ms => new Date(Date.now() - ms).toISOString();

/** Twelve stations with the order at `at`; earlier ones done (or not needed), later ones locked behind `at`. */
function stations(at, look = 'now', { notNeeded = [], sentences = {}, since = 2 * day } = {}) {
  const index = KEYS.indexOf(at);
  return STAGES.map(([key, label, role], i) => {
    const base = { key, label, visible: true, state: 'not_started', owner: { department: role, person: null }, records: [], next: [], cost: null, sentence: '', holder: null, since: null, locked_by: null };
    if (notNeeded.includes(key)) return { ...base, look: 'not_needed', state: 'not_required', sentence: `${label} is not needed for this order.` };
    if (index >= 0 && i < index) return { ...base, look: 'done', state: 'done', sentence: sentences[key] || `${label} is done.` };
    if (i === index) return { ...base, look, state: look === 'problem' ? 'blocked' : look === 'waiting' ? 'awaiting_approval' : 'in_progress', sentence: sentences[key] || `${label} is ${look === 'now' ? 'under way' : look === 'waiting' ? 'waiting for a decision' : 'stuck'}.`, holder: { role: role.toLowerCase().replaceAll(' ', '_'), name: null }, since: iso(since) };
    if (index < 0) return { ...base, look: 'done', state: 'done', sentence: `${label} is done.` };
    return { ...base, look: 'locked', locked_by: { key: at, label: STAGES[index][1], reason: `${STAGES[index][1]} must be finished first.` }, sentence: `${label} has not started.` };
  });
}

function order(over = {}) {
  const at = over.at || 'budget';
  const look = over.look || 'waiting';
  const row = {
    id: 12, number: 'SO-0012', reference: 'KD-2214', customer: 'Kivu Distribution', site: { id: 1, name: 'Kinshasa' }, date: '2026-12-10', due_date: '2026-12-22', days_left: 3,
    status: 'confirmed', total: 8400000, value: 8400000, currency: 'CDF', product: 'Orange Juice 1 L', qty: 5000, uom: 'bottles', cost_so_far: 2150000, expected_profit: 3100000,
    at, state: 'awaiting_approval', percent: 40, blocker: null, needs_me: look === 'waiting',
    budget: { approved: 0, committed: 0, billed: 0, actual: 0 },
    stations: stations(at, look, over.stationOptions),
    headline: { sentence: 'The budget for the orange concentrate is waiting for the Finance Head.', next: 'After approval the plant manager orders the concentrate.', holder: { role: 'finance_head', name: 'Marie Kabila' }, since: iso(2 * day), tone: 'warn', action: { label: 'Review the budget', kind: 'link', href: '#/order/12?at=budget' } },
    ...over
  };
  row.stations = over.stations || row.stations;
  return row;
}

const network = () => ({
  stations: STAGES.map(([key, label]) => ({ key, label })), counts: {}, filters: { sites: [], customers: [] },
  summary: { open: 3, on_track: 1, needs_me: 1, late: 1 },
  orders: [
    order(),
    order({ id: 13, number: 'SO-0013', reference: 'LB-0457', customer: 'Lubumbashi Retail', site: { id: 2, name: 'Lubumbashi' }, product: 'Cola 500 ml', qty: 12000, due_date: '2026-12-18', days_left: -1, at: 'laboratory', look: 'problem', needs_me: false,
      headline: { sentence: 'Batch B-0231 failed the taste test.', next: 'A new batch is needed before dispatch.', holder: { role: 'quality_manager', name: 'Jean Mukendi' }, since: iso(5 * 36e5), tone: 'bad', action: { label: 'Open the batch', kind: 'link', href: '#/r/lots/231' } } }),
    order({ id: 14, number: 'SO-0014', reference: 'KD-2219', product: 'Sparkling Water 1.5 L', qty: 3000, due_date: '2026-12-28', days_left: 9, at: 'dispatch', look: 'now', needs_me: false, stationOptions: { notNeeded: ['purchasing', 'incoming'] },
      headline: { sentence: 'The first truck is loading at the Kinshasa plant.', next: 'The final invoice follows the last delivery.', holder: { role: 'plant_manager', name: 'Patrick Ilunga' }, since: iso(3 * 36e5), tone: 'info', action: null } })
  ]
});

const lifecycle = (row = order()) => ({
  order: { ...row, lines: [{ item: row.product, uom: row.uom, qty: row.qty, reserved: 0, shipped: 0, delivered: 0 }] },
  visible: {}, stations: row.stations.map(st => st.key === row.at ? { ...st, records: [
    { entity: 'requests', id: 41, label: 'Request MR-0041', status: 'pending', date: '2026-12-17', qty: 1800, uom: 'kg', amount: 1260000, href: '#/r/requests/41', actions: [] },
    { entity: 'requests', id: 42, label: 'Request MR-0042', status: 'pending', date: '2026-12-17', qty: 600, uom: 'kg', amount: 420000, href: '#/r/requests/42', actions: [] }], cost: 1680000 } : st),
  branches: [], costs: { currency: 'CDF' }, documents: [{ id: 9, name: 'Quote concentrate.pdf', entity: 'requests', entity_id: 41, record: 'Request MR-0041', at: iso(day), uploaded_by: 'Patrick Ilunga', preview: true }], history: [], as_of: iso(0)
});

const dashboard = () => ({ home: { kind: 'decision', title: 'Decision desk', subtitle: '', inbox: [
  { id: 71, entity: 'requests', entity_id: 41, title: 'Concentrate for SO-0012', requester: 'Patrick Ilunga', amount: 1680000, sales_order_id: 12 },
  { id: 72, entity: 'purchase_orders', entity_id: 8, title: 'Packaging order PO-0008', requester: 'Marie Kabila', amount: 920000 }],
plants: [{ id: 1, name: 'Bottling line 1', site: 'Kinshasa', status: 'running' }, { id: 2, name: 'Bottling line 2', site: 'Kinshasa', status: 'idle' },
  { id: 3, name: 'Line A', site: 'Lubumbashi', status: 'running' }, { id: 4, name: 'Line B', site: 'Lubumbashi', status: 'down', issue: 'Capper motor fault' }] } });

/** A small DOM stand-in: enough for the browser modules to build trees that tests can read. No library needed. */
function installDom() {
  class El {
    constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this.handlers = {}; this.dataset = {}; }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(.)/g, (_, c) => c.toUpperCase())] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    removeAttribute(k) { delete this.attrs[k]; }
    hasAttribute(k) { return k in this.attrs; }
    append(...c) { this.children.push(...c); }
    replaceChildren(...c) { this.children = c; }
    addEventListener(type, fn) { (this.listeners ||= {})[type] = fn; }
    closest() { return null; }
    set value(v) { this.attrs.value = v; }
    get textContent() { return this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
    set textContent(v) { this.children = [String(v)]; }
    get classes() { return (this.attrs.class || '').split(/\s+/).filter(Boolean); }
    get nodeType() { return 1; }
  }
  const store = () => ({ getItem: () => null, setItem() {}, removeItem() {} });
  Object.assign(globalThis, {
    Node: El, document: { createElement: tag => new El(tag), createElementNS: (ns, tag) => new El(tag), createTextNode: value => Object.assign(new El('#text'), { textContent: value }), getElementById: () => new El('div'), querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: new El('body') },
    location: { hash: '', reload() {} }, history: { replaceState() {} }, addEventListener() {}, dispatchEvent() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }), CustomEvent: class {}
  });
  try { globalThis.sessionStorage = store(); } catch { Object.defineProperty(globalThis, 'sessionStorage', { value: store(), configurable: true }); }
  try { globalThis.localStorage = store(); } catch { Object.defineProperty(globalThis, 'localStorage', { value: store(), configurable: true }); }
}

/** Every element under a node (including itself) that passes the test. */
const find = (node, test, out = []) => {
  if (!node || typeof node === 'string') return out;
  if (test(node)) out.push(node);
  for (const child of node.children || []) find(child, test, out);
  return out;
};
const text = node => (typeof node === 'string' ? node : node.textContent);

module.exports = { STAGES, KEYS, stations, order, network, lifecycle, dashboard, installDom, find, text };
