'use strict';
/* Plant comparison for one sales order. Read only; never writes.
 *
 * forOrder(ctx, id) -> {
 *   current_site_id, recommended: {id, site_id, name} | null, reason, as_of, currency, cost_note,
 *   options: [{ site:{id,name}, site_id, site_name, current, feasible, score,
 *     free_stock, to_produce, uom (null when units differ), production_days,
 *     line:{id,name,rated_per_hour}|null, line_name, capacity_days, earliest_ready (YYYY-MM-DD),
 *     estimated_unit_cost (major units, null without inventory.cost.view), cost_visible, currency,
 *     transport_cost (always null: not recorded), transport_note,
 *     blockers:[string], materials:[{item_id,name,uom,need,usable,inbound,requested,short}],
 *     products:[{item_id,name,uom,ordered,free_stock,to_produce,unit_cost}] }] }
 * Hard blockers (no line, no approved recipe, cannot finish by the due date) make an option infeasible;
 * an infeasible option is never recommended whatever its score.
 */
const db = require('./db');
const domain = require('./domain');
const rbac = require('./rbac');
const fx = require('./fx');
const { round3, today, addDays, unitFor } = require('./core');

const HOURS_PER_DAY = 8;
const OPEN_WO = "('planned','released','in_progress')";
const OPEN_ORDER = "('confirmed','allocated','part_dispatched')";
const OPEN_PO = "('draft','pending_approval','approved','part_received')";

const isWorkDay = d => new Date(d + 'T00:00:00Z').getUTCDay() !== 0;
function addWorkDays(date, n) {
  let d = date;
  for (let left = n; left > 0;) {
    d = addDays(d, 1);
    if (isWorkDay(d)) left--;
  }
  return d;
}
function subWorkDays(date, n) {
  let d = date;
  for (let left = n; left > 0;) {
    d = addDays(d, -1);
    if (isWorkDay(d)) left--;
  }
  return d;
}
function workDays(from, to) {
  let n = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) if (isWorkDay(d)) n++;
  return n;
}

function recipeOf(productId, versionId = null) {
  const version = versionId ? db.get('SELECT * FROM recipe_versions WHERE id=? AND product_id=?', versionId, productId) :
    db.get("SELECT * FROM recipe_versions WHERE product_id=? AND kind='standard' AND status='approved'", productId);
  if (!version) return null;
  const lines = db.all(`SELECT b.component_id item_id, b.qty_per_unit, i.name, i.uom, i.kind, i.std_cost, i.lead_days, i.moq, i.supplier_id
    FROM recipe_version_lines b JOIN items i ON i.id=b.component_id WHERE b.recipe_version_id=? ORDER BY b.id`, version.id);
  return { version, lines };
}

/** Material quantities for `qty` units; utilities are not stocked, so they are left out. */
function needsFor(recipe, qty) {
  return recipe.lines.filter(l => l.kind !== 'utility')
    .map(l => ({ ...l, need: round3(l.qty_per_unit * qty * 100 / recipe.version.yield_pct) }));
}

/** Released, unexpired stock not reserved by an open order (optionally ignoring one order's reservations). */
function freeStock(itemId, siteId, exceptOrder = null) {
  const reserved = db.val(`SELECT COALESCE(SUM(a.qty),0) FROM allocations a JOIN lots l ON l.id=a.lot_id JOIN sales_orders s ON s.id=a.sales_order_id
    WHERE l.item_id=? AND l.site_id=? AND l.status='available' AND (l.expires_on IS NULL OR l.expires_on>=?)
    AND s.status IN ${OPEN_ORDER} AND (? IS NULL OR s.id<>?)`, itemId, siteId, today(), exceptOrder, exceptOrder);
  return Math.max(0, round3(domain.onHand(itemId, siteId) - reserved));
}

function stockUnitCost(itemId, siteId) {
  return db.val(`SELECT SUM(unit_cost*qty)/SUM(qty) FROM lots WHERE item_id=? AND site_id=? AND status='available' AND qty>0
    AND (expires_on IS NULL OR expires_on>=?)`, itemId, siteId, today()) ?? db.val('SELECT std_cost FROM items WHERE id=?', itemId) ?? 0;
}

