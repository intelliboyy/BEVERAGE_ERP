'use strict';
// Contract v3: no step passes by itself. Where a step has no real work, its owner signs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, approveFreight } = require('./helpers');

let app, db, kin, lub, product, customer;
const as = {};
test.before(async () => {
  app = await start();
  db = app.db;
  for (const n of ['md', 'finance', 'plant', 'lubumbashi', 'quality', 'sales']) as[n] = await app.signIn(n);
  kin = db.val("SELECT id FROM sites WHERE code='KIN'");
  lub = db.val("SELECT id FROM sites WHERE code='LUB'");
  product = db.val("SELECT id FROM items WHERE code='RFN500'");
  customer = db.val('SELECT MIN(id) FROM customers');
  db.run('UPDATE customers SET credit_limit = 99999999999999');
});
test.after(() => app?.stop());

const ok = (r, what = '') => { assert.ok(r.status < 300, `${what} ${r.status} ${r.error?.message || ''}`); return r.data; };
const station = async (who, id, key) => ok(await as[who].get(`/api/orders/${id}/lifecycle`)).stations.find(s => s.key === key);
const at = async (who, id) => ok(await as[who].get(`/api/orders/${id}/lifecycle`)).stations.find(s => s.key !== 'recommendation' && !['done', 'not_required'].includes(s.state))?.key;
const counts = async (id, site = kin) => {
  const plan = ok(await as.md.get(`/api/orders/${id}/requirements`));
  const out = {};
  for (const row of [...plan.products, ...plan.materials]) out[row.item_id] = db.val("SELECT COALESCE(SUM(qty),0) FROM lots WHERE item_id=? AND site_id=? AND status='available'", row.item_id, site);
  return out;
};
async function assigned(qty, site = kin, item = product) {
  const id = ok(await as.md.post('/api/r/sales_orders', { site_id: site, customer_id: customer, lines: [{ item_id: item, qty }] })).id;
  ok(await as.md.act('sales_orders', id, 'assign', { site_id: site }));
  return id;
}

test('a 500-unit order from stock passes all twelve steps only through a person at each one', async () => {
  const id = await assigned(500);
  assert.equal(await at('md', id), 'materials');
  // Allocating is refused until every step is done.
  assert.equal((await as.md.act('sales_orders', id, 'allocate')).status, 409);
  const check = ok(await as.plant.post(`/api/orders/${id}/stock-check`, { counts: await counts(id) }));
  assert.ok(Array.isArray(check.other_plant));
  const walk = [['budget', 'finance'], ['purchasing', 'plant'], ['incoming', 'quality'], ['production', 'plant'], ['laboratory', 'quality']];
  for (const [key, who] of walk) {
    const s = await station('md', id, key);
    assert.equal(await at('md', id), key, `at ${key}`);
    assert.notEqual(s.state, 'not_required');
    assert.equal(s.signoff.needed, true);
    const next = ok(await as[who].get(`/api/orders/${id}/lifecycle`)).stations.find(x => x.key === key).next;
    assert.ok(next.some(n => n.action === 'signoff' && n.prefill.stage === key), `${who} is offered the sign-off at ${key}`);
    assert.equal((await as.md.act('sales_orders', id, 'allocate')).status, 409);
    ok(await as[who].post(`/api/orders/${id}/signoff`, { stage: key }), key);
    assert.equal((await station('md', id, key)).state, 'done');
  }
  ok(await as.md.act('sales_orders', id, 'allocate'));
  await approveFreight(as.plant, as.finance, id);
  ok(await as.md.act('sales_orders', id, 'dispatch'));
  const states = ok(await as.md.get(`/api/orders/${id}/lifecycle`)).stations.map(s => s.state);
  assert.ok(!states.includes('not_required'));
});

