'use strict';
// One plant manager may look after every plant; everyone else keeps the plant they belong to.
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');

test('a manager of all plants sees and runs both, and another plant manager still sees one', async t => {
  const app = await start();
  t.after(app.stop);
  const { db } = app;
  const [kin, lub] = ['KIN', 'LUB'].map(code => db.val('SELECT id FROM sites WHERE code = ?', code));
  const plant = await app.signIn('plant');
  const other = await app.signIn('lubumbashi');
  const sites = async who => [...new Set((await who.get('/api/r/lots?size=100')).data.rows.map(r => r.site_id))].sort();
  const request = { type: 'material', site_id: lub, item_id: db.val("SELECT id FROM items WHERE kind = 'raw'"), qty: 5, description: 'Stock for Lubumbashi' };

  assert.deepEqual(await sites(plant), [kin]);
  assert.equal((await plant.post('/api/r/requests', request)).status, 403);

  db.run("UPDATE users SET all_sites = 1 WHERE email = 'plant@visio.internal'");
  db.run("UPDATE users SET active = 0 WHERE email = 'lubumbashi@visio.internal'");
  assert.deepEqual(await sites(plant), [kin, lub]);
  assert.equal((await plant.post('/api/r/requests', request)).status < 300, true);
  assert.deepEqual([...new Set((await plant.get('/api/plant')).data.lines.map(l => l.site_id))].sort(), [kin, lub]);
  assert.equal(require('../server/domain').usersWith('procurement.purchase_orders.accept', { site_id: lub }).includes(db.val("SELECT id FROM users WHERE email = 'plant@visio.internal'")), true);

  db.run("UPDATE users SET active = 1 WHERE email = 'lubumbashi@visio.internal'");
  assert.deepEqual(await sites(other), [lub]);
});
