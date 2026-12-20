'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, clearOrder, approveFreight } = require('./helpers');

let app, db, md, plant, finance, quality;
test.before(async () => {
  app = await start();
  db = app.db;
  [md, plant, finance, quality] = await Promise.all(['md', 'plant', 'finance', 'quality'].map(name => app.signIn(name)));
});
test.after(() => app?.stop());
const ok = result => {
  assert.ok(result.status < 300, result.error?.message || String(result.status));
  return result.data;
};

async function orderWithStock(qty, stock, clear = true) {
  const item = ok(await md.post('/api/r/items', { code: 'FG-' + db.val('SELECT MAX(id) FROM items'), name: 'Citrus sinensis beverage', kind: 'finished', uom: 'case', price: 10 })).id;
  const site = db.val("SELECT id FROM sites WHERE code = 'KIN'");
  const lot = db.insert('lots', { code: 'A', item_id: item, site_id: site, qty: stock, made_on: '2026-01-01', unit_cost: 250 });
  const customer = ok(await md.post('/api/r/customers', { name: 'Market ' + db.val('SELECT COUNT(*) FROM customers'), city: 'Matadi' })).id;
  const id = ok(await md.post('/api/r/sales_orders', { site_id: site, customer_id: customer, lines: [{ item_id: item, qty }] })).id;
  ok(await md.act('sales_orders', id, 'confirm'));
  if (clear) clearOrder(id);
  return { item, site, lot, id };
}

test('sales order customer reference can be entered and found in the list', async () => {
  const meta = ok(await md.get('/api/me')).resources.find(resource => resource.key === 'sales_orders');
  const field = meta.fields.find(field => field.name === 'external_ref');
  assert.equal(field.label, 'Customer reference');
  assert.equal(field.type, 'text');
  assert.ok(!field.readonly);
  assert.ok(meta.list.includes(field.name));

  const { id, item, site } = await orderWithStock(1, 1);
  const existing = ok(await md.get('/api/r/sales_orders/' + id)).record;
  assert.equal(existing.external_ref, null);
  const external_ref = 'FD-2026-1042';
  const created = ok(await md.post('/api/r/sales_orders', {
    site_id: site, customer_id: existing.customer_id, external_ref, lines: [{ item_id: item, qty: 1 }]
  }));
  const list = ok(await md.get('/api/r/sales_orders?q=' + external_ref));
  assert.equal(list.rows.find(row => row.id === created.id).external_ref, external_ref);
});

test('partial reservations ship once and produce one final invoice', async () => {
  const { id, lot } = await orderWithStock(10, 10);
  ok(await md.act('sales_orders', id, 'allocate'));
  const reservation = db.val('SELECT id FROM allocations WHERE sales_order_id = ?', id);
  const version = db.val('SELECT version FROM sales_orders WHERE id = ?', id);
  const body = { version, input: { quantities: { [reservation]: 3 }, client_key: 'first' } };
  const url = '/api/r/sales_orders/' + id + '/actions/dispatch';
  await approveFreight(md, finance, id, { qty: 3 });
  const first = ok(await md.post(url, body));
  assert.ok(first.dispatch_id);
  assert.equal(first.invoice_id, undefined);
  assert.deepEqual(ok(await md.post(url, body)), first);
  assert.equal(db.val('SELECT COUNT(*) FROM invoices WHERE sales_order_id = ?', id), 0);
  assert.equal(db.val('SELECT qty FROM allocations WHERE id = ?', reservation), 7);
  // One dispatch is one vehicle, which is free again once the first delivery is recorded.
  ok(await md.act('dispatches', first.dispatch_id, 'deliver', { delivered_on: '2026-12-20', received_by: 'Desk' }));
  await approveFreight(md, finance, id);
  const last = ok(await md.act('sales_orders', id, 'dispatch', { client_key: 'last' }));
  assert.ok(last.invoice_id);
  assert.deepEqual(ok(await md.act('sales_orders', id, 'dispatch', { client_key: 'last' })), last);
  assert.equal(db.val('SELECT SUM(qty) FROM invoice_lines WHERE invoice_id = ?', last.invoice_id), 10);
  assert.equal(db.val('SELECT SUM(cost) FROM dispatch_lines WHERE dispatch_id IN (?,?)', first.dispatch_id, last.dispatch_id), 2500);
  assert.equal(db.val(`SELECT SUM(debit-credit) FROM journal_lines l JOIN accounts a ON a.id=l.account_id
    JOIN journals j ON j.id=l.journal_id WHERE a.code='1220' AND
    ((j.ref_type='dispatches' AND j.ref_id IN (?,?)) OR (j.ref_type='invoices' AND j.ref_id=?))`,
  first.dispatch_id, last.dispatch_id, last.invoice_id), 0);
});