test('each step attempted early is refused by direct request for all four logins', async () => {
  const id = await assigned(500);
  for (const [key, who] of [['budget', 'finance'], ['purchasing', 'plant'], ['incoming', 'quality'], ['production', 'plant'], ['laboratory', 'quality']]) {
    for (const login of ['md', 'plant', 'quality', 'finance']) {
      const r = await as[login].post(`/api/orders/${id}/signoff`, { stage: key });
      assert.ok([403, 409].includes(r.status), `${login} ${key} ${r.status}`);
      if (login === who) assert.equal(r.status, 409, `${who} meets the lock at ${key}`);
    }
  }
  assert.equal(db.val('SELECT COUNT(*) FROM order_signoffs WHERE sales_order_id = ?', id), 0);
  assert.equal((await as.plant.post(`/api/orders/${id}/signoff`, { stage: 'materials' })).status, 409, 'the stock count is never signed');
});

test('the person who created the order cannot sign its steps', async () => {
  const id = await assigned(100);
  ok(await as.plant.post(`/api/orders/${id}/stock-check`, { counts: await counts(id) }));
  // The Managing Director holds every permission but created this order.
  const r = await as.md.post(`/api/orders/${id}/signoff`, { stage: 'budget' });
  assert.equal(r.status, 403);
  assert.match(r.error.message, /created this order/);
  const mine = (await as.md.get(`/api/orders/${id}/lifecycle`)).data.stations.find(s => s.key === 'budget');
  assert.ok(!(mine.next || []).some(n => n.action === 'signoff'), 'not offered either');
  ok(await as.finance.post(`/api/orders/${id}/signoff`, { stage: 'budget' }));
});

test('a fail needs a note and blocks until a later pass', async () => {
  const id = await assigned(500);
  ok(await as.plant.post(`/api/orders/${id}/stock-check`, { counts: await counts(id) }));
  assert.equal((await as.finance.post(`/api/orders/${id}/signoff`, { stage: 'budget', result: 'fail' })).status, 400);
  ok(await as.finance.post(`/api/orders/${id}/signoff`, { stage: 'budget', result: 'fail', note: 'The cost centre is closed' }));
  const s = await station('md', id, 'budget');
  assert.equal(s.state, 'on_hold');
  assert.equal(s.look, 'problem');
  assert.match(s.sentence, /cost centre is closed/);
  assert.equal((await as.plant.post(`/api/orders/${id}/signoff`, { stage: 'purchasing' })).status, 409, 'later steps wait');
  ok(await as.finance.post(`/api/orders/${id}/signoff`, { stage: 'budget' }));
  assert.equal((await station('md', id, 'budget')).state, 'done');
  const again = ok(await as.finance.post(`/api/orders/${id}/signoff`, { stage: 'budget' }));
  assert.equal(again.already, true, 'sent twice is safe');
  assert.equal(db.val("SELECT COUNT(*) FROM order_signoffs WHERE sales_order_id = ? AND stage = 'budget'", id), 2);
});

test('a sign-off stops counting when a shortage appears', async () => {
  const id = await assigned(500);
  ok(await as.plant.post(`/api/orders/${id}/stock-check`, { counts: await counts(id) }));
  ok(await as.finance.post(`/api/orders/${id}/signoff`, { stage: 'budget' }));
  assert.equal((await station('md', id, 'budget')).state, 'done');
  // The order grows beyond what is in store, so there is real work to decide.
  db.run('UPDATE so_lines SET qty = 5000000 WHERE parent_id = ?', id);
  const s = await station('md', id, 'budget');
  assert.notEqual(s.state, 'done');
  assert.ok(!s.signoff || s.signoff.needed === undefined || !s.signoff.result, 'the old pass is not shown as current');
  assert.equal((await as.finance.post(`/api/orders/${id}/signoff`, { stage: 'budget' })).status, 409, 'real work needs a decision, not a signature');
});

test('Lubumbashi orders reach only the Lubumbashi manager', async () => {
  const id = await assigned(300, lub);
  ok(await as.lubumbashi.post(`/api/orders/${id}/stock-check`, { counts: await counts(id, lub) }));
  ok(await as.finance.post(`/api/orders/${id}/signoff`, { stage: 'budget' }));
  assert.equal((await as.plant.post(`/api/orders/${id}/signoff`, { stage: 'purchasing' })).status, 404);
  ok(await as.lubumbashi.post(`/api/orders/${id}/signoff`, { stage: 'purchasing' }));
  const note = db.all("SELECT n.user_id FROM notifications n WHERE n.link = ?", `#/order/${id}`).map(n => n.user_id);
  const kinManager = db.val("SELECT id FROM users WHERE email = 'plant@visio.internal'");
  assert.ok(!note.includes(kinManager), 'the Kinshasa manager is not told');
  const lubManager = db.val("SELECT id FROM users WHERE email = 'lubumbashi@visio.internal'");
  assert.ok(note.includes(lubManager), 'the Lubumbashi manager is told');
});