/** Material already needed by open work orders at the plant, optionally ignoring those linked to one order. */
function committed(siteId, exceptOrder = null) {
  const out = new Map();
  const orders = db.all(`SELECT w.* FROM work_orders w WHERE site_id=? AND status IN ${OPEN_WO} AND (? IS NULL OR NOT EXISTS
    (SELECT 1 FROM order_links k WHERE k.entity='work_orders' AND k.entity_id=w.id AND k.sales_order_id=?))`, siteId, exceptOrder, exceptOrder);
  for (const wo of orders) {
    const recipe = wo.recipe_version_id ? { version: db.get('SELECT * FROM recipe_versions WHERE id=?', wo.recipe_version_id),
      lines: db.all(`SELECT b.component_id item_id, b.qty_per_unit, i.kind FROM recipe_version_lines b JOIN items i ON i.id=b.component_id
        WHERE b.recipe_version_id=?`, wo.recipe_version_id) } : recipeOf(wo.product_id);
    if (!recipe) continue;
    for (const n of needsFor(recipe, wo.qty_planned)) out.set(n.item_id, round3((out.get(n.item_id) || 0) + n.need));
  }
  return out;
}

/** Open purchase quantity not yet received, with the latest promised date. */
function inbound(itemId, siteId, exceptOtherOrders = null) {
  const row = db.get(`SELECT COALESCE(SUM(l.qty-l.received_qty),0) qty, MAX(p.expected_date) expected FROM po_lines l JOIN purchase_orders p ON p.id=l.parent_id
    WHERE p.site_id=? AND l.item_id=? AND p.status IN ${OPEN_PO} AND (? IS NULL OR NOT EXISTS
    (SELECT 1 FROM order_links k WHERE k.entity='purchase_orders' AND k.entity_id=p.id AND k.sales_order_id<>?))`, siteId, itemId, exceptOtherOrders, exceptOtherOrders);
  return { qty: round3(row.qty), expected: row.expected };
}

/** Line that finishes `qty` first, after the work already queued on it. `extra` holds days added earlier in the same run. */
/** The line that would make this quantity soonest. `queued` maps line id to open planned quantity. One rule for plant advice and cost estimates. */
function pickLine(lines, queued, qty, from, extra = {}) {
  let best = null;
  for (const line of lines) {
    if (!(line.rated_per_hour > 0)) continue;
    const perDay = line.rated_per_hour * HOURS_PER_DAY;
    const queuedDays = (queued(line.id) || 0) / perDay + (extra[line.id] || 0);
    const needed = qty / perDay;
    const ready = addWorkDays(from, Math.ceil(queuedDays + needed));
    if (!best || ready < best.ready || (ready === best.ready && line.conversion_cost < best.line.conversion_cost)) {
      best = { line, per_day: perDay, queued_days: queuedDays, needed_days: needed, ready };
    }
  }
  return best;
}

function bestLine(siteId, qty, from, extra = {}) {
  return pickLine(db.all('SELECT * FROM production_lines WHERE site_id=? ORDER BY id', siteId),
    id => db.val(`SELECT COALESCE(SUM(qty_planned),0) FROM work_orders WHERE line_id=? AND status IN ${OPEN_WO}`, id), qty, from, extra);
}

function costVisible(ctx, siteId) {
  return rbac.can(ctx.user, 'inventory.cost.view') && domain.covers(ctx.user, 'inventory.cost.view', { site_id: siteId });
}