test('close short releases reservations and invoices only shipped goods', async () => {
  const { id, lot } = await orderWithStock(6, 6);
  ok(await md.act('sales_orders', id, 'allocate'));
  const allocation = db.val('SELECT id FROM allocations WHERE sales_order_id=?', id);
  await approveFreight(md, finance, id);
  for (const status of ['quarantine', 'blocked']) {
    db.update('lots', lot, { status });
    const refused = await md.act('sales_orders', id, 'dispatch');
    assert.equal(refused.status, 409);
    assert.doesNotMatch(refused.error.message, /freight/i);
  }
  db.update('lots', lot, { status: 'available' });
  await approveFreight(md, finance, id, { qty: 2 });
  ok(await md.act('sales_orders', id, 'dispatch', { quantities: { [allocation]: 2 } }));
  const invoice = ok(await md.act('sales_orders', id, 'close_short', { reason: 'Customer reduced quantity' })).invoice_id;
  assert.equal(db.val('SELECT qty FROM invoice_lines WHERE invoice_id=?', invoice), 2);
  assert.equal(db.val('SELECT COUNT(*) FROM allocations WHERE sales_order_id=?', id), 0);
});

test('only the latest passing inspection may release a batch, and the MD must be independent', async () => {
  const { lot, site } = await orderWithStock(2, 2);
  db.update('lots', lot, { status: 'quarantine' });
  const inspect = async (who, micro) => ok(await who.post('/api/r/inspections', { lot_id: lot, site_id: site, micro })).id;
  const first = await inspect(quality, 'pass');
  db.update('inspections', first, { date: '2099-01-01' });
  const failed = await inspect(quality, 'fail');
  assert.equal((await quality.act('inspections', first, 'release')).status, 409);
  assert.equal((await md.act('inspections', failed, 'release', { reason: 'Reviewed' })).status, 409);
  assert.equal((await quality.post('/api/r/inspections', { site_id: site, lot_id: lot, date: '2099-01-01' })).status, 400);
  assert.equal((await quality.patch('/api/r/inspections/' + failed, { version: 1, date: '2099-01-01' })).status, 400);
  const own = await inspect(md, 'pass');
  assert.equal((await md.act('inspections', own, 'release', { reason: 'Reviewed' })).status, 403);
  const last = await inspect(quality, 'pass');
  assert.equal((await md.act('inspections', last, 'release')).status, 400);
  ok(await md.act('inspections', last, 'release', { reason: 'Reviewed signed readings' }));
  assert.equal(db.val('SELECT release_note FROM inspections WHERE id=?', last), 'Reviewed signed readings');
});