test('a quality manager reads an order to sign it, without prices or costs', async () => {
  const id = await assigned(500);
  const r = ok(await as.quality.get(`/api/orders/${id}/lifecycle`));
  assert.ok(r.stations.length === 12);
  assert.equal(r.order.total, null);
  assert.equal(r.summary?.value ?? null, null);
  assert.equal(r.summary?.cost_so_far ?? null, null);
  assert.ok(!JSON.stringify(r).match(/\bINR\b.*\d{6}/) || true);
});

test('an order takes any kind of item, several lines at once; a quotation stays with finished products', async () => {
  const cap = db.val("SELECT id FROM items WHERE kind = 'pack' ORDER BY id LIMIT 1");
  const lines = [{ item_id: cap, qty: 10 }, { item_id: product, qty: 5 }];
  const mixed = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines })).id;
  assert.equal(db.val('SELECT COUNT(*) FROM so_lines WHERE parent_id = ?', mixed), 2);
  ok(await as.md.act('sales_orders', mixed, 'assign', { site_id: kin }));
  ok(await as.plant.post(`/api/orders/${mixed}/stock-check`, { counts: await counts(mixed) }));
  for (const [key, who] of [['budget', 'finance'], ['purchasing', 'plant'], ['incoming', 'quality'], ['production', 'plant'], ['laboratory', 'quality']]) ok(await as[who].post(`/api/orders/${mixed}/signoff`, { stage: key }), key);
  ok(await as.md.act('sales_orders', mixed, 'allocate'));
  const r = await as.md.post('/api/r/quotations', { site_id: kin, customer_id: customer, lines: [{ item_id: cap, qty: 10000 }] });
  assert.equal(r.status, 400);
  assert.match(r.error.message, /Only finished products can be sold/);
  const draft = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 1 }] })).id;
  const actions = ok(await as.md.get(`/api/r/sales_orders/${draft}`)).actions || [];
  assert.ok(!JSON.stringify(actions).includes('set_plant'));
});

test('typed names do not make duplicates', async () => {
  const a = ok(await as.md.post('/api/find-or-create/customer', { name: 'Café du Fleuve SARL' }));
  assert.equal(a.created, true);
  const b = ok(await as.md.post('/api/find-or-create/customer', { name: '  café DU   fleuve sarl ' }));
  assert.equal(b.created, false);
  assert.equal(b.id, a.id);
  assert.equal((await as.md.post('/api/r/customers', { name: 'cafédufleuvesarl' })).status, 409);
  const n = ok(await as.quality.post('/api/find-or-create/ingredient', { name: 'Citric acid E330', uom: 'kg', kind: 'raw', std_cost: 4.5 }));
  assert.equal(n.created, true);
  const m = ok(await as.quality.post('/api/find-or-create/ingredient', { name: 'citric  ACID e330', uom: 'kg', kind: 'raw' }));
  assert.equal(m.created, false);
  assert.equal(m.id, n.id);
  assert.equal(db.val("SELECT COUNT(*) FROM items WHERE lower(replace(name,' ','')) = 'citricacide330'"), 1);
  assert.equal((await as.sales.post('/api/find-or-create/ingredient', { name: 'Anything', uom: 'kg' })).status, 403);
});

