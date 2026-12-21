'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let g;
test('A delivery pin uses the nearest known city by Leaflet distance', async () => {
  const { nearestCity } = await import('../web/js/order-new.js');
  for (const city of ['Kinshasa', 'Goma', 'Uvira']) {
    const [lat, lon] = g.default.cities[city];
    const point = { distanceTo: ([y, x]) => Math.hypot(y - lat + .01, x - lon) };
    assert.equal(nearestCity(point), city);
  }
});

test.before(async () => { g = await import(pathToFileURL(path.join(__dirname, '../web/js/geo-data.js')).href); });

test('A city places a row, then its state, and a missing city is not placed', () => {
  assert.deepEqual(g.place({ city: 'Lubumbashi', state: 'Kinshasa' }), g.default.cities.Lubumbashi);
  assert.deepEqual(g.place({ city: '  Goma ' }), g.default.cities.Goma);
  assert.deepEqual(g.place({ city: 'Unknown', state: 'Lualaba' }), g.default.states.Lualaba);
  assert.equal(g.place({ city: '', state: '' }), null);
  assert.equal(g.place({ city: 'Atlantis' }), null);
  assert.equal(g.place(null), null);
});

test('A row outside the DRC is not placed even when the city name matches', () => {
  assert.equal(g.place({ city: 'Kinshasa', country: 'IN' }), null);
  assert.ok(g.place({ city: 'Kinshasa', country: 'CD' }));
});

test('Records on the same spot fan out so none shares a position', () => {
  const at = [-4.32, 15.31];
  const out = g.fan([{ key: 'c:2', at }, { key: 'p:1', at }, { key: 's:3', at }, { key: 'p:9', at: [0.5, 25.2] }]);
  const spots = ['c:2', 'p:1', 's:3'].map(k => `${out.get(k).dx},${out.get(k).dy}`);
  assert.equal(new Set(spots).size, 3);
  assert.deepEqual(out.get('p:9'), { dx: 0, dy: 0 });
  // Arrival order does not move anyone.
  const again = g.fan([{ key: 's:3', at }, { key: 'p:1', at }, { key: 'c:2', at }]);
  assert.deepEqual(again.get('p:1'), out.get('p:1'));
});

test('Fan offsets keep every record the same distance from the spot', () => {
  for (const n of [2, 3, 7]) {
    const offs = g.fanOffsets(n, 26);
    assert.equal(offs.length, n);
    for (const o of offs) assert.ok(Math.abs(Math.hypot(o.dx, o.dy) - 26) < 0.2);
  }
  assert.deepEqual(g.fanOffsets(1), [{ dx: 0, dy: 0 }]);
});

test('An order takes the look of its current station, or a plain reading of the old state', () => {
  assert.equal(g.lookOf({ at: 'dispatch', stations: [{ key: 'assignment', look: 'done' }, { key: 'dispatch', look: 'problem' }] }), 'problem');
  assert.equal(g.lookOf({ at: 'dispatch', state: 'blocked' }), 'problem');
  assert.equal(g.lookOf({ at: 'dispatch', state: 'awaiting_approval' }), 'waiting');
  assert.equal(g.lookOf({ at: 'dispatch', state: 'in_progress' }), 'now');
  assert.equal(g.lookOf({}), 'now');
});

test('Line style gives every look its own class and a dash for the ones that need attention', () => {
  const classes = Object.keys(g.LOOKS).map(l => g.lineStyle(l).cls);
  assert.equal(new Set(classes).size, classes.length);
  assert.ok(g.lineStyle('problem').dash);
  assert.equal(g.lineStyle('now').dash, null);
  assert.equal(g.lineStyle('nonsense').look, 'now');
});

test('The street map gives way only when no tile arrived', () => {
  assert.equal(g.tilesFailed({ errors: 3, loaded: 0 }), true);
  assert.equal(g.tilesFailed({ errors: 9, loaded: 1 }), false);
  assert.equal(g.tilesFailed({ errors: 0, loaded: 0, waitedMs: 10000 }), true);
  assert.equal(g.tilesFailed({ errors: 1, loaded: 0, waitedMs: 2000 }), false);
});

test('An order without a headline still gets one plain sentence', () => {
  assert.equal(g.orderSentence({ headline: { sentence: 'Waiting for Quality.' } }), 'Waiting for Quality.');
  assert.equal(g.orderSentence({ at: 'dispatch' }, [{ key: 'dispatch', label: 'Dispatch' }]), 'This order is at Dispatch.');
  assert.equal(g.orderSentence({}), 'This order is open.');
});

test('Outline pairs are longitude then latitude inside the DRC box', () => {
  for (const [lon, lat] of g.default.outline) assert.ok(lon > 11 && lon < 32 && lat > -14 && lat < 6);
  for (const [lat, lon] of Object.values(g.default.cities)) assert.ok(lat > -14 && lat < 6 && lon > 11 && lon < 32);
});
