'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');

const stations = ['order', 'procurement', 'production', 'dispatch'].map(key => ({ key }));
const branches = Array.from({ length: 12 }, (_, i) => ({
  key: `po-${i}`, from: 'procurement', to: 'production', stops: [{ key: 'ordered' }, { key: 'received' }]
}));

test('metro lays out a straight trunk with distinct tracks and 45 degree branch joins', async () => {
  const { layoutMetro } = await import('../web/js/metro.js');
  const layout = layoutMetro(stations, branches);
  assert.deepEqual(layout.trunk.map(p => p.key), stations.map(s => s.key));
  assert.equal(layout.branches.length, 4);
  assert.equal(layout.toggles[0].count, 8);
  assert.equal(new Set(layout.branches.map(b => b.points[1].y)).size, 4);
  for (const { points: [a, b, c, d], stops } of layout.branches.filter(b => !b.folded)) {
    assert.deepEqual(a, { x: layout.trunk[1].x, y: layout.trunk[1].y });
    assert.deepEqual(d, { x: layout.trunk[2].x, y: layout.trunk[2].y });
    assert.equal(b.x - a.x, b.y - a.y);
    assert.equal(d.x - c.x, c.y - d.y);
    assert.ok(stops.every(p => p.x > b.x && p.x < c.x && p.y === b.y));
    assert.notEqual(stops[0].x, stops[1].x);
  }
  const expanded = layoutMetro(stations, branches, { expanded: new Set([layout.toggles[0].key]) });
  assert.equal(expanded.branches.length, 12);
  assert.equal(new Set(expanded.branches.map(b => b.points[1].y)).size, 12);
  assert.ok(layout.branches.every(b => b.stops.length === 0 ? b.folded : true));
});

test('metro switches axes on phones and skips branches without visible endpoints', async () => {
  const { layoutMetro } = await import('../web/js/metro.js');
  const vertical = layoutMetro(stations, [branches[0], { key: 'orphan', from: 'hidden', to: 'order' }], { vertical: true });
  assert.equal(vertical.branches.length, 1);
  assert.ok(vertical.trunk.every(p => p.x === vertical.trunk[0].x));
  const [a, b] = vertical.branches[0].points;
  assert.equal(b.x - a.x, b.y - a.y);
  assert.ok(vertical.width > b.x);
  assert.deepEqual(layoutMetro([], []).trunk, []);
});

const twelve = ['order', 'validation', 'plant_recipe', 'materials', 'procurement', 'production', 'laboratory',
  'finished_goods', 'dispatch', 'billing', 'payment', 'closure'].map(key => ({ key, label: key }));
const work = (i, state) => ({ key: `production-${i}`, from: 'plant_recipe', to: 'finished_goods', state,
  stops: ['planned', 'released', 'running', 'lab', 'released_lot'].map(key => ({ key })) });
const buy = { key: 'purchase-1', from: 'materials', to: 'production', state: 'in_progress', stops: ['request', 'approval', 'ordered', 'received'].map(key => ({ key })) };
const ship = { key: 'shipment-1', from: 'dispatch', to: 'billing', state: 'in_progress', stops: ['dispatched', 'delivered', 'billed'].map(key => ({ key })) };
const cases = { 0: [], 1: [work(1, 'done')], 2: [work(1, 'done'), work(2, 'done')], 4: [work(1, 'done'), work(2, 'in_progress'), buy, ship] };