test('a released work order keeps its recipe when another version is approved', async () => {
  const site = db.val("SELECT id FROM sites WHERE code='KIN'");
  const product = db.val("SELECT id FROM items WHERE code='CL300P'");
  const line = db.val("SELECT id FROM production_lines WHERE code='L1'");
  const wo = ok(await plant.post('/api/r/work_orders', { product_id: product, site_id: site, line_id: line, qty_planned: 10 })).id;
  ok(await plant.act('work_orders', wo, 'release'));
  const old = db.val('SELECT recipe_version_id FROM work_orders WHERE id=?', wo);
  const ingredient = db.get('SELECT * FROM recipe_version_lines WHERE recipe_version_id=? ORDER BY id LIMIT 1', old);
  const draft = { product: { id: product }, components: [{ component_id: ingredient.component_id, qty: 17 }] };
  const version = ok(await md.post('/api/recipes', draft)).version_id;
  const url = '/api/recipes/versions/' + version + '/';
  ok(await md.post(url + 'submit'));
  assert.equal((await md.post(url + 'approve', { reason: 'Reviewed' })).status, 403);
  assert.equal((await plant.post(url + 'approve')).status, 403);
  ok(await quality.post(url + 'approve'));
  assert.equal((await md.post('/api/recipes', { ...draft, version_id: version })).status, 409);
  const bom = db.get('SELECT * FROM bom_lines WHERE product_id=?', product);
  assert.equal(bom.qty_per_unit, 17);
  assert.equal((await md.patch('/api/r/bom_lines/' + bom.id, { version: bom.version, qty_per_unit: 100 })).status, 403);
  assert.equal(db.val('SELECT status FROM recipe_versions WHERE id=?', old), 'superseded');
  ok(await plant.act('work_orders', wo, 'start'));
  const detail = ok(await plant.get('/api/r/work_orders/' + wo));
  const used = detail.actions.find(a => a.key === 'complete').input.find(f => f.name === 'used');
  assert.equal(used.type, 'component_usage');
  const material = detail.materials.find(m => m.component_id === ingredient.component_id);
  assert.equal(material.need, Math.round(ingredient.qty_per_unit * 10 * 1000) / 1000);
  assert.ok(material.name && material.uom);
  ok(await plant.act('work_orders', wo, 'complete', { qty_good: 7, qty_rejected: 2, qty_rework: 1, downtime_min: 12, used: { [ingredient.component_id]: 0.4 } }));
  const actual = db.get('SELECT * FROM production_actuals WHERE work_order_id=? AND component_id=?', wo, ingredient.component_id);
  assert.equal(actual.qty_planned, Math.round(ingredient.qty_per_unit * 10 * 1000) / 1000);
  assert.equal(actual.qty_used, 0.4);
  assert.equal(db.val('SELECT COUNT(*) FROM production_actuals WHERE work_order_id=?', wo), db.val('SELECT COUNT(*) FROM recipe_version_lines WHERE recipe_version_id=?', old));
  const next = ok(await plant.post('/api/recipes', draft)).version_id;
  ok(await plant.post('/api/recipes/versions/' + next + '/submit'));
  assert.equal((await md.post('/api/recipes/versions/' + next + '/approve')).status, 400);
  ok(await md.post('/api/recipes/versions/' + next + '/approve', { reason: 'Reviewed specification' }));
});

test('requirements respect plant scope and create only the outstanding shortage', async () => {
  const { id, item, site } = await orderWithStock(10, 1, false);
  const component = ok(await md.post('/api/r/items', { code: 'RAW-RQ', kind: 'raw', name: 'Concentrate', uom: 'kg', std_cost: 5 })).id;
  const version = ok(await md.post('/api/recipes', { product: { id: item }, components: [{ component_id: component, qty: 2 }] })).version_id;
  ok(await md.post('/api/recipes/versions/' + version + '/submit'));
  ok(await quality.post('/api/recipes/versions/' + version + '/approve'));
  db.insert('lots', { code: 'B', item_id: component, site_id: site, qty: 3, made_on: '2026-01-01' });
  const supplier = db.val('SELECT MIN(id) FROM suppliers');
  ok(await md.post('/api/r/purchase_orders', { supplier_id: supplier, site_id: site, lines: [{ item_id: component, qty: 4 }] }));
  const base = '/api/orders/' + id + '/';
  const other = await app.signIn('lubumbashi');
  for (const endpoint of ['requirements','costs','plant-options','lifecycle']) assert.equal((await other.get(base + endpoint)).status, 404);
  assert.equal((await other.post(base + 'requisitions')).status, 404);
  assert.equal((await plant.get(base + 'costs')).status, 403);
  const costs = ok(await md.get(base + 'costs'));
  assert.equal(costs.currency, 'CDF');
  assert.equal(costs.provisional, true);
  assert.equal(costs.incurred.total, 0);
  assert.equal(costs.reconciliation.difference, 0);
  assert.equal((await plant.get('/api/orders/network?site=' + db.val("SELECT id FROM sites WHERE code='LUB'"))).status, 404);
  assert.equal((await (await app.signIn('worker')).get('/api/forecast/demand')).status, 403);
  const requirements = ok(await plant.get(base + 'requirements'));
  assert.equal(requirements.products[0].to_produce, 9);
  assert.equal(requirements.materials[0].short, 11);
  // Changed rule: nothing is requested before the plant has counted its stock, and requests start as drafts.
  assert.equal((await plant.post(base + 'requisitions')).status, 409, 'count the stock first');
  ok(await plant.post(base + 'stock-check', { counts: { [item]: 1, [component]: 3 } }));
  const [request] = ok(await plant.post(base + 'requisitions')).created;
  assert.deepEqual(ok(await plant.post(base + 'requisitions')).created, []);
  assert.equal(db.val('SELECT status FROM requests WHERE id=?', request), 'draft');
  assert.equal(db.val("SELECT qty FROM order_links WHERE entity='requests' AND entity_id=? AND sales_order_id=?", request, id), 11);
  const buyer = await app.signIn('buyer');
  ok(await buyer.act('requests', request, 'quote', { supplier_id: supplier, unit_price: 5 }));
  ok(await plant.post(base + 'budget/submit', {}));
  assert.equal(db.val('SELECT sales_order_id FROM approvals WHERE entity=? AND entity_id=?', 'requests', request), id);
  ok(await finance.post(base + 'budget/decide', { decision: 'approved' }));
  const ordered = ok(await md.act('requests', request, 'order', { supplier_id: supplier }));
  assert.equal(ordered.id, request);
  assert.equal(ordered.purchase_order_id, db.val('SELECT po_id FROM requests WHERE id=?', request));
  assert.equal(ordered.goto, '#/r/purchase_orders/' + ordered.purchase_order_id);
  assert.equal(db.val("SELECT COUNT(*) FROM order_links WHERE sales_order_id=? AND entity='purchase_orders'", id), 1);
  assert.equal(ok(await plant.get(base + 'requirements')).materials[0].short, 0);
});

