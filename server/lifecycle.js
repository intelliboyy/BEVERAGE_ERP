'use strict';
// The twelve stages come from stages.js, which reads the records and nobody can skip.
// This module adds what the caller may see and do: records, actions, branches, costs and the headline.
const db = require('./db');
const crud = require('./crud');
const domain = require('./domain');
const rbac = require('./rbac');
const rules = require('./rules');
const costs = require('./costs');
const stages = require('./stages');
const signoff = require('./signoff');
const plantOptions = require('./plant-options');
const { notFound, nowIso, today, round3 } = require('./core');

const ORDER_VIEW = 'sales.sales_orders.view';
// Quality reads the stages, product, quantity and batches of an order it must sign, without prices or costs.
const QUALITY_VIEW = 'quality.orders.view';
const limitedFor = user => !rbac.can(user, ORDER_VIEW) && rbac.can(user, QUALITY_VIEW);
function requireView(user) {
  if (!rbac.can(user, ORDER_VIEW) && !rbac.can(user, QUALITY_VIEW)) rbac.require(user, ORDER_VIEW);
}
const DONE = new Set(['done', 'not_required']);
const EXCEPTION = new Set(['blocked', 'failed', 'on_hold']);
const ACTIVE_WORK = new Set(['planned', 'released', 'in_progress']);
const LOCKED_SHIPPING = ['allocate', 'dispatch', 'close_short'];
const OPEN_ORDERS = new Set(['confirmed', 'allocated', 'part_dispatched']);
const OPEN_PO = new Set(['draft', 'pending_approval', 'approved', 'part_received']);
const OPEN_REQUEST = new Set(['draft', 'pending_approval', 'approved']);
const KEYS = stages.KEYS;
const DEPARTMENT = { order: 'Sales', recommendation: 'System', assignment: 'Sales', materials: 'Inventory', budget: 'Finance', purchasing: 'Procurement',
  incoming: 'Quality', production: 'Production', laboratory: 'Quality', dispatch: 'Logistics', billing: 'Finance', review: 'Finance' };
const ENTITIES = { order: ['sales_orders'], recommendation: ['sales_orders'], assignment: ['sales_orders'], materials: ['lots'], budget: ['requests'],
  purchasing: ['requests', 'purchase_orders'], incoming: ['inspections', 'lots'], production: ['work_orders'], laboratory: ['inspections'],
  dispatch: ['dispatches'], billing: ['invoices', 'payments', 'supplier_bills'], review: ['sales_orders'] };
const STATIONS = stages.STAGES.map(({ key, label }) => ({ key, label, department: DEPARTMENT[key], entities: ENTITIES[key] }));
const RESOURCES = ['sales_orders', 'requests', 'purchase_orders', 'supplier_bills', 'work_orders',
  'lots', 'inspections', 'dispatches', 'invoices', 'payments', 'expenses'];
const PREVIEW = new Set(['application/pdf', 'image/png', 'image/jpeg', 'text/plain']);
const RECIPE_VIEW = 'production.recipes.view';
const group = (rows, key) => {
  const out = new Map();
  for (const row of rows) {
    const k = key(row);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(row);
  }
  return out;
};
const index = (rows, key = row => row.id) => new Map(rows.map(row => [key(row), row]));
const by = (rows, field) => group(rows, row => row[field]);
const rowsFor = (map, key) => map.get(key) || [];
const sum = (rows, value) => round3(rows.reduce((n, row) => n + value(row), 0));
const add = (map, key, qty) => map.set(key, round3((map.get(key) || 0) + qty));
const pair = (a, b) => a + ':' + b;
const recordKey = row => pair(row.entity, row.entity_id);
const earliest = dates => dates.filter(Boolean).sort()[0] || null;
const latest = dates => dates.filter(Boolean).sort().at(-1) || null;
const percent = (n, d) => d > 0 ? Math.min(100, Math.round(100 * n / d)) : null;
const days = (date, now) => date ? Math.round((Date.parse(date) - Date.parse(now)) / 86400000) : null;
const title = (entity, row) => row.number || row.code || (entity === 'inspections' ? 'Inspection' : 'Record');
const href = (entity, id) => `#/r/${entity}/${id}`;

function permissionScope(user, res, action) {
  const scope = rbac.scopeWhere(user, `${res.perm}.${action}`, res.shape);
  if (res.where) scope.sql = `(${scope.sql}) AND (${res.where(user)})`;
  return scope;
}

// Project record view and action scopes in the same statements that load the rows.
// Detail takes its action metadata directly from CRUD. The two sales predicates
// that query the database are evaluated against the loaded links and reservations
// on the network path.
function resourceRows(ctx, entity) {
  const res = crud.resource(entity);
  const columns = new Map([['view', permissionScope(ctx.user, res, 'view')]]);
  for (const action of res.actions) {
    const permission = action.permission;
    if (columns.has(permission)) continue;
    if (!permission.includes('.') || permission.startsWith(res.perm + '.')) {
      columns.set(permission, permissionScope(ctx.user, res, permission.split('.').at(-1)));
    } else {
      const scopes = rbac.scopes(ctx.user, permission);
      columns.set(permission, scopes.has('org') ? { sql: '1', params: [] } :
        scopes.has('site') && ctx.user.site_id ? { sql: 't.site_id = ?', params: [ctx.user.site_id] } : { sql: '0', params: [] });
    }
  }
  const keys = [...columns.keys()];
  const data = db.all(`SELECT t.*, ${[...columns.values()].map(({ sql }, i) => `(${sql}) AS scope_${i}`).join(', ')}
    FROM ${res.table} t ORDER BY t.id`, ...[...columns.values()].flatMap(c => c.params));
  for (const row of data) {
    row.access = Object.fromEntries(keys.map((key, i) => [key, !!row['scope_' + i]]));
  }
  return data;
}

