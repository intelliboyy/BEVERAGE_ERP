'use strict';
const db = require('./db');
const domain = require('./domain');
const crud = require('./crud');
const rbac = require('./rbac');
const stages = require('./stages');
const { bad, forbidden, conflict, locked, notFound, round3, today, addDays, nowIso, audit } = require('./core');

function reserved(item, site, order) {
  return db.val(`SELECT COALESCE(SUM(a.qty),0) FROM allocations a JOIN lots l ON l.id=a.lot_id JOIN sales_orders s ON s.id=a.sales_order_id
    WHERE l.item_id=? AND l.site_id=? AND l.status='available' AND (l.expires_on IS NULL OR l.expires_on>=?)
    AND s.status IN('confirmed','allocated','part_dispatched') AND (? IS NULL OR s.id=?)`, item, site, today(), order, order);
}

function calculate(so) {
  const products = db.all(`SELECT l.item_id,i.name,i.uom,SUM(l.qty) ordered,SUM(l.shipped_qty) shipped FROM so_lines l
    JOIN items i ON i.id=l.item_id WHERE parent_id=? GROUP BY l.item_id ORDER BY l.item_id`, so.id);
  const materials = new Map();
  for (const p of products) {
    p.ordered = round3(p.ordered);
    p.shipped = round3(p.shipped);
    p.reserved = round3(reserved(p.item_id, so.site_id, so.id));
    p.free_stock = Math.max(0, round3(domain.onHand(p.item_id, so.site_id) - reserved(p.item_id, so.site_id, null)));
    p.linked_production = round3(db.val(`SELECT COALESCE(SUM(w.qty_planned),0) FROM order_links k JOIN work_orders w ON k.entity_id=w.id WHERE k.entity='work_orders'
      AND k.sales_order_id=? AND w.product_id=? AND w.site_id=? AND w.status IN('planned','released','in_progress')`, so.id, p.item_id, so.site_id));
    // Finished batches of linked work that Quality has not released yet are already made, so they are not made again.
    const unreleased = round3(db.val(`SELECT COALESCE(SUM(l.qty),0) FROM order_links k JOIN work_orders w ON w.id=k.entity_id JOIN lots l ON l.id=w.lot_id
      WHERE k.entity='work_orders' AND k.sales_order_id=? AND w.product_id=? AND w.site_id=? AND l.status='quarantine'`, so.id, p.item_id, so.site_id));
    p.to_produce = ['cancelled','dispatched'].includes(so.status) ? 0 : Math.max(0, round3(p.ordered - p.shipped - p.reserved - p.free_stock - unreleased));
    if (!p.to_produce) continue;
    for (const c of domain.materialCheck({ product_id: p.item_id, site_id: so.site_id, qty_planned: p.to_produce, recipe_version_id: lineRecipe(so.id, p.item_id) })) {
      if (c.kind === 'utility') continue;
      const row = materials.get(c.component_id) || { item_id: c.component_id, name: c.name, uom: c.uom, need: 0, usable: c.have, reserved_elsewhere: 0 };
      row.need = round3(row.need + c.need);
      materials.set(c.component_id, row);
    }
  }
  const others = db.all(`SELECT w.* FROM work_orders w WHERE site_id=? AND status IN('planned','released','in_progress') AND NOT EXISTS
    (SELECT 1 FROM order_links k WHERE k.entity='work_orders' AND k.entity_id=w.id AND k.sales_order_id=?)`, so.site_id, so.id);
  for (const wo of others) {
    for (const c of domain.materialCheck(wo)) {
      const row = materials.get(c.component_id);
      if (row) row.reserved_elsewhere = round3(row.reserved_elsewhere + c.need);
    }
  }
  for (const m of materials.values()) {
    m.inbound = round3(db.val(`SELECT COALESCE(SUM(l.qty-l.received_qty),0) FROM po_lines l JOIN purchase_orders p ON p.id=l.parent_id
      WHERE p.site_id=? AND l.item_id=? AND p.status IN('draft','pending_approval','approved','part_received') AND NOT EXISTS
      (SELECT 1 FROM order_links k WHERE k.entity='purchase_orders' AND k.entity_id=p.id AND k.sales_order_id<>?)`, so.site_id, m.item_id, so.id))
      // Received but still in quarantine: it is on the way into stock, so the shortage does not come back.
      + round3(db.val(`SELECT COALESCE(SUM(l.qty),0) FROM lots l WHERE l.site_id=? AND l.item_id=? AND l.status='quarantine' AND EXISTS
        (SELECT 1 FROM stock_moves m WHERE m.lot_id=l.id AND m.ref_type='purchase_orders' AND m.reason='receipt' AND NOT EXISTS
        (SELECT 1 FROM order_links k WHERE k.entity='purchase_orders' AND k.entity_id=m.ref_id AND k.sales_order_id<>?))`, so.site_id, m.item_id, so.id));
    m.requested = round3(db.val(`SELECT COALESCE(SUM(qty),0) FROM requests WHERE sales_order_id=? AND site_id=? AND item_id=?
      AND type='material' AND status IN('draft','pending_approval','approved')`, so.id, so.site_id, m.item_id));
    m.short = Math.max(0, round3(m.need - Math.max(0, m.usable - m.reserved_elsewhere) - m.inbound - m.requested));
  }
  return { products, materials: [...materials.values()] };
}