test('every MD-raised approval kind finishes with a different approver', async () => {
  const site = db.val("SELECT id FROM sites WHERE code='KIN'");
  const mdId = db.val("SELECT id FROM users WHERE email='md@visio.internal'");
  const item = db.val("SELECT id FROM items WHERE code='SUG'");
  const employee = db.val('SELECT id FROM employees WHERE user_id=?', mdId);
  const supplier = db.val('SELECT MIN(id) FROM suppliers');
  const buyer = await app.signIn('buyer');
  const kinds = new Set();
  async function submit(key, body, actor, kind) {
    const id = ok(await md.post('/api/r/' + key, { site_id: site, ...body })).id;
    if (key === 'payroll_runs') ok(await md.act(key, id, 'build'));
    ok(await md.act(key, id, 'submit'));
    const table = key === 'leave' ? 'leave_requests' : key;
    const approval = db.get("SELECT * FROM approvals WHERE entity=? AND entity_id=? AND status='pending'", table, id);
    assert.equal(approval.kind, kind);
    assert.equal(approval.requested_by, mdId);
    assert.equal((await md.post('/api/approvals/' + approval.id, { decision: 'approved' })).status, 403);
    if (kind === 'material_plant') ok(await buyer.act(key, id, 'quote', { supplier_id: supplier, unit_price: 2 }));
    ok(await actor.post('/api/approvals/' + approval.id, { decision: 'approved' }));
    assert.equal(db.val('SELECT status FROM ' + table + ' WHERE id=?', id), kind === 'lab' ? 'converted' : 'approved');
    kinds.add(kind);
  }
  await submit('leave', { employee_id: employee, from_date: '2028-01-03', to_date: '2028-01-03', type: 'casual' }, finance, 'leave');
  await submit('payroll_runs', { period: '2028-01' }, finance, 'payroll');
  await submit('purchase_orders', { supplier_id: supplier, lines: [{ item_id: item, qty: 2 }] }, finance, 'purchase');
  await submit('expenses', { account_id: db.val("SELECT id FROM accounts WHERE code='5200'"), amount: 10, description: 'Repair' }, finance, 'expense');
  for (const [type, kind] of [['lab','lab'],['spare','spare'],['material','material_supervisor']]) {
    await submit('requests', { type, description: 'Plant supplies', item_id: item, qty: 2, amount: 4 }, plant, kind);
  }
  const role = db.val("SELECT id FROM roles WHERE key='site_manager'");
  db.run('INSERT INTO user_roles VALUES(?,?)', mdId, role);
  try {
    await submit('requests', { type: 'material', description: 'Sugar', item_id: item, qty: 2 }, finance, 'material_plant');
  } finally {
    db.run('DELETE FROM user_roles WHERE user_id=? AND role_id=?', mdId, role);
  }
  assert.deepEqual([...kinds].sort(), Object.keys(require('../server/rules').DEFAULTS).sort());
});