function snapshot(ctx, id) {
  const date = today();
  const users = index(db.all('SELECT id, name, manager_id FROM users'));
  const roles = index(db.all(`SELECT r.key,r.approval_limit,MAX(CASE WHEN p.scope='org' THEN 1 ELSE 0 END) org
    FROM roles r LEFT JOIN role_permissions p ON p.role_id=r.id GROUP BY r.id`), r => r.key);
  const tables = {};
  for (const entity of RESOURCES) {
    // Retain the other orders for shared stock reservation math.
    tables[entity] = resourceRows(ctx, entity);
  }
  const sites = index(db.all('SELECT id,name,currency,city,state,country FROM sites'));
  const customers = index(db.all('SELECT id,name,city,state,country FROM customers'));
  const items = index(db.all('SELECT id,name,uom,kind FROM items'));
  const links = db.all('SELECT * FROM order_links ORDER BY id');
  const recipes = db.all('SELECT * FROM recipe_versions ORDER BY version_no DESC, id DESC');
  const recipeLines = by(db.all('SELECT * FROM recipe_version_lines ORDER BY id'), 'recipe_version_id');
  const allocations = db.all('SELECT * FROM allocations ORDER BY id');
  const poLines = by(db.all('SELECT * FROM po_lines'), 'parent_id');
  const dispatchLines = by(db.all('SELECT id,dispatch_id,so_line_id,lot_id,qty FROM dispatch_lines ORDER BY id'), 'dispatch_id');
  const approvals = group(db.all('SELECT * FROM approvals ORDER BY id'), recordKey);
  const quotes = new Set(db.all('SELECT DISTINCT request_id FROM request_quotes').map(q => q.request_id));
  const stopped = new Set(db.all('SELECT DISTINCT line_id FROM line_stops WHERE resumed_at IS NULL').map(s => s.line_id));
  const editedReadings = new Set(ctx.user.roles.some(r => r.key === 'managing_director') ? db.all(`
    SELECT DISTINCT a.entity_id FROM audit_log a, json_each(a.detail,'$.changed') f
    WHERE a.entity='inspections' AND a.action='edit' AND a.user_id=?
    AND f.value IN('brix','co2','ph','fill_ml','micro')`, ctx.user.id).map(a => a.entity_id) : []);
  const orderRows = index(tables.sales_orders);
  const lots = index(tables.lots);
  const usable = new Map();
  const reserved = new Map();
  const isUsable = lot => lot?.status === 'available' && (!lot.expires_on || lot.expires_on >= date);
  for (const lot of lots.values()) if (isUsable(lot)) add(usable, pair(lot.site_id, lot.item_id), lot.qty);
  for (const a of allocations) {
    const lot = lots.get(a.lot_id);
    if (isUsable(lot) && OPEN_ORDERS.has(orderRows.get(a.sales_order_id)?.status)) add(reserved, pair(lot.site_id, lot.item_id), a.qty);
  }
  const approved = index(recipes.filter(r => r.status === 'approved' && r.kind === 'standard').reverse(), r => r.product_id);
  const recipeById = index(recipes);
  const versions = by(recipes, 'product_id');
  const workBySite = by(tables.work_orders.filter(w => ACTIVE_WORK.has(w.status)), 'site_id');
  const workByLot = index(tables.work_orders.filter(w => w.lot_id), w => w.lot_id);
  const linksByEntity = group(links, recordKey);
  const workDemand = new Map();
  const components = (version, qty) => rowsFor(recipeLines, version?.id)
    .filter(l => items.get(l.component_id)?.kind !== 'utility')
    .map(l => ({ id: l.component_id, qty: round3(l.qty_per_unit * qty * 100 / version.yield_pct) }));
  for (const [site, work] of workBySite) {
    const demand = new Map();
    for (const w of work) {
      const parts = components(recipeById.get(w.recipe_version_id) || approved.get(w.product_id), w.qty_planned);
      workDemand.set(w.id, parts);
      for (const c of parts) add(demand, c.id, c.qty);
    }
    workDemand.set('site:' + site, demand);
  }
  const inbound = new Map();
  const foreignInbound = new Map();
  for (const po of tables.purchase_orders.filter(p => OPEN_PO.has(p.status))) {
    const owners = new Set(rowsFor(linksByEntity, pair('purchase_orders', po.id)).map(l => l.sales_order_id));
    for (const l of rowsFor(poLines, po.id)) {
      const key = pair(po.site_id, l.item_id);
      const qty = Math.max(0, round3(l.qty - l.received_qty));
      if (!owners.size) add(inbound, key, qty);
      if (owners.size === 1) add(foreignInbound, pair([...owners][0], key), qty);
    }
  }
  // Material that arrived but waits for inspection is on its way into stock, so a shortage must not reappear while it waits.
  const receipts = new Map(db.all("SELECT DISTINCT lot_id, ref_id po_id FROM stock_moves WHERE ref_type='purchase_orders' AND reason='receipt'").map(r => [r.lot_id, r.po_id]));
  for (const lot of lots.values()) {
    if (lot.status !== 'quarantine' || !receipts.has(lot.id)) continue;
    const owners = new Set(rowsFor(linksByEntity, pair('purchase_orders', receipts.get(lot.id))).map(l => l.sales_order_id));
    const key = pair(lot.site_id, lot.item_id);
    if (!owners.size) add(inbound, key, lot.qty);
    if (owners.size === 1) add(foreignInbound, pair([...owners][0], key), lot.qty);
  }
  // On detail, retain only the order's line rows. Network reads that table once.
  const lines = by(id == null ? db.all('SELECT * FROM so_lines ORDER BY id') :
    db.all('SELECT * FROM so_lines WHERE parent_id=? ORDER BY id', id), 'parent_id');
  const filters = table => by(tables[table], 'sales_order_id');
  const limited = limitedFor(ctx.user);
  if (limited) for (const row of tables.sales_orders) row.access.view = true;
  return {
    limited, date, users, roles, sites, customers, items, orderRows, lots, usable, reserved, isUsable, lines, recipeById, versions, approved, components,
    workDemand, workByLot, inbound, foreignInbound, quotes, stopped, editedReadings, approvals, dispatchLines, poLines, allocations: by(allocations, 'sales_order_id'),
    links: by(links, 'sales_order_id'), requests: filters('requests'), dispatches: filters('dispatches'), invoices: filters('invoices'),
    payments: by(tables.payments, 'invoice_id'), bills: by(tables.supplier_bills, 'purchase_order_id'),
    inspections: by(tables.inspections.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id), 'lot_id'),
    records: Object.fromEntries(RESOURCES.map(entity => [entity, index(tables[entity])]))
  };
}

function gather(s, so) {
  const links = rowsFor(s.links, so.id);
  const linked = entity => links.filter(l => l.entity === entity).map(l => s.records[entity].get(l.entity_id)).filter(Boolean);
  const combine = (...groups) => [...index(groups.flat()).values()];
  const requests = combine(rowsFor(s.requests, so.id), linked('requests'));
  const purchases = combine(linked('purchase_orders'), requests.map(r => s.records.purchase_orders.get(r.po_id)).filter(Boolean));
  const dispatches = rowsFor(s.dispatches, so.id);
  const shipments = dispatches.flatMap(d => rowsFor(s.dispatchLines, d.id));
  const invoice = rowsFor(s.invoices, so.id).find(i => i.status !== 'cancelled');
  const payments = invoice ? rowsFor(s.payments, invoice.id) : [];
  const bills = purchases.flatMap(p => rowsFor(s.bills, p.id));
  const freight = dispatches.map(d => s.records.expenses.get(d.freight_expense_id)).filter(Boolean);
  const explicitWork = linked('work_orders');
  return { links, requests, purchases, dispatches, shipments, invoice, payments, bills, freight, explicitWork };
}

