'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, PASSWORD } = require('./helpers');

test('fresh orders show materials and dispatch while settled sales feed MD reports', async t => {
  const app = await start();
  t.after(app.stop);
  await t.test('full seed', () => checkOrders(app, true));
  await t.test('default records', async () => {
    app.db.close();
    app.db.open(require('node:path').join(app.db.DATA_DIR, 'records.db'));
    require('../server/records').seed({ password: PASSWORD });
    await checkOrders(app, false);
  });
});

async function checkOrders(app, full) {
  const md = await app.signIn('md');
  const read = async path => {
    const response = await md.get('/api/' + path);
    assert.equal(response.status, 200, path);
    return response.data;
  };
  const { orders, summary } = await read('orders/network');
  assert.equal(summary.open, 2);
  assert.deepEqual(orders.map(o => o.at).sort(), ['dispatch', 'materials']);
  const shipment = orders.find(o => o.at === 'dispatch');
  if (full) assert.ok(app.db.val("SELECT COUNT(*) FROM dispatches WHERE sales_order_id=? AND invoice_id IS NULL", shipment.id));
  assert.ok(app.db.val("SELECT COUNT(*) FROM order_links l JOIN work_orders w ON w.id=l.entity_id WHERE l.sales_order_id=? AND l.entity='work_orders' AND w.lot_id IS NOT NULL", shipment.id));
  const closed = app.db.val(`SELECT COUNT(*) FROM sales_orders o WHERE o.status='dispatched' AND o.settled_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM dispatches d JOIN invoices i ON i.id=d.invoice_id WHERE d.sales_order_id=o.id AND d.status='delivered' AND i.status='paid')`);
  assert.ok(closed > (full ? 100 : 0));
  assert.equal(app.db.val('SELECT COUNT(*) FROM sales_orders'), closed + 2);
  assert.equal(app.db.val(`SELECT COUNT(*) FROM order_links l JOIN sales_orders o ON o.id=l.sales_order_id
    WHERE o.settled_at IS NOT NULL AND (
      (l.entity='purchase_orders' AND l.entity_id IN (SELECT id FROM purchase_orders WHERE status NOT IN ('received','closed','cancelled'))) OR
      (l.entity='work_orders' AND l.entity_id IN (SELECT id FROM work_orders WHERE status NOT IN ('completed','cancelled'))))`), 0);
  assert.equal(app.db.val("SELECT COUNT(*) FROM freight_estimates WHERE dispatch_id IS NULL AND sales_order_id<>?", shipment.id), 0);
  assert.equal((await read('orders/network?closed=1')).orders.length, closed + 2);
  assert.ok((await read('dashboard')).charts.length);
  assert.ok((await read('home/charts')).charts.length);
  const demand = await read('forecast/demand');
  assert.ok(demand.history.length && demand.forecast.length);
}

test('Closed on a home opens the history filter and Open returns to current orders', async t => {
  const dom = require('./metro-data');
  dom.installDom();
  const orders = [dom.order(), dom.order({ id: 9, reference: 'SO-0009', stations: dom.stations('none') })];
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ data: { orders } }) }));
  const { homeOrderFilter, networkPage } = await import('../web/js/network.js');
  const click = (node, key) => dom.find(node, n => n.dataset.key === 'pill-' + key)[0].handlers.click();
  click(homeOrderFilter(), 'finished');
  assert.equal(location.hash, '#/network?closed=1');
  const ctx = { state: {}, query: new URLSearchParams(location.hash.split('?')[1]), refresh() {} };
  const history = await networkPage(ctx);
  assert.match(dom.text(history), /SO-0009/);
  assert.doesNotMatch(dom.text(history), /KD-2214/);
  click(history, 'all');
  const current = await networkPage(ctx);
  // The open list also reads every order once more, for the charts under it.
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[0]), ['/api/orders/network?closed=1', '/api/orders/network', '/api/orders/network?closed=1']);
  assert.match(dom.text(current), /KD-2214/);
  assert.doesNotMatch(dom.text(current), /SO-0009/);
});