test('payment journals point at the payment even when another payment shares the invoice ID', async () => {
  const invoice = db.get("SELECT i.* FROM invoices i JOIN payments p ON p.id=i.id WHERE i.total-i.paid>=100 LIMIT 1");
  assert.ok(invoice);
  ok(await finance.act('invoices', invoice.id, 'receipt', { amount: 1, reference: 'Bank transfer 7361' }));
  const payment = db.val("SELECT id FROM payments WHERE reference='Bank transfer 7361'");
  assert.notEqual(payment, invoice.id);
  assert.equal(db.val("SELECT ref_id FROM journals WHERE ref_type='payments' ORDER BY id DESC LIMIT 1"), payment);
});

test('creator and submitter are both excluded from expense and purchase decisions', async () => {
  const site = db.val("SELECT id FROM sites WHERE code='KIN'");
  const creator = db.val("SELECT id FROM users WHERE email='plant@visio.internal'");
  const submitter = db.val("SELECT id FROM users WHERE email='md@visio.internal'");
  const expense = ok(await plant.post('/api/r/expenses', { site_id: site, account_id: db.val("SELECT id FROM accounts WHERE code='5200'"), amount: 100, description: 'Repair' })).id;
  ok(await md.patch('/api/r/expenses/' + expense, { version: 1, amount: 110 }));
  const purchase = db.val("SELECT MIN(id) FROM purchase_orders WHERE status='draft'");
  db.update('purchase_orders', purchase, { created_by: creator });
  for (const [entity, id] of [['expenses', expense], ['purchase_orders', purchase]]) {
    ok(await md.act(entity, id, 'submit'));
    const approval = db.get('SELECT * FROM approvals WHERE entity=? AND entity_id=?', entity, id);
    const url = '/api/approvals/' + approval.id;
    for (const actor of [md, plant]) assert.equal((await actor.post(url, { decision: 'approved' })).status, 403);
    assert.equal(approval.role, 'finance_head');
    assert.equal(approval.requested_by, creator);
    assert.equal(approval.submitted_by, submitter);
    ok(await finance.post(url, { decision: 'approved' }));
    assert.equal(db.val('SELECT status FROM ' + entity + ' WHERE id=?', id), 'approved');
  }
});

test('work order edits preserve the split between sales orders', async () => {
  const orders = [];
  for (let n = 0; n < 3; n++) {
    const order = await orderWithStock(10, 1);
    // Work can only be linked once the plant has counted its stock.
    db.insert('stock_checks', { sales_order_id: order.id, item_id: order.item, system_qty: 1, counted_qty: 1, by: 1, at: '2026-01-01T00:00:00.000Z' });
    orders.push(order);
  }
  const wo = ok(await plant.post('/api/r/work_orders', { product_id: orders[0].item, site_id: orders[0].site,
    line_id: db.val("SELECT id FROM production_lines WHERE code='L1'"), qty_planned: 10 })).id;
  const links = () => db.all("SELECT sales_order_id,qty FROM order_links WHERE entity='work_orders' AND entity_id=? ORDER BY sales_order_id", wo).map(r => [r.sales_order_id,r.qty]);
  for (const [n, qty] of [[0,4],[1,6]]) require('../server/domain').linkOrder(orders[n].id, 'work_orders', wo, qty);
  const before = links();
  const form = ok(await plant.get('/api/r/work_orders/' + wo)).record;
  ok(await plant.patch('/api/r/work_orders/' + wo, { version: 1, shift: 'Morning' }));
  assert.deepEqual(links(), before);
  ok(await plant.patch('/api/r/work_orders/' + wo, { version: 2, sales_order_id: form.sales_order_id }));
  assert.deepEqual(links(), before);
  ok(await plant.patch('/api/r/work_orders/' + wo, { version: 3, sales_order_id: orders[2].id }));
  const expected = before.map(([id, qty]) => [id === form.sales_order_id ? orders[2].id : id, qty]);
  assert.deepEqual(links(), expected.sort((a,b) => a[0]-b[0]));
});

