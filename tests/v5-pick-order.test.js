'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('picker resolves typed names and distinguishes free text from an existing id', async () => {
  global.sessionStorage = { getItem: () => 'x' };
  const { pickValue } = await import('../web/js/pick.js');
  const row = { id: 8, label: 'PET preform' };
  assert.equal(pickValue(' pet PREform ', [row], false).row, row);
  assert.deepEqual(pickValue('new name', [], true), { id: null, name: 'new name', isNew: true, row: null });
  assert.equal(pickValue('', [], true).isNew, false);
});

test('order payload keeps each line, optional recipe and optional quantities per stop', async () => {
  const { orderPayload } = await import('../web/js/order-logic.js');
  const data = { customer: 2, site: 3, due: '2027-01-05', request: 'Less sucrose', lines: [
    { item: 4, qty: '3', price: '4.25', recipe: 8 }, { item: 6, qty: '2', price: 0 }
  ], locations: [{ id: 11, qty: '' }, { id: 12, qty: 2 }] };
  const order = orderPayload(data);
  assert.deepEqual(order.lines, [{ item_id: 4, qty: 3, unit_price: 4.25, recipe_version_id: 8 }, { item_id: 6, qty: 2, unit_price: 0 }]);
  assert.deepEqual(order.locations, [{ location_id: 11 }, { location_id: 12, qty: 2 }]);
  assert.deepEqual(order.recipe_request, { note: data.request });
  assert.deepEqual(orderPayload({ ...data, locations: [] }).locations, []);
  assert.throws(() => orderPayload({ ...data, locations: [{ id: 12, qty: -1 }] }));
});

test('an approved load is shared over the reserved batches in order', async () => {
  const { spread } = await import('../web/js/order-logic.js');
  assert.deepEqual(spread(7000, [5000, 3000, 2000]), [5000, 2000, 0]);
  assert.deepEqual(spread(0.3, [0.1, 0.1, 0.1]), [0.1, 0.1, 0.1]);
});