function evaluate(so, site, remaining, showCost) {
  const date = today();
  const due = so.due_date;
  const isHome = site.id === so.site_id;
  const hard = [];
  const soft = [];
  const extra = {};
  const products = [];
  const needs = new Map();
  let line = null, productionDays = 0, queuedDays = 0, cost = 0, units = 0, startFrom = date;

  for (const r of remaining) {
    const free = Math.min(r.qty, freeStock(r.item_id, site.id, so.id));
    const linked = db.val(`SELECT COALESCE(SUM(w.qty_planned),0) FROM order_links k JOIN work_orders w ON w.id=k.entity_id WHERE k.entity='work_orders'
      AND k.sales_order_id=? AND w.product_id=? AND w.site_id=? AND w.status IN ${OPEN_WO}`, so.id, r.item_id, site.id);
    const toProduce = Math.max(0, round3(r.qty - free - linked));
    const row = { item_id: r.item_id, name: r.name, uom: r.uom, ordered: r.qty, free_stock: free, to_produce: toProduce, unit_cost: null };
    products.push(row);
    units += r.qty;
    cost += free * stockUnitCost(r.item_id, site.id);
    if (!toProduce) continue;
    const recipe = recipeOf(r.item_id, r.recipe_version_id);
    if (!recipe) hard.push(`No approved recipe for ${r.name}`);
    else for (const n of needsFor(recipe, toProduce)) {
      const have = needs.get(n.item_id) || { ...n, need: 0 };
      have.need = round3(have.need + n.need);
      needs.set(n.item_id, have);
    }
    const best = bestLine(site.id, toProduce, date, extra);
    if (!best) hard.push('No production line with a rated speed');
    else {
      extra[best.line.id] = (extra[best.line.id] || 0) + best.needed_days;
      line ||= best.line;
      productionDays += best.needed_days;
      queuedDays = Math.max(queuedDays, best.queued_days);
    }
    if (recipe && best) {
      const material = recipe.lines.reduce((s, l) => s + (l.kind === 'utility' ? 0 : l.qty_per_unit * 100 / recipe.version.yield_pct * l.std_cost), 0);
      row.unit_cost = Math.round(material + best.line.conversion_cost);
      cost += toProduce * row.unit_cost;
    }
  }

  const held = committed(site.id, so.id);
  const materials = [];
  for (const n of needs.values()) {
    const usable = Math.max(0, round3(domain.onHand(n.item_id, site.id) - (held.get(n.item_id) || 0)));
    const inb = inbound(n.item_id, site.id, so.id);
    const requested = isHome ? round3(db.val(`SELECT COALESCE(SUM(qty),0) FROM requests WHERE sales_order_id=? AND site_id=? AND item_id=?
      AND type='material' AND status IN('draft','pending_approval','approved')`, so.id, site.id, n.item_id)) : 0;
    const short = Math.max(0, round3(n.need - usable - inb.qty - requested));
    materials.push({ item_id: n.item_id, name: n.name, uom: n.uom, need: n.need, usable, inbound: inb.qty, requested, short });
    if (n.need > usable) {
      const arrives = short > 0 || !inb.expected ? addDays(date, n.lead_days || 0) : (inb.expected > date ? inb.expected : date);
      if (arrives > startFrom) startFrom = arrives;
    }
    if (short > 0) soft.push(`Short ${short} ${unitFor(n.uom, short)} ${n.name}: new purchase needed`);
  }

  const days = Math.ceil(queuedDays + productionDays);
  const ready = days ? addWorkDays(startFrom, days) : startFrom;
  if (due && ready > due && (productionDays || startFrom > date)) hard.push(`Cannot finish by the due date (earliest ready ${ready})`);
  const uoms = new Set(products.map(p => p.uom));
  return {
    site: { id: site.id, name: site.name }, site_id: site.id, site_name: site.name, current: isHome,
    feasible: hard.length === 0, score: null,
    free_stock: round3(products.reduce((s, p) => s + p.free_stock, 0)), to_produce: round3(products.reduce((s, p) => s + p.to_produce, 0)),
    uom: uoms.size === 1 ? [...uoms][0] : null, production_days: round3(productionDays),
    line: line && { id: line.id, name: line.name, rated_per_hour: line.rated_per_hour }, line_name: line?.name ?? null,
    capacity_days: due ? Math.max(0, round3(workDays(date, due) - queuedDays)) : null, earliest_ready: ready,
    estimated_unit_cost: showCost && units && !products.some(p => p.to_produce && p.unit_cost == null) ? Math.round(cost / units) / 100 : null, cost_visible: showCost, currency: fx.base(),
    transport_cost: null, transport_note: 'Transport cost is not recorded',
    blockers: [...hard, ...soft], materials,
    products: products.map(p => ({ ...p, unit_cost: showCost && p.unit_cost != null ? p.unit_cost / 100 : null })),
    _hard: hard, _short: materials.filter(m => m.short > 0).length
  };
}