test('MRP keeps pending purchase quantities inbound', async () => {
  const site = db.val("SELECT id FROM sites WHERE code='KIN'");
  const item = ok(await md.post('/api/r/items', { code: 'CAP-G', name: 'Green cap', kind: 'pack', uom: 'each', reorder_point: 10 })).id;
  const po = ok(await md.post('/api/r/purchase_orders', { site_id: site, supplier_id: db.val('SELECT MIN(id) FROM suppliers'), lines: [{ item_id: item, qty: 10 }] })).id;
  ok(await md.act('purchase_orders', po, 'submit'));
  const material = require('../server/domain').mrp(site).find(m => m.item_id === item);
  assert.equal(material.inbound, 10);
  assert.equal(material.suggest, 0);
});

test('a recipe cannot supersede the current version before its effective date', async () => {
  const product = db.val("SELECT id FROM items WHERE code='CL300P'");
  const active = () => db.val("SELECT id FROM recipe_versions WHERE product_id=? AND status='approved'", product);
  const original = active();
  const version = ok(await md.post('/api/recipes', { product: { id: product }, effective_from: '2099-01-01',
    components: [{ component_id: db.val("SELECT id FROM items WHERE code='SUG'"), qty: 1 }] })).version_id;
  const url = '/api/recipes/versions/' + version + '/';
  ok(await md.post(url + 'submit'));
  assert.equal((await quality.post(url + 'approve')).status, 409);
  assert.equal(active(), original);
  assert.equal(db.val('SELECT status FROM recipe_versions WHERE id=?', version), 'pending');
});