function stock(s, so, g, reservations) {
  const assigned = new Map();
  const held = new Map();
  const delivered = new Map();
  for (const a of reservations) {
    const lot = s.lots.get(a.lot_id);
    if (!lot) continue;
    add(assigned, lot.item_id, a.qty);
    if (s.isUsable(lot)) add(held, lot.item_id, a.qty);
  }
  for (const d of g.dispatches.filter(d => d.status === 'delivered')) {
    for (const l of rowsFor(s.dispatchLines, d.id)) add(delivered, l.so_line_id, l.qty);
  }
  const relevant = [...new Set([...reservations, ...g.shipments].map(l => l.lot_id))];
  const work = [...index([...g.explicitWork, ...relevant.map(id => s.workByLot.get(id)).filter(Boolean)]).values()];
  const batches = new Set([...relevant, ...work.map(w => w.lot_id).filter(Boolean)]);
  const lots = [...batches].map(id => s.lots.get(id)).filter(Boolean);
  const rawLines = rowsFor(s.lines, so.id);
  const lines = rawLines.map(l => {
    const item = s.items.get(l.item_id);
    const reserved = Math.min(assigned.get(l.item_id) || 0, Math.max(0, round3(l.qty - l.shipped_qty)));
    assigned.set(l.item_id, round3((assigned.get(l.item_id) || 0) - reserved));
    return { item_id: l.item_id, item: item?.name || 'Item', uom: item?.uom || null, qty: l.qty, reserved, shipped: l.shipped_qty, delivered: delivered.get(l.id) || 0 };
  });
  const products = [...by(rawLines, 'item_id')].map(([id, rows]) => {
    const key = pair(so.site_id, id);
    const remaining = sum(rows, l => l.qty - l.shipped_qty);
    const reserved = Math.min(held.get(id) || 0, remaining);
    const free = Math.max(0, round3((s.usable.get(key) || 0) - (s.reserved.get(key) || 0)));
    const unreleased = sum(lots.filter(l => l.item_id === id && l.site_id === so.site_id &&
      l.status !== 'available' && g.explicitWork.some(w => w.lot_id === l.id)), l => l.qty);
    const need = ['dispatched', 'cancelled'].includes(so.status) ? 0 : Math.max(0, round3(remaining - reserved - free - unreleased));
    const planned = sum(work.filter(w => w.product_id === id && w.site_id === so.site_id && ACTIVE_WORK.has(w.status)), w => w.qty_planned);
    return { id, reserved, free, need, toPlan: Math.max(0, round3(need - planned)), recipe: rows.find(l => l.recipe_version_id)?.recipe_version_id || null };
  });
  const demand = new Map();
  const ownDemand = new Map();
  for (const p of products) {
    for (const c of s.components(s.recipeById.get(p.recipe) || s.approved.get(p.id), p.toPlan)) add(demand, c.id, c.qty);
  }
  for (const w of work.filter(w => w.site_id === so.site_id)) {
    for (const c of s.workDemand.get(w.id) || []) {
      add(ownDemand, c.id, c.qty);
      add(demand, c.id, c.qty);
    }
  }
  const otherDemand = s.workDemand.get('site:' + so.site_id);
  const requested = new Map();
  for (const r of g.requests.filter(r => r.site_id === so.site_id && r.type === 'material' && OPEN_REQUEST.has(r.status))) add(requested, r.item_id, r.qty);
  const shortages = [];
  for (const [id, need] of demand) {
    const key = pair(so.site_id, id);
    const reservedElsewhere = (otherDemand?.get(id) || 0) - (ownDemand.get(id) || 0);
    const usable = Math.max(0, (s.usable.get(key) || 0) - reservedElsewhere);
    const inbound = (s.inbound.get(key) || 0) + (s.foreignInbound.get(pair(so.id, key)) || 0);
    const short = Math.max(0, round3(need - usable - inbound - (requested.get(id) || 0)));
    if (short > 0) shortages.push({ id, qty: short, name: s.items.get(id).name });
  }
  return { lines, products, shortages, work, lots };
}

const refs = (entity, rows) => rows.filter(Boolean).map(row => ({ entity, row }));
const settled = i => !!i && i.paid >= i.total;
const create = (entity, label, prefill) => ({ entity, label, kind: 'create', prefill });

function approvalActions(ctx, s, entity, row, detail) {
  const steps = rowsFor(s.approvals, pair(entity, row.id));
  const user = ctx.user;
  const director = user.roles.some(r => r.key === 'managing_director');
  const mayDecide = a => {
    if (a.status !== 'pending') return false;
    if (detail) return !domain.whyNotDecide(user, a);
    if (a.requested_by === user.id || row.created_by === user.id) return false;
    if (director) return true;
    const role = s.roles.get(a.role);
    if (a.role === 'manager') {
      const manager = s.users.get(row.created_by)?.manager_id;
      if (manager ? manager !== user.id && user.level !== 1 : !domain.covers(user, 'hr.leave.approve', row)) return false;
    } else if (!user.roles.some(r => r.key === a.role) || (!role?.org && !rbac.atSite(user, row.site_id))) return false;
    if (steps.some(a => a.status === 'approved' && a.decided_by === user.id)) return false;
    return !rules.DEFAULTS[a.kind]?.money || !!a.next_role || a.role === 'manager' || !(a.amount > role?.approval_limit);
  };
  return steps.filter(mayDecide).flatMap(a => {
    const decisions = entity === 'requests' && a.role === 'procurement_manager' && !s.quotes.has(row.id) ? ['reject'] : ['approve', 'reject'];
    return decisions.map(key => ({ kind: 'approval', key, label: key === 'approve' ? 'Approve' : 'Reject', approval_id: a.id }));
  });
}

function permissions(ctx, s, so, detail, reservations, g) {
  const scoped = (permission, row, shape = { site: 'site_id' }) => {
    const user = ctx.user;
    const scopes = rbac.scopes(user, permission);
    const owner = shape.owner && row[shape.owner.split('.').at(-1)];
    return scopes.has('org') || (scopes.size > 0 && shape.shared) ||
      (scopes.has('site') && !!shape.site && row.site_id === user.site_id) ||
      (owner != null && ((scopes.has('self') && owner === user.id) ||
        (scopes.has('team') && (owner === user.id || s.users.get(owner)?.manager_id === user.id))));
  };
  const recipeView = scoped(RECIPE_VIEW, so);
  const canView = ({ entity, row }) => entity === 'recipe_versions' ? recipeView : row.access.view;
  const canCreate = (entity, row = so) => {
    const res = crud.resource(entity);
    return res.ops.includes('create') && scoped(res.perm + '.create', { ...row, created_by: ctx.user.id }, res.shape);
  };
  const usesOwnReadings = row => ctx.user.roles.some(r => r.key === 'managing_director') &&
    (row.inspector_id === ctx.user.id || s.editedReadings.has(row.id));
  const actions = ({ entity, row }) => {
    if (entity === 'recipe_versions' || !canView({ entity, row }) || (s.limited && entity === 'sales_orders')) return [];
    const res = crud.resource(entity);
    const allowed = detail ? crud.detail(ctx, entity, row.id).actions : res.actions.filter(a => {
      if (!row.access[a.permission] || (a.allow && !a.allow(ctx, row))) return false;
      if (entity === 'sales_orders' && a.key === 'set_plant') {
        return ['draft', 'confirmed'].includes(row.status) && !reservations.length && !g.links.some(l => l.entity === 'work_orders');
      }
      if (entity === 'sales_orders' && a.key === 'dispatch') return reservations.length > 0 && OPEN_ORDERS.has(row.status);
      return a.when(row);
    });
    const current = allowed.filter(a => {
      if (entity !== 'inspections' || !['release', 'reject'].includes(a.key)) return true;
      if (rowsFor(s.inspections, row.lot_id)[0]?.id !== row.id) return false;
      if (a.key === 'reject') return s.lots.get(row.lot_id)?.status !== 'blocked';
      return s.lots.get(row.lot_id)?.status === 'quarantine' && !usesOwnReadings(row);
    });
    return [...current, ...approvalActions(ctx, s, entity, row, detail)];
  };
  const viewStation = (entities, items) => {
    const relevant = items.filter(ref => entities.includes(ref.entity));
    if (relevant.length) return relevant.some(canView);
    return entities.some(entity => {
      if (entity === 'recipe_versions') return recipeView;
      const res = crud.resource(entity);
      return scoped(res.perm + '.view', so, res.shape);
    });
  };
  return { canView, canCreate, actions, viewStation, scoped };
}

