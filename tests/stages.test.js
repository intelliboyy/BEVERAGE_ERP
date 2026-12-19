'use strict';
// Contract v2 sections 8-10: schema, permissions, stage derivation and the guard.
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');

let app;
const as = {};
test.before(async () => {
  app = await start();
  for (const n of ['md', 'finance', 'plant', 'lubumbashi', 'quality', 'sales', 'buyer', 'supervisor']) as[n] = await app.signIn(n);
});
test.after(() => app?.stop());

const db = () => app.db;
const val = (sql, ...p) => app.db.val(sql, ...p);
const columns = table => new Set(app.db.all(`PRAGMA table_info(${table})`).map(c => c.name));

test('schema: new tables and columns exist', () => {
  assert.deepEqual([...columns('stock_checks')].sort(), ['at', 'by', 'counted_qty', 'id', 'item_id', 'note', 'sales_order_id', 'system_qty']);
  for (const [table, names] of Object.entries({
    sales_orders: ['settled_at', 'settled_by'], requests: ['supplier_id', 'quote_id'],
    inspections: ['kind', 'appearance', 'quantity_ok', 'certificate_ok']
  })) for (const n of names) assert.ok(columns(table).has(n), `${table}.${n}`);
  assert.equal(val("SELECT kind FROM inspections LIMIT 1"), 'batch');
});

test('permissions: plant manager gains ordering and fulfilment, nobody else changes', async () => {
  const can = async (who, permission) => {
    const user = require('../server/rbac').load(app.db.get('SELECT * FROM users WHERE email=?', who + '@brimworks.internal'));
    return require('../server/rbac').scopes(user, permission);
  };
  for (const permission of ['procurement.purchase_orders.order', 'sales.sales_orders.fulfil', 'operations.requests.quote', 'finance.bills.view', 'finance.bills.create']) {
    assert.deepEqual([...await can('plant', permission)], ['site'], permission);
  }
  assert.ok((await can('md', 'procurement.purchase_orders.order')).has('org'));
  assert.ok((await can('sales', 'sales.sales_orders.fulfil')).has('org'));
  assert.equal((await can('finance', 'procurement.purchase_orders.order')).size, 0);
  assert.equal((await can('finance', 'sales.sales_orders.fulfil')).size, 0);
  assert.equal((await can('quality', 'sales.sales_orders.fulfil')).size, 0);
  assert.equal((await can('supervisor', 'procurement.purchase_orders.order')).size, 0);
});

test('migration: plant budget requests go to Finance once, and a changed rule is kept', () => {
  const rules = require('../server/rules');
  const rule = () => app.db.get("SELECT first_role, second_role FROM approval_rules WHERE key='material_plant'");
  assert.deepEqual({ ...rule() }, { first_role: 'finance_head', second_role: null });
  app.db.run("UPDATE approval_rules SET first_role='site_manager', second_role='quality_manager' WHERE key='material_plant'");
  app.db.run("DELETE FROM sequences WHERE key='migration:v2_material_plant'");
  rules.ensure();
  assert.deepEqual({ ...rule() }, { first_role: 'site_manager', second_role: 'quality_manager' }, 'an edited rule is left alone');
  app.db.run("UPDATE approval_rules SET first_role='procurement_manager', second_role='managing_director' WHERE key='material_plant'");
  app.db.run("DELETE FROM sequences WHERE key='migration:v2_material_plant'");
  rules.ensure();
  assert.deepEqual({ ...rule() }, { first_role: 'finance_head', second_role: null }, 'the old default is replaced');
  app.db.run("UPDATE approval_rules SET first_role='procurement_manager' WHERE key='material_plant'");
  rules.ensure();
  assert.equal(rule().first_role, 'procurement_manager', 'runs once');
  app.db.run("UPDATE approval_rules SET first_role='finance_head', second_role=NULL WHERE key='material_plant'");
});

test('migration: role grants are merged once and a later revocation stays', () => {
  const rbac = require('../server/rbac');
  const grant = () => app.db.val("SELECT COUNT(*) FROM role_permissions p JOIN roles r ON r.id=p.role_id WHERE r.key='site_manager' AND p.permission='sales.sales_orders.fulfil'");
  assert.equal(grant(), 1);
  app.db.run("DELETE FROM role_permissions WHERE permission='sales.sales_orders.fulfil' AND role_id=(SELECT id FROM roles WHERE key='site_manager')");
  rbac.syncRoles();
  assert.equal(grant(), 0, 'the marker prevents a second merge');
  app.db.run("DELETE FROM sequences WHERE key='migration:v2_role_grants'");
  rbac.syncRoles();
  assert.equal(grant(), 1, 'a database without the marker gets the grant');
});