test('metro keeps all twelve stations within 1145px with 0 to 4 branches and no overlapping labels', async () => {
  const { layoutMetro } = await import('../web/js/metro.js');
  for (const [count, list] of Object.entries(cases)) {
    const layout = layoutMetro(twelve, list);
    assert.equal(layout.trunk.length, 12, count);
    assert.ok(layout.width <= 1145, `${count} branches: ${layout.width}px`);
    assert.equal(layout.branches.length, list.length, count);
    const byTrack = Object.groupBy(layout.boxes, box => box.track);
    for (const boxes of Object.values(byTrack)) {
      boxes.sort((a, b) => a.x0 - b.x0);
      boxes.slice(1).forEach((box, i) => assert.ok(box.x0 >= boxes[i].x1, `${count} branches: labels overlap`));
    }
    for (const { points: [a, b, c, d] } of layout.branches) {
      assert.equal(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      assert.equal(Math.abs(d.x - c.x), Math.abs(c.y - d.y));
    }
    layout.branches.forEach((x, i) => layout.branches.slice(i + 1).forEach(y => {
      const [x0, x1] = [x.points[0].x, x.points[3].x].sort((p, q) => p - q);
      const [y0, y1] = [y.points[0].x, y.points[3].x].sort((p, q) => p - q);
      if (x0 < y1 && y0 < x1) assert.notEqual(x.points[1].y, y.points[1].y, 'overlapping branches share a track');
    }));
  }
});

test('a finished branch is one folded stop that opens when asked and then widens the route', async () => {
  const { layoutMetro } = await import('../web/js/metro.js');
  const folded = layoutMetro(twelve, [work(1, 'done')]);
  assert.equal(folded.branches[0].folded, true);
  assert.equal(folded.branches[0].steps, 5);
  assert.equal(folded.branches[0].stops.length, 0);
  const open = layoutMetro(twelve, [work(1, 'done')], { expanded: new Set(['production-1']) });
  assert.equal(open.branches[0].folded, false);
  assert.equal(open.branches[0].stops.length, 5);
  const [, b, c] = open.branches[0].points;
  assert.ok(open.branches[0].stops.every(p => p.x > b.x && p.x < c.x));
  const closed = layoutMetro(twelve, [work(1, 'in_progress')], { expanded: new Set(['close:production-1']) });
  assert.equal(closed.branches[0].folded, true);
});

test('after creating a record the person lands on the new order or record', async () => {
  const { createDestination } = await import('../web/js/metro.js');
  assert.equal(createDestination('sales_orders', 7, false), '#/order/7');
  assert.equal(createDestination('sales_orders', 7, true), '#/order/7');
  assert.equal(createDestination('work_orders', 3, false), '#/r/work_orders/3');
  assert.equal(createDestination('work_orders', 3, true), null);
  assert.equal(createDestination('sales_orders', undefined, false), null);
});

/* ---------- the twelve-stop order line (contract v2 sections 8, 9, 11) ---------- */
const fs = require('node:fs');
const path = require('node:path');
const data = require('./metro-data.js');
const BANNED_TEXT = /undefined|NaN|\[object|\bnull\b|\b(?:not_started|in_progress|awaiting_approval|not_required|on_hold)\b/;
const classOf = (node, name) => node.classes.includes(name);

test('the line always has twelve stops in contract order, whatever the server returns', async () => {
  const { lineStops, STAGES } = await import('../web/js/metro.js');
  const keys = STAGES.map(([key]) => key);
  assert.deepEqual(keys, data.KEYS);
  for (const order of [undefined, {}, { stations: [] }, { stations: [{ key: 'budget', look: 'waiting' }] },
    { stations: data.stations('budget', 'waiting').reverse() }, { stations: [{ key: 'validation', look: 'done' }, { key: 'plant_recipe', look: 'now' }] }]) {
    const stops = lineStops(order);
    assert.deepEqual(stops.map(stop => stop.key), keys);
    assert.ok(stops.every(stop => typeof stop.label === 'string' && stop.label));
  }
  const missing = lineStops({ stations: [{ key: 'budget', look: 'waiting' }, { key: 'dispatch', look: 'sparkly' }] });
  assert.equal(missing.find(stop => stop.key === 'budget').look, 'waiting');
  assert.equal(missing.find(stop => stop.key === 'dispatch').look, null, 'an unknown look is "not available", never guessed');
  assert.equal(missing.find(stop => stop.key === 'order').look, null);
});

test('every look maps to its own word and spoken name', async () => {
  const { LOOKS, stopName, lineStops } = await import('../web/js/metro.js');
  assert.deepEqual(Object.keys(LOOKS), ['done', 'now', 'waiting', 'problem', 'locked', 'not_needed']);
  assert.deepEqual(Object.entries(LOOKS).filter(([, v]) => v.word).map(([k, v]) => [k, v.word]), [['now', 'Now'], ['waiting', 'Waiting'], ['problem', 'Problem']]);
  const stops = lineStops({ stations: data.stations('budget', 'waiting') });
  assert.equal(stopName(stops[4]), 'Budget approved, waiting for someone');
  assert.equal(stopName(stops[0]), 'Order placed, done');
  assert.equal(stopName(lineStops({})[0]), 'Order placed, not available');
});

test('the current stop is the first one needing attention; a finished order has none', async () => {
  const { atIndex, lineStops } = await import('../web/js/metro.js');
  const order = data.order({ at: 'production', look: 'now' });
  assert.equal(atIndex(order), 7);
  assert.equal(atIndex({ ...order, at: undefined }), 7);
  assert.equal(atIndex(data.order({ stations: data.stations('none') })), -1);
  assert.ok(lineStops(data.order({ stations: data.stations('none') })).every(stop => stop.look === 'done'));
});

test('each of the twelve stages renders as one line with exactly one current stop', async () => {
  data.installDom();
  const { metroLine } = await import('../web/js/metro.js');
  for (const look of ['now', 'waiting', 'problem']) {
    for (const [index, key] of data.KEYS.entries()) {
      const order = data.order({ at: key, look });
      const line = metroLine(order, { size: 'full', onSelect: () => {} });
      const stops = data.find(line, n => n.tag === 'li' && classOf(n, 'mline-stop'));
      assert.equal(stops.length, 12, `${key} ${look}`);
      const buttons = data.find(line, n => n.tag === 'button');
      assert.equal(buttons.length, 12);
      assert.deepEqual(stops.map(s => s.getAttribute('data-key')), data.KEYS);
      assert.equal(stops.filter(s => classOf(s, 'is-at')).length, 1);
      assert.ok(classOf(stops[index], 'is-at') && classOf(stops[index], `is-${look}`), `${key} is the current stop`);
      assert.equal(buttons.filter(b => b.getAttribute('aria-current') === 'step').length, 1);
      stops.forEach((s, i) => {
        assert.equal(classOf(s, 'is-done'), i < index, `${key}: stop ${i} done before the current one`);
        assert.equal(classOf(s, 'is-locked'), i > index, `${key}: stop ${i} locked after it`);
        assert.equal(classOf(s, 'in-done'), i <= index);
        assert.equal(classOf(s, 'out-done'), i < index);
      });
      const words = data.find(line, n => classOf(n, 'mline-word')).map(data.text);
      assert.deepEqual(words, [{ now: 'Now', waiting: 'Waiting', problem: 'Problem' }[look]], 'only the current stop carries a word');
      assert.doesNotMatch(data.text(line), BANNED_TEXT);
    }
  }
});

test('a stop the server did not return shows as not available and the line still has twelve stops', async () => {
  data.installDom();
  const { metroLine } = await import('../web/js/metro.js');
  const line = metroLine({ id: 1, stations: [{ key: 'order', look: 'done', label: 'Order placed' }] }, { onSelect: () => {} });
  const names = data.find(line, n => n.tag === 'button').map(b => b.getAttribute('aria-label'));
  assert.equal(names.length, 12);
  assert.equal(names[0], 'Order placed, done');
  assert.ok(names.slice(1).every(n => n.endsWith(', not available')), names.join('|'));
  assert.doesNotMatch(data.text(line), BANNED_TEXT);
  const empty = metroLine(undefined, { onSelect: () => {} });
  assert.equal(data.find(empty, n => n.tag === 'button').length, 12);
});

test('stops are real buttons in reading order, svg is hidden from assistive technology, and only given controls are linked', async () => {
  data.installDom();
  const { metroLine } = await import('../web/js/metro.js');
  let picked;
  const line = metroLine(data.order(), { selected: 'budget', onSelect: key => { picked = key; }, controls: 'md-panel' });
  const buttons = data.find(line, n => n.tag === 'button');
  assert.ok(buttons.every(b => b.getAttribute('type') === 'button' && b.getAttribute('aria-label')));
  assert.equal(buttons.find(b => b.getAttribute('data-key') === 'stop-budget').getAttribute('aria-expanded'), 'true');
  assert.equal(buttons.find(b => b.getAttribute('data-key') === 'stop-order').getAttribute('aria-expanded'), 'false');
  assert.ok(buttons.every(b => b.getAttribute('aria-controls') === 'md-panel'));
  buttons[3].handlers.click();
  assert.equal(picked, 'materials');
  const svgs = data.find(line, n => n.tag === 'svg');
  assert.ok(svgs.length >= 12 && svgs.every(v => v.getAttribute('aria-hidden') === 'true'));
  const plain = metroLine(data.order());
  assert.equal(data.find(plain, n => n.tag === 'button').length, 0, 'with no handler the stops are not offered as buttons');
  assert.equal(data.find(plain, n => n.attrs.role === 'img').length, 12);
});

test('the compact line is one row: product and quantity, twelve small stops, the stage in words, due text', async () => {
  data.installDom();
  const { metroLine } = await import('../web/js/metro.js');
  const [first, second, third] = data.network().orders;
  const row = metroLine(first, { size: 'compact', onSelect: () => {} });
  const text = data.text(row);
  assert.match(text, /Orange Juice 1 L/);
  assert.match(text, /5,000 bottles/);
  assert.match(text, /Budget approved · Waiting/);
  assert.match(text, /Due in 3 days/);
  assert.equal(data.find(row, n => n.tag === 'li').length, 12);
  assert.equal(data.find(row, n => n.tag === 'button' && n.getAttribute('data-name')).length, 12);
  assert.match(data.text(metroLine(second, { size: 'compact' })), /1 day late/);
  assert.match(data.text(metroLine(third, { size: 'compact' })), /Dispatch · Now/);
  const done = metroLine(data.order({ stations: data.stations('none') }), { size: 'compact' });
  assert.match(data.text(done), /All steps done/);
  assert.match(data.text(done), /Finished/);
  for (const order of [first, second, third, {}, undefined]) assert.doesNotMatch(data.text(metroLine(order, { size: 'compact' })), BANNED_TEXT);
});

test('due and elapsed text is plain', async () => {
  const { dueText, ago } = await import('../web/js/metro.js');
  assert.equal(dueText(-1), '1 day late');
  assert.equal(dueText(-3), '3 days late');
  assert.equal(dueText(0), 'Due today');
  assert.equal(dueText(1), 'Due in 1 day');
  assert.equal(dueText(null), 'Due date not available');
  const now = Date.parse('2026-12-19T12:00:00Z');
  assert.equal(ago('2026-12-19T11:59:30Z', now), 'just now');
  assert.equal(ago('2026-12-19T09:00:00Z', now), '3 hours ago');
  assert.equal(ago('2026-12-17T12:00:00Z', now), '2 days ago');
  assert.equal(ago(null, now), null);
  assert.equal(ago('garbage', now), null);
});

test('orders are listed most urgent first: a problem, late, waiting for me, waiting, then the rest', async () => {
  const { byUrgency, urgency } = await import('../web/js/metro.js');
  const problem = data.order({ id: 1, number: 'SO-1', at: 'laboratory', look: 'problem', needs_me: false, days_left: 8, headline: { tone: 'bad' } });
  const late = data.order({ id: 2, number: 'SO-2', at: 'production', look: 'now', needs_me: false, days_left: -2, headline: { tone: 'info' } });
  const mine = data.order({ id: 3, number: 'SO-3', at: 'budget', look: 'waiting', needs_me: true, days_left: 5, headline: { tone: 'warn' } });
  const waiting = data.order({ id: 4, number: 'SO-4', at: 'purchasing', look: 'waiting', needs_me: false, days_left: 1, headline: { tone: 'info' } });
  const calmSoon = data.order({ id: 5, number: 'SO-5', at: 'production', look: 'now', needs_me: false, days_left: 2, headline: { tone: 'info' } });
  const calmLater = data.order({ id: 6, number: 'SO-6', at: 'production', look: 'now', needs_me: false, days_left: 9, headline: { tone: 'info' } });
  assert.deepEqual([urgency(problem), urgency(late), urgency(mine), urgency(waiting), urgency(calmSoon)], [0, 1, 2, 3, 4]);
  const sorted = [calmLater, waiting, calmSoon, mine, late, problem].sort(byUrgency).map(o => o.number);
  assert.deepEqual(sorted, ['SO-1', 'SO-2', 'SO-3', 'SO-4', 'SO-5', 'SO-6']);
});

test('the line stylesheet keeps twelve equal columns, labels of at least 12px, and a vertical list when narrow', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'web', 'css', 'metro.css'), 'utf8');
  assert.match(css, /\.mline\.full \.mline-stops \{[^}]*grid-template-columns: repeat\(12, minmax\(0, 1fr\)\)/, 'equal pitch, no sideways scroll');
  assert.doesNotMatch(css, /overflow-x:\s*(auto|scroll)/);
  const sizes = [...css.matchAll(/\.mline-(?:name|word)[^{]*\{[^}]*font-size:\s*([\d.]+)px/g)].map(m => Number(m[1]));
  assert.ok(sizes.length >= 2 && sizes.every(size => size >= 12), `label sizes ${sizes}`);
  assert.match(css, /-webkit-line-clamp: 2/);
  assert.match(css, /@container \(max-width: 599px\) \{[^}]*\.mline\.full \.mline-stops \{ display: block/s);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[^}]*animation: none/);
  assert.match(css, /@keyframes mline-pulse/);
  assert.doesNotMatch(css, /gradient|emoji/i, 'no gradients');
  // every column at 1024 px (main area about 744 px, card padding 16 px) stays at least 59 px wide
  for (const width of [1024, 1280, 1440]) {
    const main = Math.min(width - 232 - 48, 1272);
    const line = main - 32 + (width <= 1100 ? 12 : 0);
    assert.ok(line / 12 >= 59, `${width}: ${line / 12}px per column`);
  }
});

test('the old route layout is still exported for the order page', async () => {
  const m = await import('../web/js/metro.js');
  for (const name of ['metroMap', 'stationState', 'stopKey', 'createDestination', 'layoutMetro', 'metroLine']) assert.equal(typeof m[name], 'function', name);
});

test('stops that are not needed stay on the line as a small dash with the reason in their name', async () => {
  data.installDom();
  const { metroLine, stopName, lineStops } = await import('../web/js/metro.js');
  const order = data.order({ at: 'dispatch', look: 'now', stationOptions: { notNeeded: ['purchasing', 'incoming'] } });
  const line = metroLine(order, { onSelect: () => {} });
  const stops = data.find(line, n => n.tag === 'li' && classOf(n, 'mline-stop'));
  assert.equal(stops.length, 12);
  for (const index of [5, 6]) {
    assert.ok(classOf(stops[index], 'is-not_needed'));
    assert.equal(stopName(lineStops(order)[index]), `${data.STAGES[index][1]}, not needed`);
  }
  assert.equal(data.find(line, n => classOf(n, 'mline-word')).length, 1);
});