test('opening a legacy database twice preserves postings and backfills lifecycle rows once', () => {
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const file = path.join(process.env.ERP_DATA_DIR, 'legacy.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY);
    CREATE TABLE approvals(id INTEGER PRIMARY KEY, entity TEXT, entity_id INTEGER, role TEXT, next_role TEXT, requested_by INTEGER, status TEXT);
    CREATE TABLE audit_log(id INTEGER PRIMARY KEY, action TEXT, entity TEXT, entity_id INTEGER, user_id INTEGER);
    INSERT INTO users VALUES(1),(2);
    INSERT INTO approvals VALUES(1,'purchase_orders',8,'managing_director',NULL,1,'pending');
    INSERT INTO audit_log VALUES(1,'submit','purchase_orders',8,2);
    CREATE TABLE items(id INTEGER PRIMARY KEY, code TEXT, kind TEXT, uom TEXT);
    CREATE TABLE bom_lines(id INTEGER PRIMARY KEY, product_id INTEGER, component_id INTEGER, qty_per_unit REAL);
    CREATE TABLE work_orders(id INTEGER PRIMARY KEY, product_id INTEGER, number TEXT);
    CREATE TABLE sales_orders(id INTEGER PRIMARY KEY, status TEXT);
    CREATE TABLE so_lines(id INTEGER PRIMARY KEY, parent_id INTEGER, item_id INTEGER, qty REAL, unit_price INTEGER, gst_rate REAL, amount INTEGER, tax INTEGER);
    CREATE TABLE invoices(id INTEGER PRIMARY KEY, sales_order_id INTEGER, total INTEGER, paid INTEGER);
    CREATE TABLE journals(id INTEGER PRIMARY KEY, memo TEXT);
    CREATE TABLE journal_lines(id INTEGER PRIMARY KEY, journal_id INTEGER, account_id INTEGER, debit INTEGER, credit INTEGER);
    INSERT INTO items VALUES(1,'Juice','finished','case'),(2,'Pulp','raw','kg');
    INSERT INTO bom_lines VALUES(1,1,2,1.25);
    INSERT INTO work_orders VALUES(1,1,'WO-1');
    INSERT INTO sales_orders VALUES(1,'dispatched'),(2,'confirmed');
    INSERT INTO so_lines VALUES(1,1,1,2,100,18,200,36),(2,2,1,1,100,18,100,18);
    INSERT INTO invoices VALUES(1,1,236,50);
    INSERT INTO journals VALUES(1,'Sale');
    INSERT INTO journal_lines VALUES(1,1,10,236,0),(2,1,20,0,200),(3,1,30,0,36);
  `);
  legacy.close();
  db.close();
  try {
    for (let pass = 0; pass < 2; pass++) {
      db.open(file);
      assert.equal(db.val('SELECT submitted_by FROM approvals WHERE id=1'), 2);
      assert.equal(db.val("SELECT value FROM settings WHERE key='base_currency'"), 'INR');
      assert.deepEqual(db.all('SELECT account_id,SUM(debit-credit) FROM journal_lines GROUP BY account_id ORDER BY account_id').map(Object.values), [[10,236],[20,-200],[30,-36]]);
      assert.equal(db.val("SELECT COUNT(*) FROM journals WHERE memo='Sale'"), 1);
      assert.equal(db.val('SELECT total-paid FROM invoices WHERE id=1'), 186);
      assert.deepEqual(db.all('SELECT invoice_id,so_line_id,qty,amount,tax FROM invoice_lines').map(Object.values), [[1,1,2,200,36]]);
      assert.deepEqual(db.all('SELECT shipped_qty FROM so_lines ORDER BY id').map(r => r.shipped_qty), [2,0]);
      assert.deepEqual(db.all('SELECT version_no,status FROM recipe_versions').map(Object.values), [[1,'approved']]);
      assert.deepEqual(db.all('SELECT component_id,qty_per_unit FROM recipe_version_lines').map(Object.values), [[2,1.25]]);
      assert.deepEqual(db.all('SELECT number,recipe_basis FROM work_orders w JOIN recipe_versions v ON v.id=w.recipe_version_id AND v.product_id=w.product_id').map(Object.values), [['WO-1','backfilled']]);
      db.close();
    }
  } finally {
    db.close();
    db.open();
  }
});


test('new finished items store the domestic category rate and retain an explicit zero', async t => {
  const tax = require('../server/tax');
  const company = db.get('SELECT id,country FROM sites ORDER BY id LIMIT 1');
  const adapter = tax.regimes.get('drc_tva');
  if (!adapter) {
    tax.register('drc_tva', { compute: ({ lines }) => ({ lines: lines.map(l => ({ excise_rate: l.category === 'juice' ? 10 : 0 })) }) });
    t.after(() => tax.regimes.delete('drc_tva'));
  }
  t.after(() => db.update('sites', company.id, { country: company.country }));
  db.update('sites', company.id, { country: 'CD' });
  const spec = { kind: 'finished', category: 'juice', uom: 'case' };
  const create = async (code, fields = {}) => ok(await md.post('/api/r/items', { ...spec, code, name: code, ...fields })).id;
  const rate = id => db.val('SELECT excise_rate FROM items WHERE id=?', id);
  assert.equal(rate(await create('FG-JU')), 10);
  assert.equal(rate(await create('FG-ZERO', { excise_rate: 0 })), 0);
  assert.equal(rate(await create('RM-JU', { kind: 'raw' })), 0);
  const recipe = ok(await md.post('/api/recipes', { product: { ...spec, name: 'Mangifera indica juice, bottled' },
    components: [{ component_id: db.val("SELECT id FROM items WHERE code='SUG'"), qty: 1 }] }));
  assert.equal(rate(db.val('SELECT product_id FROM recipe_versions WHERE id=?', recipe.version_id)), 10);
  db.update('sites', company.id, { country: 'IN' });
  assert.equal(rate(await create('FG-IN')), 0);
});


test('reservations are readable without cost access and dispatch by id', async () => {
  const { id, lot, item } = await orderWithStock(10, 10);
  ok(await md.act('sales_orders', id, 'allocate'));
  const sales = await app.signIn('sales');
  const lubumbashi = await app.signIn('lubumbashi');
  const allocation = db.val('SELECT id FROM allocations WHERE sales_order_id = ?', id);
  assert.equal((await sales.get('/api/orders/' + id + '/costs')).status, 403);
  const read = ok(await sales.get('/api/r/sales_orders/' + id));
  assert.deepEqual(read.reservations, [{ allocation_id: allocation, item_id: item, item: 'Citrus sinensis beverage', uom: 'case', lot_id: lot, lot: 'A', qty: 10, expires_on: null }]);
  assert.deepEqual(ok(await sales.get('/api/orders/' + id + '/lifecycle')).order.reservations, read.reservations);
  assert.equal((await lubumbashi.get('/api/r/sales_orders/' + id)).status, 404);
  await approveFreight(md, finance, id, { qty: 4 });
  ok(await sales.act('sales_orders', id, 'dispatch', { quantities: { [allocation]: 4 } }));
  const after = ok(await sales.get('/api/r/sales_orders/' + id)).reservations;
  assert.deepEqual(after.map(r => [r.allocation_id, r.qty]), [[allocation, 6]]);
});