function chronology(audit, entity, row, ...actions) {
  return latest(rowsFor(audit, pair(entity, row.id)).filter(a => actions.includes(a.action)).map(a => a.at));
}

/** What the order needs, from the records already loaded. The stages and the lists share this, so a list never reads the database once per order. */
function stockOf(s, so) {
  s.stocks ||= new Map();
  if (!s.stocks.has(so.id)) {
    const reservations = rowsFor(s.allocations, so.id);
    const g = gather(s, so);
    s.stocks.set(so.id, { reservations, g, ...stock(s, so, g, reservations) });
  }
  return s.stocks.get(so.id);
}

function orderModel(ctx, s, so, detail, d) {
  const { reservations, g, lines, products, work, lots, shortages: short } = stockOf(s, so);
  const inspections = lots.flatMap(l => rowsFor(s.inspections, l.id));
  const receiptLots = [...new Map(d.facts.pos.flatMap(po => po.lots.map(l => [l.id, s.lots.get(l.id)])).filter(([, l]) => l)).values()];
  const receiptInspections = receiptLots.flatMap(l => rowsFor(s.inspections, l.id));
  const all = [
    ...refs('sales_orders', [so]), ...refs('lots', [...lots, ...receiptLots]), ...refs('inspections', [...inspections, ...receiptInspections]),
    ...refs('work_orders', work), ...refs('requests', g.requests), ...refs('purchase_orders', g.purchases), ...refs('supplier_bills', g.bills),
    ...refs('dispatches', g.dispatches), ...refs('expenses', g.freight), ...refs('invoices', [g.invoice]), ...refs('payments', g.payments)
  ];
  const parents = JSON.stringify(all.map(r => [r.entity, r.row.id]));
  const parentMatch = `JOIN json_each(?) p ON json_extract(p.value,'$[0]')=a.entity AND json_extract(p.value,'$[1]')=a.entity_id`;
  const audit = detail ? group(db.all(`SELECT a.* FROM audit_log a ${parentMatch} ORDER BY a.id`, parents), recordKey) : new Map();
  const p = permissions(ctx, s, so, detail, reservations, g);
  const actionsByRecord = new Map();
  const actions = ref => {
    const key = pair(ref.entity, ref.row.id);
    if (!actionsByRecord.has(key)) actionsByRecord.set(key, p.actions(ref));
    return actionsByRecord.get(key);
  };
  const cancelled = so.status === 'cancelled';
  const shipped = sum(lines, l => l.shipped);
  const ordered = sum(lines, l => l.qty);
  const invoice = g.invoice;
  const paid = settled(invoice);
  const state = key => d.stages[KEYS.indexOf(key)];
  const finished = key => DONE.has(state(key).state);
  const labState = lot => {
    const latestInspection = rowsFor(s.inspections, lot.id)[0];
    if (latestInspection?.result === 'fail') return 'failed';
    if (lot.status === 'blocked') return 'blocked';
    if (lot.status === 'available') return 'done';
    return latestInspection ? 'in_progress' : 'not_started';
  };
  const date = (entity, row, ...events) => chronology(audit, entity, row, ...events);
  const may = permission => rbac.can(ctx.user, permission) && domain.covers(ctx.user, permission, so);
  const order = (label, action, prefill) => ({ label, kind: 'action', entity: 'orders', id: so.id, action, ...(prefill ? { prefill } : {}) });
  const inspectionCreates = list => list.flatMap(l => {
    if (l.status !== 'quarantine') return [];
    const reading = rowsFor(s.inspections, l.id)[0];
    if ((!reading || reading.result === 'fail') && p.canCreate('inspections', l)) return [create('inspections', 'Record inspection', { lot_id: l.id, site_id: l.site_id })];
    if (reading?.result === 'pending' && reading.access.view && p.scoped('quality.inspections.edit', reading)) {
      return [{ label: 'Complete inspection', kind: 'link', entity: 'inspections', id: reading.id, href: href('inspections', reading.id) }];
    }
    return [];
  });
  const billCreates = g.purchases.filter(po => po.access.view && po.received_value > sum(g.bills.filter(b => b.purchase_order_id === po.id && b.status === 'matched'), b => b.amount) &&
    p.canCreate('supplier_bills', po)).map(po => create('supplier_bills', 'Record supplier bill', { purchase_order_id: po.id }));
  const material = g.requests.filter(r => r.type === 'material');
  const pendingBudget = material.filter(r => rowsFor(s.approvals, pair('requests', r.id)).some(a => a.status === 'pending'));
  const canDecide = pendingBudget.length > 0 && pendingBudget.every(r => approvalActions(ctx, s, 'requests', r, detail).some(a => a.key === 'approve'));
  const shortages = () => short;
  const live = !cancelled && so.status !== 'draft';
  const unlocked = key => state(key).look !== 'locked';
  // The owner of a stage with no real work signs it. Whoever created the order cannot.
  const signAction = key => {
    const sign = state(key).signoff;
    const permission = signoff.PERMISSION[key];
    if (!sign || sign.result === 'pass' || !live || !unlocked(key) || so.created_by === ctx.user.id || !may(permission)) return [];
    return [order(sign.label, 'signoff', { stage: key })];
  };
  const orderActions = {
    materials: live && !finished('materials') && !state('materials').lock && may('inventory.lots.edit') ? [order('Count the stock', 'stock-check')] : [],
    budget: [
      ...(live && finished('materials') && (!material.length || material.every(r => r.status === 'rejected')) && may('operations.requests.material') && shortages().length ? [order('Prepare purchase requests', 'requisitions')] : []),
      ...(material.some(r => r.status === 'draft') && may('operations.requests.material') ? [order('Send the budget to Finance', 'budget/submit')] : []),
      ...(canDecide ? [order('Approve the budget', 'budget/decide', { decision: 'approved' }), order('Reject the budget', 'budget/decide', { decision: 'rejected' })] : [])
    ],
    purchasing: material.some(r => r.status === 'approved' && !r.po_id) && may('procurement.purchase_orders.order') ? [order('Place the purchase orders', 'purchase-orders')] : [],
    dispatch: live && unlocked('dispatch') ? require('./freight').nextStep(ctx, so, rowsFor(s.freight ??= Map.groupBy(
      db.all("SELECT * FROM freight_estimates WHERE status IN ('draft','pending_approval')"), e => e.sales_order_id), so.id)) : [],
    production: live && unlocked('production') && p.canCreate('work_orders') ? products.filter(q => q.toPlan > 0).map(q => create('work_orders', 'Create work order',
      { sales_order_id: so.id, site_id: so.site_id, product_id: q.id, qty_planned: q.toPlan })) : []
  };
  for (const key of Object.keys(signoff.PERMISSION)) orderActions[key] = [...signAction(key), ...(orderActions[key] || [])];
  const orderRefs = refs('sales_orders', [so]);
  const bought = g.requests.filter(r => ['approved', 'ordered', 'fulfilled'].includes(r.status));
  const unbilled = sum(g.dispatches.filter(dp => !dp.invoice_id), dp => sum(rowsFor(s.dispatchLines, dp.id), l => l.qty));
  const batchLots = lots.filter(l => !receiptLots.some(r => r.id === l.id));
  const specs = {
    order: { records: orderRefs, keys: ['cancel'] },
    recommendation: { records: [], keys: [] },
    assignment: { records: orderRefs, keys: so.status === 'draft' ? ['assign'] : ['set_plant'] },
    materials: { records: [], keys: [] },
    budget: { records: refs('requests', material), keys: [] },
    purchasing: { records: [...refs('requests', bought), ...refs('purchase_orders', g.purchases)], keys: ['receive', 'approve', 'reject', 'allocate', 'accept', 'decline'] },
    incoming: { records: [...refs('lots', receiptLots), ...refs('inspections', receiptInspections)], keys: ['release', 'reject', 'unblock'], creates: inspectionCreates(receiptLots) },
    production: { records: refs('work_orders', work), keys: ['release', 'start', 'complete'],
      progress: percent(sum(work.filter(w => w.status !== 'cancelled'), w => w.qty_good), sum(work.filter(w => w.status !== 'cancelled'), w => w.qty_planned)) },
    laboratory: { records: [...refs('inspections', inspections), ...refs('lots', batchLots.filter(l => l.status === 'blocked'))], keys: ['release', 'reject', 'unblock'], creates: inspectionCreates(batchLots) },
    dispatch: { records: [...refs('dispatches', g.dispatches), ...orderRefs, ...refs('expenses', g.freight)], keys: ['allocate', 'dispatch', 'close_short', 'deliver', 'freight', 'approve', 'reject'], always: true,
      progress: percent(shipped, ordered) },
    billing: { records: [...refs('invoices', [invoice]), ...refs('payments', g.payments), ...refs('supplier_bills', g.bills), ...refs('purchase_orders', g.purchases)], keys: ['receipt', 'pay'], creates: billCreates, always: true,
      progress: invoice ? percent(invoice.paid, invoice.total) : null },
    review: { records: orderRefs, keys: ['settle'] }
  };
  const visibleParents = all.filter(p.canView);
  const record = ref => {
    const { entity, row } = ref;
    const item = s.items.get(row.item_id || row.product_id);
    const quantity = entity === 'dispatches' ? sum(rowsFor(s.dispatchLines, row.id), l => l.qty) :
      entity === 'work_orders' ? (row.status === 'completed' ? row.qty_good : row.qty_planned) : row.qty;
    return {
      entity, id: row.id, label: title(entity, row),
      status: entity === 'dispatches' && !row.invoice_id ? 'unbilled' : row.status || row.result || null,
      date: row.date || row.planned_date || row.made_on || row.effective_from || row.created_at || null,
      qty: quantity ?? null, uom: item?.uom || null, amount: s.limited || (row.total ?? row.amount) == null ? null : (row.total ?? row.amount) / 100,
      href: href(entity, row.id), actions: actions(ref)
    };
  };
  // One station-like step: what the caller sees and may do there. Branch stops use this directly; the twelve stages add the derived words.
  function station(meta, spec) {
    const { key, label, department, entities } = meta;
    const { records = [], keys, expected } = spec;
    const visible = s.limited || p.viewStation(entities, records);
    let { state: current } = spec;
    if (!DONE.has(current) && !EXCEPTION.has(current) && current !== 'awaiting_approval' && current !== 'delayed' && expected && expected < s.date) current = 'delayed';
    if (!visible) return { key, label, state: current, visible };
    const permitted = records.filter(p.canView);
    const hiddenSource = !s.limited && permitted.length !== records.length;
    const next = cancelled || spec.locked ? [] : [
      ...(spec.first || []),
      ...permitted.flatMap(ref => actions(ref).filter(a => !keys || keys.includes(a.key)).map(a => ({
        label: a.label, kind: 'action', entity: a.kind === 'approval' ? 'approvals' : ref.entity,
        id: a.approval_id ?? ref.row.id, action: a.key
      }))),
      ...(spec.creates || [])
    ];
    return {
      key, label, state: current, visible, percent: current === 'done' ? 100 : current === 'not_required' || hiddenSource ? null : spec.progress ?? null,
      owner: { department, person: hiddenSource ? null : spec.person || null },
      started_on: hiddenSource ? null : spec.started || null, expected_on: hiddenSource ? null : expected || null,
      completed_on: current === 'done' && !hiddenSource ? spec.completed || null : null,
      blocker: spec.blocker || (current === 'delayed' ? 'Expected date has passed' : null), summary: spec.summary || label,
      cost: null, records: detail ? permitted.map(ref => { const row = record(ref); return spec.hide ? { ...row, actions: row.actions.filter(a => !spec.hide.includes(a.key)) } : row; }) : [], next
    };
  }
  const shipping = state('dispatch').look === 'locked';
  const built = STATIONS.map(meta => {
    const derived = state(meta.key);
    // While the laboratory has not signed, allocating and shipping are offered nowhere on the order (payments and deliveries stay open).
    const base = specs[meta.key];
    const spec = shipping ? { ...base, hide: LOCKED_SHIPPING, keys: base.keys?.filter(k => !LOCKED_SHIPPING.includes(k)) } : base;
    const first = orderActions[meta.key] || [];
    const locked = derived.look === 'locked' && !spec.always;
    const quiet = s.limited && derived.money;
    const sentence = quiet ? `${derived.label}: handled by ${derived.holder?.role || 'Finance'}.` : derived.sentence;
    const out = station(meta, { ...spec, state: derived.state, expected: derived.expected, completed: derived.completed, started: derived.since, blocker: derived.blocker, person: derived.holder?.name,
      first, locked, summary: sentence });
    return { ...out, look: derived.look, locked_by: derived.look === 'locked' ? derived.locked_by : null,
      sentence: out.visible ? sentence : null, holder: out.visible ? derived.holder : null, since: out.visible ? derived.since : null,
      signoff: out.visible ? derived.signoff || null : null };
  });
  return { g, work, lots, labState, invoice, paid, lines, p, audit, visibleParents, stations: built, station, date, unbilled, material, receiptLots };
}