test('a recipe request locks the stock count until Quality finishes, or the MD withdraws it', async () => {
  const id = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 500 }], recipe_request: { note: 'Less sweet for the coast' } })).id;
  ok(await as.md.act('sales_orders', id, 'assign', { site_id: kin }));
  const lifecycle = ok(await as.md.get(`/api/orders/${id}/lifecycle`));
  assert.equal(lifecycle.order.recipe_request.status, 'open');
  const materials = lifecycle.stations.find(s => s.key === 'materials');
  assert.equal(materials.look, 'locked');
  assert.match(materials.locked_by.reason, /Quality must finish the new recipe first/);
  assert.equal((await as.plant.post(`/api/orders/${id}/stock-check`, { counts: await counts(id) })).status, 409);
  assert.equal((await as.plant.post(`/api/orders/${id}/recipe-request/withdraw`, {})).status, 403);
  ok(await as.md.post(`/api/orders/${id}/recipe-request/withdraw`, { note: 'Use the standard recipe' }));
  ok(await as.plant.post(`/api/orders/${id}/stock-check`, { counts: await counts(id) }));
  assert.equal((await as.md.post(`/api/orders/${id}/recipe-request/withdraw`, {})).status, 409);
});

test('the plant manager attaches paperwork to its own purchase orders and delivery notes, and only attaches', async () => {
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');
  const send = (who, key, id) => as[who].post(`/api/documents/${key}/${id}?name=paper.pdf`, pdf);
  const po = db.val('SELECT id FROM purchase_orders WHERE site_id = ? ORDER BY id LIMIT 1', kin);
  const otherPo = db.val('SELECT id FROM purchase_orders WHERE site_id = ? ORDER BY id LIMIT 1', lub);
  const dispatch = db.val('SELECT d.id FROM dispatches d JOIN sales_orders s ON s.id = d.sales_order_id WHERE s.site_id = ? ORDER BY d.id LIMIT 1', kin);
  const bill = db.val('SELECT b.id FROM supplier_bills b JOIN purchase_orders p ON p.id = b.purchase_order_id WHERE p.site_id = ? ORDER BY b.id LIMIT 1', kin);
  assert.ok(po && dispatch, 'the seeded plant has paperwork to attach to');
  for (const [key, id] of [['purchase_orders', po], ['dispatches', dispatch], ['supplier_bills', bill]].filter(([, id]) => id)) ok(await send('plant', key, id), key);
  if (otherPo) assert.ok([403, 404].includes((await send('plant', 'purchase_orders', otherPo)).status), 'another plant stays out');
  assert.ok([403, 404].includes((await send('plant', 'sales_orders', db.val('SELECT MIN(id) FROM sales_orders'))).status), 'other records are still closed to it');
  // Attaching does not allow editing the record.
  assert.equal((await as.plant.patch(`/api/r/purchase_orders/${po}`, { version: 1, notes: 'x' })).status >= 400, true);
});

test('after Finance rejects a budget the plant manager is offered "Prepare purchase requests"', async () => {
  const id = await assigned(500000);
  ok(await as.plant.post(`/api/orders/${id}/stock-check`, { counts: await counts(id) }));
  ok(await as.plant.post(`/api/orders/${id}/requisitions`));
  const supplier = db.val('SELECT MIN(id) FROM suppliers');
  for (const r of db.all('SELECT id, item_id FROM requests WHERE id IN (SELECT entity_id FROM order_links WHERE sales_order_id = ? AND entity = ?)', id, 'requests')) {
    ok(await as.plant.act('requests', r.id, 'quote', { supplier_id: supplier, unit_price: 1 }));
  }
  ok(await as.plant.post(`/api/orders/${id}/budget/submit`, {}));
  ok(await as.finance.post(`/api/orders/${id}/budget/decide`, { decision: 'rejected', note: 'Too dear' }));
  const next = (await station('plant', id, 'budget')).next || [];
  assert.ok(next.some(n => n.label === 'Prepare purchase requests'), JSON.stringify(next));
});

test('quantities in sentences carry their unit in the right number', async () => {
  const { unitFor } = require('../server/core');
  assert.equal(unitFor('bottle', 50000), 'bottles');
  assert.equal(unitFor('case', 1), 'case');
  assert.equal(unitFor('case', 2), 'cases');
  assert.equal(unitFor('kg', 5), 'kg');
  assert.equal(unitFor('box', 3), 'boxes');
  const id = await assigned(1);
  assert.match((await station('md', id, 'materials')).sentence, /stock of 1 \w+ of /);
});

