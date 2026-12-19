// Child process for tests/forms.test.js: loads every browser module with a minimal DOM stand-in and builds each role's menu.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

class Node_ {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.style = {}; this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false }; this.attrs = {}; }
  append(...c) { this.children.push(...c); }
  replaceChildren(...c) { this.children = c; }
  setAttribute(k, v) { this.attrs[k] = v; }
  removeAttribute() {}
  addEventListener() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }
  remove() {}
  get childNodes() { return this.children; }
}
Node_.prototype.constructor.Node = Node_;
globalThis.Node = Node_;
globalThis.document = {
  createElement: t => new Node_(t), createElementNS: (n, t) => new Node_(t), createTextNode: t => t,
  getElementById: () => new Node_('div'), querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: new Node_('body'), documentElement: new Node_('html'), activeElement: null
};
const store = () => ({ getItem: () => null, setItem() {}, removeItem() {} });
globalThis.sessionStorage = store();
globalThis.localStorage = store();
globalThis.location = { hash: '', assign() {}, replace() {}, reload() {} };
globalThis.history = { replaceState() {} };
globalThis.addEventListener = () => {};
globalThis.dispatchEvent = () => {};
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'Please sign in' } }) });

const dir = path.resolve('web/js');
const load = f => import(pathToFileURL(path.join(dir, f)).href);
await load('app.js');
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.js'))) await load(f);

const { state } = await load('ui.js');
const { menu, dock, tabBar } = await load('nav.js');
const keys = ['sales_orders', 'purchase_orders', 'work_orders', 'invoices', 'accounts', 'payroll_runs', 'expenses', 'customers', 'suppliers', 'bom_lines', 'inspections', 'lots', 'items', 'requests', 'supplier_bills', 'employees'];
const resources = keys.map(key => ({ key, can: { view: true, create: true, edit: true } }));
const people = { md: { level: 1 }, finance: { level: 3 }, plant: { level: 3 }, quality: { level: 3 }, sales: { level: 3 } };
const abilities = { md: { plant: true }, finance: {}, plant: { plant: true, shift: false }, quality: { qualityWrite: true, quality: true }, sales: {} };
for (const [role, user] of Object.entries(people)) {
  const own = role === 'quality' ? resources.filter(r => !['sales_orders', 'accounts', 'payroll_runs'].includes(r.key)) : role === 'sales' ? resources.filter(r => !['purchase_orders', 'payroll_runs'].includes(r.key)) : role === 'finance' ? resources : resources.filter(r => r.key !== 'payroll_runs');
  state.me = { user: { ...user, name: role, roles: [{ key: role, name: role }] }, resources: own, can: abilities[role], reports: [], base_currency: 'CDF' };
  const nav = menu();
  dock(() => {});
  tabBar('/network');
  if (!nav.children.length) throw new Error(`${role}: empty menu`);
  console.log(`${role}: ${nav.children.length} areas`);
}