// Quantity of each finished batch that belongs to this order: its reservations and
// dispatch lines, else the quantity recorded on the order link. Null when unknown.
function supply(s, so, m) {
  const mine = rowsFor(s.allocations, so.id);
  return m.work.filter(w => w.status === 'completed' && w.lot_id && s.lots.get(w.lot_id)).map(w => {
    const lot = s.lots.get(w.lot_id);
    const item = s.items.get(w.product_id);
    const held = round3(sum(mine.filter(a => a.lot_id === lot.id), a => a.qty) + sum(m.g.shipments.filter(l => l.lot_id === lot.id), l => l.qty));
    const linked = m.g.links.find(l => l.entity === 'work_orders' && l.entity_id === w.id && l.qty != null)?.qty;
    return { work_order: w.id, lot: lot.code, item: item?.name || 'Item', uom: item?.uom || null, status: lot.status,
      batch_qty: w.qty_good, qty: held > 0 ? held : linked ?? null };
  });
}

function branches(s, m) {
  const { g, p } = m;
  const make = (kind, row, entity, from, to, stops) => {
    if (!p.canView({ entity, row })) return null;
    const first = stops.find(stop => EXCEPTION.has(stop.state)) || stops.find(stop => !DONE.has(stop.state));
    return { key: kind + '-' + row.id, kind, label: title(entity, row), from, to, state: first?.state || 'done', stops };
  };
  const stop = (key, label, department, entities, state, records, dates = {}, keys = []) =>
    m.station({ key, label, department, entities }, { state, records, keys, ...dates });
  const purchase = g.purchases.map(po => {
    const request = g.requests.filter(r => r.po_id === po.id);
    const purchase = refs('purchase_orders', [po]);
    const requestRecords = refs('requests', request);
    const received = po.status === 'received';
    const ordering = ['approved', 'part_received', 'received'].includes(po.status);
    const pending = po.status === 'pending_approval' || request.some(r => r.status === 'pending_approval');
    return make('purchase', po, 'purchase_orders', 'purchasing', 'incoming', [
      stop('request', 'Requested', 'Procurement', ['requests'], request.length ? 'done' : 'not_required', requestRecords,
        { expected: earliest(request.map(r => r.needed_by)) }, ['submit', 'quote', 'order', 'approve', 'reject']),
      stop('approval', 'Approval', 'Procurement', ['requests', 'purchase_orders'], pending ? 'awaiting_approval' :
        po.status === 'rejected' ? 'failed' : ordering ? 'done' : 'not_started', [...requestRecords, ...purchase],
      { started: po.date, completed: m.date('purchase_orders', po, 'approved') }, ['submit', 'approve', 'reject']),
      stop('ordered', 'Ordered', 'Procurement', ['purchase_orders'], po.allocation === 'rejected' ? 'on_hold' :
        ordering ? 'done' : po.status === 'cancelled' ? 'not_required' : 'not_started', purchase,
      { started: po.date, completed: m.date('purchase_orders', po, 'approved') }, ['allocate', 'accept', 'decline']),
      stop('received', 'Received', 'Procurement', ['purchase_orders'], received ? 'done' : po.status === 'part_received' ? 'in_progress' :
        po.status === 'cancelled' ? 'not_required' : 'not_started', purchase, { expected: po.expected_date,
        completed: m.date('purchase_orders', po, 'receive'), progress: percent(sum(rowsFor(s.poLines, po.id), l => l.received_qty), sum(rowsFor(s.poLines, po.id), l => l.qty)) }, ['receive'])
    ]);
  });
  const production = m.work.map(w => {
    const work = refs('work_orders', [w]);
    const lot = s.lots.get(w.lot_id);
    const reading = refs('inspections', rowsFor(s.inspections, lot?.id));
    const complete = w.status === 'completed';
    const running = w.status === 'in_progress';
    const cancelled = w.status === 'cancelled';
    const lab = lot ? m.labState(lot) : 'not_started';
    return make('production', w, 'work_orders', 'production', 'laboratory', [
      stop('planned', 'Planned', 'Production', ['work_orders'], 'done', work, { started: w.planned_date, completed: m.date('work_orders', w, 'create') }),
      stop('released', 'Released to floor', 'Production', ['work_orders'], cancelled ? 'not_required' : w.status === 'planned' ? 'not_started' : 'done',
        work, { completed: m.date('work_orders', w, 'release') }, ['release', 'start']),
      stop('running', 'Run', 'Production', ['work_orders'], complete ? 'done' : running ? s.stopped.has(w.line_id) ? 'on_hold' : 'in_progress' :
        cancelled ? 'not_required' : 'not_started', work, { started: m.date('work_orders', w, 'start'), expected: w.planned_end, completed: w.completed_on }, ['complete']),
      stop('lab', 'Laboratory', 'Quality', ['inspections'], cancelled ? 'not_required' : lab === 'done' || reading[0]?.row.result === 'pass' ? 'done' : lab,
        reading, { started: reading.at(-1)?.row.date, completed: reading[0]?.row.date }, ['reject']),
      stop('released_lot', 'Batch released', 'Quality', ['inspections', 'lots'], cancelled ? 'not_required' : lab, [...reading, ...refs('lots', [lot])],
        { completed: lot && m.date('lots', lot, 'lot_released') }, ['release'])
    ]);
  });
  for (const lot of m.lots.filter(l => !m.work.some(w => w.lot_id === l.id))) {
    const reading = refs('inspections', rowsFor(s.inspections, lot.id));
    const lab = m.labState(lot);
    const branch = make('production', lot, 'lots', 'production', 'laboratory', [
      stop('planned', 'Planned', 'Production', ['work_orders'], 'not_required', []),
      stop('released', 'Released to floor', 'Production', ['work_orders'], 'not_required', []),
      stop('running', 'Run', 'Production', ['work_orders'], 'not_required', []),
      stop('lab', 'Laboratory', 'Quality', ['inspections'], reading[0]?.row.result === 'pass' ? 'done' : lab,
        reading, { started: reading.at(-1)?.row.date, completed: reading[0]?.row.date }, ['reject']),
      stop('released_lot', 'Batch released', 'Quality', ['inspections', 'lots'], lab, [...reading, ...refs('lots', [lot])],
        { completed: m.date('lots', lot, 'lot_released') }, ['release', 'unblock'])
    ]);
    if (branch) production.push({ ...branch, key: 'production-lot-' + lot.id });
  }
  const shipment = g.dispatches.map(d => {
    const dispatch = refs('dispatches', [d]);
    const billed = s.records.invoices.get(d.invoice_id);
    return make('shipment', d, 'dispatches', 'dispatch', 'billing', [
      stop('dispatched', 'Dispatched', 'Logistics', ['dispatches'], 'done', dispatch, { started: d.date, completed: d.date }, ['freight']),
      stop('delivered', 'Delivered', 'Logistics', ['dispatches'], d.status === 'delivered' ? 'done' : 'in_progress', dispatch,
        { started: d.date, expected: d.expected_on, completed: d.delivered_on }, ['deliver']),
      stop('billed', 'Billed', 'Finance', ['invoices'], billed ? 'done' : 'not_started', refs('invoices', [billed]), { completed: billed?.date })
    ]);
  });
  return [...purchase, ...production, ...shipment].filter(Boolean);
}