/** The custom recipe an order line chose for a product, if any. */
const lineRecipe = (orderId, itemId) => db.val('SELECT MAX(recipe_version_id) FROM so_lines WHERE parent_id=? AND item_id=?', orderId, itemId) || null;

/** What the other plants hold of an item that can be shipped, by plant. Information only: nothing moves between plants. */
function otherPlants(itemId, siteId) {
  return db.all(`SELECT l.site_id, s.name, ROUND(SUM(l.qty), 3) qty FROM lots l JOIN sites s ON s.id = l.site_id
    WHERE l.item_id = ? AND l.site_id <> ? AND l.status = 'available' AND (l.expires_on IS NULL OR l.expires_on >= ?) GROUP BY l.site_id HAVING qty > 0 ORDER BY l.site_id`, itemId, siteId, today())
    .map(r => ({ site_id: r.site_id, name: String(r.name).split(' - ').at(-1), qty: r.qty }));
}
const withOtherPlants = (plan, siteId) => {
  for (const row of [...plan.products, ...plan.materials]) {
    row.other_plants = otherPlants(row.item_id, siteId);
    row.other_plant_qty = round3(row.other_plants.reduce((n, p) => n + p.qty, 0));
  }
  return plan;
};

function requirements(ctx, id) {
  rbac.require(ctx.user, 'sales.sales_orders.view');
  const so = crud.find(ctx, crud.resource('sales_orders'), id);
  return withOtherPlants(calculate(so), so.site_id);
}

/** Draft requests for what is still short, after the plant has counted its stock. The plant manager then adds quotes and sends them to Finance. */
function requisitions(ctx, id) {
  const permission = 'operations.requests.material';
  rbac.require(ctx.user, permission);
  return db.tx(() => {
    const so = db.get('SELECT * FROM sales_orders WHERE id=?', Number(id));
    const scopes = rbac.scopes(ctx.user, permission);
    if (!so || (!scopes.has('org') && !(so.site_id === ctx.user.site_id && (scopes.has('site') || scopes.has('self'))))) throw notFound();
    if (['cancelled','dispatched'].includes(so.status)) throw conflict('The order is closed');
    stages.assertStage(so.id, 'materials');
    const created = [];
    for (const m of calculate(so).materials.filter(m => m.short > 0)) {
      created.push(crud.create(ctx, 'requests', { type: 'material', site_id: so.site_id, item_id: m.item_id, qty: m.short, sales_order_id: so.id,
        description: so.number + ' - ' + m.name, needed_by: so.due_date }).id);
    }
    return { created };
  });
}

