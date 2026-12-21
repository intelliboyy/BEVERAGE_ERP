'use strict';
// Pure rules of the recipe screens: quantity conversion, status in words, cost shares, problems.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let r;
test.before(async () => {
  globalThis.sessionStorage = { getItem: () => 'x', setItem() {} };
  r = await import(pathToFileURL(path.join(__dirname, '..', 'web', 'js', 'recipes.js')).href);
});

const me = { id: 7, roles: [{ key: 'plant_manager' }] };
const qm = { id: 8, roles: [{ key: 'quality_manager' }] };
const items = [
  { id: 1, kind: 'finished', name: 'Cola', uom: 'case', price: 20 },
  { id: 2, kind: 'finished', name: 'Lemon', uom: 'case', price: 20 },
  { id: 3, kind: 'raw', name: 'Sugar', uom: 'kg', std_cost: 2 },
  { id: 4, kind: 'pack', name: 'Bottle', uom: 'pcs', std_cost: 1 },
  { id: 5, kind: 'utility', name: 'Power', uom: 'kWh', std_cost: 1 },
  { id: 6, kind: 'raw', name: 'Pulp', uom: 'kg', std_cost: null }
];

test('quantities switch between one unit and a batch without drifting', () => {
  const unit = 0.5 / 3000;
  assert.equal(r.showQty(unit, 'batch', 3000), '0.5');
  assert.equal(r.showQty(unit, 'unit', 3000), '0.000167');
  const stored = r.readQty('0.5', 'batch', 3000);
  assert.equal(r.showQty(stored, 'batch', 3000), '0.5');
  assert.equal(r.showQty(r.readQty('1.25', 'unit', 3000), 'batch', 1000), '1250');
  assert.equal(r.showQty(null, 'batch', 10), '');
  assert.equal(r.readQty('', 'batch', 10), null);
  assert.equal(r.readQty('5', 'batch', 0), 5, 'a missing batch size counts as one');
});

test('product status says where the recipe stands and who must act', () => {
  const d = { canEdit: true, items, recipes: { 1: [{}, {}] }, versions: { 1: [
    { id: 3, version_no: 3, status: 'pending', created_by: 7, created_at: '2026-12-03T10:00:00Z', submitted_at: '2026-12-04T10:00:00Z' },
    { id: 2, version_no: 2, status: 'approved', created_by: 7, created_at: '2026-11-01T10:00:00Z', decided_at: '2026-11-02T10:00:00Z' }
  ] } };
  const own = r.standing(d, items[0], me);
  assert.deepEqual([own.status, own.version, own.components, own.last], ['Waiting for approval', 2, 2, '2026-12-04T10:00:00Z']);
  assert.equal(own.action, 'Quality Manager');
  assert.equal(r.standing(d, items[0], qm).action, 'You: approve or reject');
  const none = r.standing(d, items[1], me);
  assert.deepEqual([none.status, none.version, none.action], ['No recipe yet', null, 'You: add a recipe']);
  assert.equal(r.standing({ ...d, canEdit: false }, items[1], me).action, '—');
  const draft = r.standing({ ...d, versions: { 1: [{ id: 9, version_no: 1, status: 'draft', created_by: 7, created_at: 'x' }] }, recipes: {} }, items[0], me);
  assert.deepEqual([draft.status, draft.action], ['Draft', 'You: submit it']);
  const rejected = r.standing({ ...d, versions: { 1: [{ id: 5, version_no: 2, status: 'rejected', created_by: 7 }, { id: 4, version_no: 1, status: 'approved', created_by: 7 }] } }, items[0], qm);
  assert.deepEqual([rejected.status, rejected.version, rejected.action], ['Rejected', 1, 'Its author']);
  const old = r.standing({ ...d, versions: {} }, items[0], me);
  assert.deepEqual([old.status, old.version], ['Approved', null], 'a recipe with no versions yet still counts as approved');
});

test('list rows cover only finished products', () => {
  assert.deepEqual(r.listRows({ canEdit: false, items, recipes: {}, versions: {} }, me).map(x => x.product.name), ['Cola', 'Lemon']);
});

const wiz = (rows, extra = {}) => ({ mode: 'existing', productId: '1', product: { name: '' }, yield_pct: '100', rows, ...extra });
const line = (component_id, unit, extra = {}) => ({ group: 'ingredient', component_id: String(component_id), isNew: false, newItem: { name: '', kind: 'raw', uom: 'kg', std_cost: '' }, unit, waste_pct: '', ...extra });

test('cost per unit counts waste, skips unknown costs and shares add up', () => {
  const d = { items };
  const c = r.costOf(d, wiz([line(3, 0.2), line(4, 1, { group: 'packaging', waste_pct: '10' }), line(5, 0.5), line(6, 1)]));
  assert.equal(Math.round(c.total * 1e6) / 1e6, 0.4 + 1.1 + 0.5);
  assert.equal(c.missing, 1);
  assert.equal(c.shares.map(s => s.label).join(), 'Ingredients,Packaging,Utilities');
  assert.equal(c.shares.reduce((a, s) => a + s.pct, 0), 100);
  const added = r.costOf(d, wiz([line('', 2, { isNew: true, newItem: { name: 'Mango', kind: 'raw', uom: 'kg', std_cost: '3' } })]));
  assert.equal(added.total, 6);
});

test('problems are written in plain words and name the line', () => {
  const d = { items };
  assert.deepEqual(r.problemsOf(d, wiz([line(3, 1), line(4, 2)])), []);
  const many = r.problemsOf(d, wiz([line(3, 1), line(3, 1), line('', null), line(1, 1)], { productId: '1', yield_pct: '0' }));
  assert.ok(many.includes('Line 3 has no item. Pick one or remove the line.'));
  assert.ok(many.includes('Line 3 needs a quantity above zero.'));
  assert.ok(many.includes('An item appears twice. Combine its quantities into one line.'));
  assert.ok(many.includes('A product cannot be an ingredient of itself.'));
  assert.ok(many.includes('Yield must be between 1 and 100%.'));
  assert.ok(r.problemsOf(d, wiz([], { productId: '' })).includes('Choose the product this recipe is for.'));
  assert.ok(r.problemsOf(d, wiz([line(3, 1)], { mode: 'new', productId: '', product: { name: ' ' } })).includes('Write a name for the new product.'));
  assert.ok(r.problemsOf(d, wiz([line(3, 1, { waste_pct: '60' })])).includes('Line 1: waste must be between 0 and 50%.'));
});

test('advice does not block and reports missing costs only when costs are visible', () => {
  const d = { items, showCost: true };
  const w = wiz([line(6, 1)]);
  const advice = r.adviceOf(d, w, r.costOf(d, w));
  assert.equal(advice.length, 2);
  assert.ok(advice.some(t => t.includes('no packaging')));
  assert.ok(advice.some(t => t.includes('1 line has no cost')));
  assert.ok(!r.adviceOf({ ...d, showCost: false }, w, r.costOf(d, w)).some(t => t.includes('no cost')));
});

test('an approved custom recipe stands beside the standard one, which stays the current version', () => {
  const d = { canEdit: true, items, recipes: { 1: [{}] }, versions: { 1: [
    { id: 5, version_no: 3, kind: 'custom', status: 'approved', created_by: 7 }, { id: 4, version_no: 2, kind: 'standard', status: 'rejected', created_by: 7 },
    { id: 3, version_no: 1, kind: 'standard', status: 'approved', created_by: 7 }
  ] } };
  const s = r.standing(d, items[0], me);
  assert.deepEqual([s.version, s.status], [1, 'Approved']);
});