function forOrder(ctx, id) {
  const so = db.get('SELECT * FROM sales_orders WHERE id=?', Number(id));
  const home = db.get('SELECT * FROM sites WHERE id=?', so.site_id);
  const org = rbac.scopes(ctx.user, 'sales.sales_orders.view').has('org');
  let sites = db.all('SELECT * FROM sites WHERE country=? ORDER BY id', home.country);
  if (!org) {
    const own = sites.filter(s => s.id === ctx.user.site_id);
    sites = own.length ? own : sites.filter(s => s.id === so.site_id);
  }
  const remaining = db.all(`SELECT l.item_id, i.name, i.uom, MAX(l.recipe_version_id) recipe_version_id, ROUND(SUM(l.qty-l.shipped_qty),3) qty FROM so_lines l JOIN items i ON i.id=l.item_id
    WHERE l.parent_id=? GROUP BY l.item_id HAVING qty>0 ORDER BY l.item_id`, so.id);
  const options = sites.map(s => evaluate(so, s, remaining, costVisible(ctx, s.id)));

  const ok = options.filter(o => o.feasible);
  const first = Math.min(...ok.map(o => Date.parse(o.earliest_ready)));
  const costs = ok.map(o => o.estimated_unit_cost).filter(c => c > 0);
  const minCost = costs.length ? Math.min(...costs) : null;
  for (const o of ok) {
    const late = (Date.parse(o.earliest_ready) - first) / 864e5;
    const premium = minCost && o.estimated_unit_cost != null ? (o.estimated_unit_cost - minCost) / minCost * 100 : 0;
    o.score = Math.max(0, Math.min(100, Math.round(100 - 4 * late - 5 * o._short - 0.3 * premium)));
  }
  options.sort((a, b) => (b.feasible - a.feasible) || ((b.score ?? -1) - (a.score ?? -1)) || (b.current - a.current) || (a.site_id - b.site_id));
  const best = ok.length ? options[0] : null;
  let reason;
  if (!remaining.length) reason = 'Nothing is left to ship on this order.';
  else if (best) {
    reason = `${best.site_name} is recommended: ready ${best.earliest_ready}` + (best.to_produce ? `, ${best.to_produce} to make` : ', covered by stock')
      + (best.estimated_unit_cost != null ? `, estimated unit cost ${best.estimated_unit_cost} ${best.currency}` : '') + '.';
    const out = options.filter(o => !o.feasible).map(o => `${o.site_name}: ${o._hard.join('; ')}`);
    if (out.length) reason += ' Not possible - ' + out.join(' | ') + '.';
  } else reason = 'No plant can fulfil this order on time. ' + options.map(o => `${o.site_name}: ${o._hard.join('; ')}`).join(' | ');
  for (const o of options) {
    delete o._hard;
    delete o._short;
  }
  // What the order needs and what each plant holds of it. Information only: stock is not moved between plants.
  const planning = require('./planning');
  const plan = planning.withOtherPlants(planning.calculate(so), so.site_id);
  const items = [...plan.products.map(p => ({ item_id: p.item_id, name: p.name, uom: p.uom, need: round3(p.ordered - p.shipped), other_plant_qty: p.other_plant_qty, other_plants: p.other_plants })),
    ...plan.materials.map(m => ({ item_id: m.item_id, name: m.name, uom: m.uom, need: m.need, other_plant_qty: m.other_plant_qty, other_plants: m.other_plants }))];
  for (const o of options) o.holds = items.map(i => ({ item_id: i.item_id, name: i.name, uom: i.uom, qty: require('./domain').onHand(i.item_id, o.site_id) }));
  return { current_site_id: so.site_id, recommended: best && { id: best.site_id, site_id: best.site_id, name: best.site_name }, items,
    reason, options, as_of: today(), currency: fx.base(),
    cost_note: options.some(o => o.cost_visible) ? null : 'Unit costs are hidden for your role' };
}

module.exports = { forOrder, pickLine, HOURS_PER_DAY, addWorkDays, subWorkDays, workDays, recipeOf, needsFor, freeStock, committed, inbound, bestLine };