/** The plant counts what is on the shelf. Differences are corrected through the normal stock adjustment, and the counts stay on record. */
function stockCheck(ctx, id, body = {}) {
  const so = crud.find(ctx, crud.resource('sales_orders'), id);
  rbac.require(ctx.user, 'inventory.lots.edit');
  if (!domain.covers(ctx.user, 'inventory.lots.edit', so)) throw forbidden();
  const counts = body.counts;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) throw bad('Enter the counted quantity of each item');
  return db.tx(() => {
    stages.assertStage(so.id, 'assignment');
    if (stages.stagesFor([so.id]).get(so.id).stages[stages.KEYS.indexOf('materials')].lock) throw locked('Quality must finish the new recipe first');
    const before = stages.stageOf(so.id);
    const plan = calculate(so);
    const required = new Set([...plan.products.map(p => p.item_id), ...plan.materials.map(m => m.item_id)]);
    const allowed = new Set(required);
    for (const p of plan.products) for (const c of domain.materialCheck({ product_id: p.item_id, site_id: so.site_id, qty_planned: 1 })) allowed.add(c.component_id);
    for (const [key, value] of Object.entries(counts)) {
      const qty = Number(value);
      if (!allowed.has(Number(key)) || value === '' || typeof value === 'boolean' || !Number.isFinite(qty) || qty < 0 || round3(qty) !== qty) throw bad('Invalid item or counted quantity');
    }
    const missing = [...required].filter(item => counts[item] === undefined);
    if (missing.length) throw bad('Count ' + missing.map(item => db.val('SELECT name FROM items WHERE id=?', item)).join(', ') + ' too');
    const reason = `Stock check for ${so.number}`;
    const differences = [];
    for (const [key, value] of Object.entries(counts)) {
      const item = Number(key), counted = Number(value);
      const system = domain.onHand(item, so.site_id);
      let diff = round3(counted - system);
      if (diff < 0) {
        for (const lot of domain.fefo(item, so.site_id)) {
          if (!diff) break;
          const take = Math.min(-diff, lot.qty);
          domain.adjustLot(ctx, lot, round3(lot.qty - take), reason);
          diff = round3(diff + take);
        }
      } else if (diff > 0) {
        const row = db.get('SELECT * FROM items WHERE id=?', item);
        const lot = db.get("SELECT * FROM lots WHERE item_id=? AND site_id=? AND status='available' ORDER BY id DESC LIMIT 1", item, so.site_id) || db.get('SELECT * FROM lots WHERE id=?', db.insert('lots', {
          code: domain.freshLotCode('CNT-' + so.number, item, so.site_id), item_id: item, site_id: so.site_id, qty: 0, status: 'available', made_on: today(),
          unit_cost: row.std_cost, expires_on: row.shelf_life_days ? addDays(today(), row.shelf_life_days) : null }));
        domain.adjustLot(ctx, lot, round3(lot.qty + diff), reason);
      }
      db.insert('stock_checks', { sales_order_id: so.id, item_id: item, system_qty: system, counted_qty: counted, note: String(body.note || '').slice(0, 300) || null, by: ctx.user.id, at: nowIso() });
      if (counted !== system) differences.push({ item: db.val('SELECT name FROM items WHERE id=?', item), system, counted });
    }
    audit(ctx, 'stock_check', 'sales_orders', so.id, { items: Object.keys(counts).length, differences: differences.length });
    require('./signoff').notifyNext(ctx, so.id, before);
    const short = withOtherPlants(calculate(so), so.site_id).materials.filter(m => m.short > 0);
    return { checked: Object.keys(counts).length, differences, other_plant: short.filter(m => m.other_plant_qty > 0).map(m => ({ item_id: m.item_id, name: m.name, uom: m.uom, qty: m.other_plant_qty })) };
  });
}

module.exports = { otherPlants, withOtherPlants, lineRecipe, calculate, requirements, requisitions, stockCheck };