const AUDIT_TEXT = {
  create: 'Created', edit: 'Updated', delete: 'Deleted', upload: 'Attached a document to', remove_document: 'Removed a document from',
  set_plant: 'Changed the plant for', confirm: 'Confirmed', cancel: 'Cancelled', allocate: 'Allocated', dispatch: 'Dispatched',
  close_short: 'Closed short', closed_short: 'Closed short', deliver: 'Recorded delivery for', submit: 'Submitted',
  accept: 'Accepted', decline: 'Declined', receive: 'Received against', pay: 'Recorded payment for', receipt: 'Recorded a receipt for',
  release: 'Released', start: 'Started', complete: 'Completed', reject: 'Rejected', lot_released: 'Released', lot_blocked: 'Blocked',
  freight: 'Recorded freight for', quote: 'Added a quote to', order: 'Ordered against', fulfil: 'Fulfilled',
  recipe_saved: 'Saved', approve: 'Approved', assign: 'Assigned a plant to', settle: 'Settled', stock_check: 'Counted stock for',
  budget_submit: 'Sent the budget for', covered_by_budget: 'Ordered within the budget:', receipt_rejected: 'Rejected a delivery on'
};

function history(s, m) {
  const events = [];
  for (const { entity, row } of m.visibleParents) {
    const key = pair(entity, row.id);
    const label = title(entity, row);
    const steps = rowsFor(s.approvals, key);
    for (const a of rowsFor(m.audit, key)) {
      if (steps.length && ['submit', 'approved', 'rejected'].includes(a.action)) continue;
      if (a.action === 'signoff') {
        const said = (() => { try { return JSON.parse(a.detail || '{}'); } catch { return {}; } })();
        const stage = STATIONS.find(st => st.key === said.stage)?.label || 'a step';
        events.push({ at: a.at, user: s.users.get(a.user_id)?.name || null, text: `Signed ${stage} as ${said.result === 'fail' ? 'failed' : 'passed'} on ${label}${said.note ? `: ${said.note}` : ''}` });
        continue;
      }
      const phrase = AUDIT_TEXT[a.action];
      if (phrase) events.push({ at: a.at, user: s.users.get(a.user_id)?.name || null, text: `${phrase} ${label}` });
    }
    for (const a of steps) {
      events.push({ at: a.at, user: s.users.get(a.requested_by)?.name || null, text: `Requested approval for ${label}` });
      if (a.decided_at) events.push({
        at: a.decided_at, user: s.users.get(a.decided_by)?.name || null,
        text: `${a.status === 'approved' ? 'Approved' : 'Rejected'} ${label}`
      });
    }
  }
  return [...new Map(events.map(e => [JSON.stringify(e), e])).values()].sort((a, b) => b.at.localeCompare(a.at));
}