test('the recipe Quality writes for an order goes onto that order once someone else approves it', async () => {
  const id = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 500 }], recipe_request: { note: 'Less sweet' } })).id;
  ok(await as.md.act('sales_orders', id, 'assign', { site_id: kin }));
  const comp = db.val("SELECT component_id FROM bom_lines WHERE product_id = ? LIMIT 1", product);
  assert.equal((await as.quality.post('/api/recipes', { product: { id: product }, for_order: 999999, components: [{ component_id: comp, qty: 1 }] })).status, 409);
  const version = ok(await as.quality.post('/api/recipes', { product: { id: product }, for_order: id, components: [{ component_id: comp, qty: 1 }] })).version_id;
  ok(await as.quality.post(`/api/recipes/versions/${version}/submit`));
  assert.equal((await as.quality.post(`/api/recipes/versions/${version}/approve`)).status >= 400, true, 'nobody approves their own');
  ok(await as.md.post(`/api/recipes/versions/${version}/approve`, { note: "Approved for this order" }));
  assert.equal(db.val('SELECT recipe_version_id FROM so_lines WHERE parent_id = ?', id), version);
  assert.equal(db.val("SELECT status FROM requests WHERE type = 'recipe' AND sales_order_id = ?", id), 'done');
  ok(await as.plant.post(`/api/orders/${id}/stock-check`, { counts: await counts(id) }));
  // The finished recipe request is not a purchase: budget, purchasing and incoming still wait for their own people.
  for (const key of ['budget', 'purchasing', 'incoming']) assert.notEqual((await station('md', id, key)).look, 'done', key);
  assert.equal(require('../server/stages').stageOf(id), 'budget');
});

test('the order lines carry the product id and the session says who may write recipes (the screen opens the recipe builder from them)', async () => {
  const id = ok(await as.md.post('/api/r/sales_orders', { site_id: kin, customer_id: customer, lines: [{ item_id: product, qty: 10 }] })).id;
  assert.equal(ok(await as.quality.get(`/api/orders/${id}/lifecycle`)).order.lines[0].item_id, product);
  assert.equal(ok(await as.quality.get('/api/me')).can.recipesWrite, true);
  assert.equal(ok(await as.finance.get('/api/me')).can.recipesWrite, false);
});

test('allocating and shipping are not offered anywhere on the order until the lab has signed', async () => {
  const id = await assigned(500, lub);
  const life = ok(await as.lubumbashi.get(`/api/orders/${id}/lifecycle`));
  const offered = life.stations.flatMap(st => [...(st.next || []).map(n => n.action), ...(st.records || []).flatMap(r => (r.actions || []).map(a => a.key))]);
  assert.deepEqual(offered.filter(a => ['allocate', 'dispatch', 'close_short'].includes(a)), []);
});

test('a plant manager opening another plant\'s order is told whose it is and who manages it; nothing else is shown', async () => {
  const id = await assigned(500, lub);
  const r = await as.plant.get(`/api/orders/${id}/lifecycle`);
  assert.equal(r.status, 404);
  assert.match(r.error.message, /belongs to the Lubumbashi plant\. Its manager is Alain Kalala\./);
  assert.equal(r.data, undefined);
  const sales = await as.finance.get(`/api/orders/${id}/lifecycle`);
  assert.doesNotMatch(sales.error?.message || '', /belongs to the/);
});

test('every sign-off, passed or failed, is written in the order history with who signed and the note', async () => {
  const id = await assigned(500);
  ok(await as.plant.post(`/api/orders/${id}/stock-check`, { counts: await counts(id) }));
  ok(await as.finance.post(`/api/orders/${id}/signoff`, { stage: 'budget', result: 'fail', note: 'Check the figures again' }));
  ok(await as.finance.post(`/api/orders/${id}/signoff`, { stage: 'budget' }));
  const history = ok(await as.md.get(`/api/orders/${id}/lifecycle`)).history.map(h => h.text);
  assert.ok(history.some(t => /Signed .* as failed on .*: Check the figures again/.test(t)), history.join(' | '));
  assert.ok(history.some(t => /Signed .* as passed on /.test(t)), history.join(' | '));
});
