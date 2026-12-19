'use strict';
// Order screens: the finished card's figures, plural units, plant names, and the typed new-customer flow.
const test = require('node:test');
const assert = require('node:assert/strict');

test('estimated profit is the net order value less the estimated total, not the profit made', async () => {
  const { estimatedProfit } = await import('../web/js/order-logic.js');
  const costs = { revenue: { net: 82250000 }, estimated: { total: 28907500 }, contribution: 53756500 };
  assert.equal(estimatedProfit(costs), 53342500);
  assert.notEqual(estimatedProfit(costs), costs.contribution);
  assert.equal(estimatedProfit({ revenue: {}, estimated: { total: 1 } }), null);
  assert.equal(estimatedProfit(null), null);
});

test('units are plural except for one, and short units stay as they are', async () => {
  const { unitWord, withUnit, plantName } = await import('../web/js/units.js');
  assert.equal(withUnit(10000, 'bottle', '10,000'), '10,000 bottles');
  assert.equal(withUnit(1, 'bottle', '1'), '1 bottle');
  assert.equal(unitWord('box', 2), 'boxes');
  assert.equal(unitWord('pallet', 0), 'pallets');
  assert.equal(unitWord('kg', 25), 'kg');
  assert.equal(withUnit(5, null, '5'), '5');
  assert.equal(plantName('Brimworks Beverages SARL - Kinshasa'), 'Kinshasa plant');
  assert.equal(plantName('Lubumbashi plant'), 'Lubumbashi plant');
  assert.equal(plantName(null), 'Plant');
});

test('a failed first lab test and its pass read as one batch story; each bill sits under its purchase order', async () => {
  const { labStories, billsByOrder } = await import('../web/js/order-logic.js');
  const records = [{ entity: 'lots', id: 7, label: 'FNR-0007', status: 'released' }, { entity: 'inspections', id: 1, label: 'Inspection', date: '2026-03-12' }, { entity: 'inspections', id: 2, label: 'Inspection', date: '2026-03-14' }];
  const found = new Map([[1, { lot_id: 7, date: '2026-03-12', result: 'fail' }], [2, { lot_id: 7, date: '2026-03-14', result: 'pass' }]]);
  const stories = labStories(records, found, d => d.slice(5));
  assert.equal(stories.length, 1);
  assert.equal(stories[0].label, 'FNR-0007');
  assert.equal(stories[0].story, 'Failed 03-12, then passed 03-14');
  const rows = billsByOrder([{ entity: 'purchase_orders', id: 3, label: 'PO-3' }, { entity: 'purchase_orders', id: 4, label: 'PO-4' }, { entity: 'supplier_bills', id: 9, label: 'SB-9' }], new Map([[9, { purchase_order_id: 4 }]]));
  assert.deepEqual(rows.map(r => [r.label, r.bills.map(b => b.label)]), [['PO-3', []], ['PO-4', ['SB-9']]]);
});

test('sameName ignores case and spacing; a typed new customer is added once, a picked one is not', async () => {
  globalThis.sessionStorage ??= { getItem: () => 'test-tab', setItem() {} };
  globalThis.localStorage ??= { getItem: () => null, setItem() {} };
  const { sameName } = await import('../web/js/fields.js');
  const { customerIdFor } = await import('../web/js/order-logic.js');
  assert.ok(sameName('  Fresh   Drop ', 'fresh drop'));
  assert.ok(!sameName('Fresh Drop', 'Fresh Drops'));
  const calls = [];
  const post = async (path, body) => { calls.push([path, body]); return { id: 88 }; };
  assert.equal(await customerIdFor({ id: 12, name: 'Existing Ltd', isNew: false }, post), 12);
  assert.equal(calls.length, 0);
  assert.equal(await customerIdFor({ id: null, name: 'Brand New Foods', isNew: true }, post), 88);
  assert.deepEqual(calls, [['/find-or-create/customer', { name: 'Brand New Foods' }]]);
  assert.equal(await customerIdFor({ name: '' }, post), null);
});

test('every "New order" button opens the order screen where a customer can be typed, not a plain list of customers', async () => {
  globalThis.sessionStorage ??= { getItem: () => 'test-tab', setItem() {} };
  globalThis.localStorage ??= { getItem: () => null, setItem() {} };
  globalThis.location = { hash: '' };
  const { openForm } = await import('../web/js/fields.js');
  await openForm({ key: 'sales_orders', fields: [] }, null, () => assert.fail('no form should open'));
  assert.equal(globalThis.location.hash, '#/order/new');
});