function documents(s, parents) {
  const labels = new Map(parents.filter(r => r.entity !== 'recipe_versions').map(({ entity, row }) => [pair(entity, row.id), title(entity, row)]));
  return db.all(`SELECT a.id,a.name,a.entity,a.entity_id,a.at,a.uploaded_by,a.mime FROM documents a
    JOIN json_each(?) p ON json_extract(p.value,'$[0]')=a.entity AND json_extract(p.value,'$[1]')=a.entity_id
    WHERE a.deleted_at IS NULL ORDER BY a.at DESC,a.id DESC`, JSON.stringify(parents.filter(r => r.entity !== 'recipe_versions').map(r => [r.entity, r.row.id])))
    .map(({ mime, uploaded_by, ...d }) => ({ ...d, record: labels.get(recordKey(d)), uploaded_by: s.users.get(uploaded_by)?.name || null, preview: PREVIEW.has(mime) }));
}

const place = row => ({ name: row?.name || null, city: row?.city || null, state: row?.state || null, country: row?.country || null });

function header(s, so) {
  const site = s.sites.get(so.site_id);
  return {
    id: so.id, number: so.number, reference: so.external_ref, customer: s.customers.get(so.customer_id)?.name || null, customer_id: so.customer_id,
    site: { id: so.site_id, name: site?.name || null }, due_date: so.due_date, total: s.limited ? null : so.total / 100, currency: site?.currency || 'INR',
    // A settled or cancelled order is no longer due: it has a closing date, never a count of days late.
    days_left: so.settled_at || so.status === 'cancelled' ? null : days(so.due_date, s.date), closed_at: so.settled_at || null
  };
}

function reservations(soId) {
  return db.all(`SELECT a.id allocation_id, l.item_id, i.name item, i.uom, l.id lot_id, l.code lot, a.qty, l.expires_on FROM allocations a
    JOIN lots l ON l.id=a.lot_id JOIN items i ON i.id=l.item_id WHERE a.sales_order_id=? ORDER BY a.id`, soId);
}

/** What the order is and what it is worth, in plain terms. Money follows the cost permission. */
function summary(ctx, s, so, m, figures) {
  const rows = rowsFor(s.lines, so.id);
  const uoms = new Set(rows.map(l => s.items.get(l.item_id)?.uom));
  const seeCost = domain.covers(ctx.user, 'inventory.cost.view', so);
  const major = rows => round3(rows.reduce((n, v) => n + v, 0) / 100);
  return {
    product: rows.length === 1 ? s.items.get(rows[0].item_id)?.name || 'Item' : `${rows.length} products`, qty: sum(rows, l => l.qty),
    uom: uoms.size === 1 ? [...uoms][0] : 'units', value: s.limited ? null : so.total / 100,
    cost_so_far: seeCost && figures ? figures.cost_so_far : null, expected_profit: seeCost && figures ? figures.expected_profit : null,
    budget: seeCost ? {
      approved: major(m.material.filter(r => ['approved', 'ordered', 'fulfilled'].includes(r.status)).map(r => r.amount || 0)),
      committed: major(m.g.purchases.filter(p => ['approved', 'part_received', 'received'].includes(p.status)).map(p => p.total)),
      billed: major(m.g.bills.map(b => b.amount)), actual: major(m.g.purchases.map(p => p.received_value))
    } : null
  };
}

/** One sentence for the order: what is happening, what follows, who has it and how it looks. */
function headline(so, d, m) {
  const next = d.stages.slice(d.atIndex + 1).find(st => !DONE.has(st.state));
  const done = so.settled_at;
  if (so.status === 'cancelled') return { sentence: 'The order was cancelled.', next: null, holder: null, since: null, tone: 'warn', action: null };
  if (!d.at) return { sentence: done ? 'Finance settled the order.' : 'Every step of the order is finished.', next: null, holder: null, since: so.settled_at, tone: 'good', action: null };
  const shown = m.stations[d.atIndex];
  const tone = ['blocked', 'failed'].includes(d.at.state) ? 'bad' : ['delayed', 'on_hold'].includes(d.at.state) || (so.due_date && so.due_date < today()) ? 'warn' : 'info';
  return { sentence: shown.visible ? shown.sentence : `The order is at "${d.at.label}".`, next: next && m.stations[KEYS.indexOf(next.key)].visible ? m.stations[KEYS.indexOf(next.key)].sentence : next ? `Next comes "${next.label}".` : null,
    holder: shown.visible ? d.at.holder : null, since: shown.visible ? d.at.since : null, tone, action: shown.next?.[0] || null };
}

const environment = (ctx, s) => ({ ...stages.environment(), plan: so => {
  const t = stockOf(s, so);
  return { products: t.products.map(q => ({ to_produce: q.need })), materials: t.shortages.map(m => ({ item_id: m.id, short: m.qty, name: m.name, uom: s.items.get(m.id)?.uom })) };
}, advice: so => {
  try {
    const r = plantOptions.forOrder(ctx, so.id);
    return { feasible: !!r.recommended, name: r.recommended?.name };
  } catch { return null; }
} });

/** A plant manager opening another plant's order is told whose it is, in plain words. Nothing of the order itself is shown. */
function otherPlant(ctx, id) {
  const row = db.get('SELECT site_id FROM sales_orders WHERE id = ?', Number(id));
  if (!row || row.site_id === ctx.user.site_id || !rbac.scopes(ctx.user, ORDER_VIEW).has('site')) return null;
  const plant = String(db.val('SELECT name FROM sites WHERE id = ?', row.site_id) || '').split(' - ').pop();
  const manager = db.val("SELECT u.name FROM users u JOIN user_roles x ON x.user_id = u.id JOIN roles r ON r.id = x.role_id WHERE r.key = 'site_manager' AND u.site_id = ? ORDER BY u.id LIMIT 1", row.site_id);
  return plant ? notFound(`This order belongs to the ${plant} plant.${manager ? ` Its manager is ${manager}.` : ''}`) : null;
}

function order(ctx, id) {
  requireView(ctx.user);
  const soId = Number(id);
  const s = snapshot(ctx, soId);
  const so = s.orderRows.get(soId);
  if (!so?.access.view) throw notFound();
  const d = stages.stagesFor([soId], environment(ctx, s)).get(soId);
  const m = orderModel(ctx, s, so, true, d);
  let orderCosts = null;
  if (domain.covers(ctx.user, 'inventory.cost.view', so)) {
    try { orderCosts = costs.order(ctx, soId); }
    catch (e) { if (e.code !== 'not_ready') throw e; }
  }
  return {
    order: { ...header(s, so), date: so.date, status: so.status, lines: m.lines, reservations: reservations(soId), currency: s.sites.get(so.site_id)?.currency || 'INR',
      recipe_request: d.facts.recipe ? { id: d.facts.recipe.id, status: d.facts.recipe.status, note: String(d.facts.recipe.description).replace(/^[^:]*: /, ''),
        requested_by: s.users.get(d.facts.recipe.created_by)?.name || null, version_id: db.val('SELECT MAX(id) FROM recipe_versions WHERE sales_order_id = ?', so.id) || null } : null,
      ...summary(ctx, s, so, m, orderCosts && { cost_so_far: orderCosts.incurred.total, expected_profit: orderCosts.provisional ? orderCosts.revenue.net - orderCosts.estimated.total : orderCosts.contribution }), headline: headline(so, d, m), route: { from: place(s.sites.get(so.site_id)), to: place(s.customers.get(so.customer_id)) } },
    visible: Object.fromEntries([...m.stations.map(st => [st.key, st.visible]), ['costs', orderCosts !== null]]),
    stations: m.stations, branches: branches(s, m), supply: m.stations.find(st => st.key === 'production').visible ? supply(s, so, m) : null, costs: orderCosts, documents: documents(s, m.visibleParents), history: history(s, m), as_of: nowIso()
  };
}

function network(ctx, query = {}) {
  requireView(ctx.user);
  if (query.site && !limitedFor(ctx.user) && !rbac.scopes(ctx.user, ORDER_VIEW).has('org') && Number(query.site) !== ctx.user.site_id) throw notFound();
  const s = snapshot(ctx);
  const visibleOrders = [...s.orderRows.values()].filter(so => so.access.view);
  const options = (field, source) => [...new Set(visibleOrders.map(so => so[field]))].map(id => ({ id, name: source.get(id)?.name || '' }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const counts = Object.fromEntries(STATIONS.map(({ key }) => [key, 0]));
  const showClosed = String(query.closed) === '1';
  const chosen = visibleOrders.filter(so => !((query.site && Number(query.site) !== so.site_id) || (query.customer && Number(query.customer) !== so.customer_id)) &&
    (showClosed || !(so.status === 'cancelled' || so.settled_at)));
  const env = environment(ctx, s);
  const figures = costs.rollups(chosen.map(so => so.id));
  const derived = stages.stagesFor(chosen.length > 800 ? null : chosen.map(so => so.id), env);
  const orders = [];
  const summaryCount = { open: 0, on_track: 0, needs_me: 0, late: 0 };
  for (const so of chosen) {
    const d = derived.get(so.id);
    const m = orderModel(ctx, s, so, false, d);
    const closed = so.status === 'cancelled' || !!so.settled_at;
    const current = m.stations[closed || !d.at ? KEYS.length - 1 : d.atIndex];
    const needs_me = !closed && !!current.next?.length;
    const late = !closed && (current.state === 'delayed' || (so.due_date && so.due_date < s.date));
    if (!closed) {
      summaryCount.open++;
      if (needs_me) summaryCount.needs_me++;
      if (late) summaryCount.late++;
      else if (!['blocked', 'failed', 'on_hold'].includes(current.state)) summaryCount.on_track++;
    }
    if (String(query.needs_me) === '1' && !needs_me) continue;
    counts[current.key]++;
    orders.push({
      ...header(s, so), ...summary(ctx, s, so, m, figures.get(so.id)), at: current.key, state: current.state, percent: current.percent ?? null, blocker: current.blocker ?? null, needs_me,
      headline: headline(so, d, m), route: { from: place(s.sites.get(so.site_id)), to: place(s.customers.get(so.customer_id)) },
      stations: m.stations.map(({ key, label, look, state, sentence }) => ({ key, label, look, state, sentence }))
    });
  }
  orders.sort((a, b) => (a.days_left ?? Infinity) - (b.days_left ?? Infinity) || b.id - a.id);
  return {
    stations: STATIONS.map(({ key, label }) => ({ key, label })), orders, counts, summary: summaryCount,
    filters: { sites: options('site_id', s.sites), customers: options('customer_id', s.customers) }
  };
}

module.exports = { order, otherPlant, network, reservations, assertStage: stages.assertStage };
