'use strict';
// Recipe builder: one product, many components, saved as a whole so a recipe is never half-written.
const db = require('./db');
const rbac = require('./rbac');
const { defaultItemExcise } = require('./domain');
const { bad, notFound, forbidden, conflict, audit, today, nowIso, notify } = require('./core');

const STAGES = ['syrup', 'blend', 'fill', 'pack', 'utility'];
const KINDS = ['raw', 'pack', 'utility', 'finished'];
const PREFIX = { raw: 'RM', pack: 'PK', utility: 'UT', finished: 'FG' };
const stageFor = kind => (kind === 'pack' ? 'pack' : kind === 'utility' ? 'utility' : 'blend');
const text = (v, max = 120) => String(v ?? '').trim().slice(0, max);
const money = v => (v == null || v === '' ? null : Math.round(Number(v) * 100));

function nextCode(kind) {
  const p = PREFIX[kind];
  const used = db.all('SELECT code FROM items WHERE code LIKE ?', `${p}-%`).map(r => Number(r.code.slice(p.length + 1)) || 0);
  return `${p}-${String(Math.max(0, ...used) + 1).padStart(3, '0')}`;
}

const squash = v => String(v ?? '').toLowerCase().replace(/\s+/g, '');
/** An existing item whose name matches ignoring case and spaces. */
const sameName = name => db.all('SELECT id, name, uom, kind FROM items').find(i => squash(i.name) === squash(name)) || null;

/** Picks an existing ingredient by name, or creates it from the typed name. Whoever may write recipes may do this. */
function findOrCreateIngredient(ctx, spec = {}) {
  if (!rbac.can(ctx.user, 'production.recipes.create') && !rbac.can(ctx.user, 'production.recipes.edit')) throw forbidden();
  const name = text(spec.name);
  if (!name) throw bad('Type the name of the ingredient.');
  const found = sameName(name);
  if (found) return { id: found.id, name: found.name, uom: found.uom, kind: found.kind, created: false };
  const kind = spec.kind || 'raw';
  if (!['raw', 'pack', 'utility'].includes(kind)) throw bad('A new ingredient is raw, packaging or utility.');
  if (!text(spec.uom, 20)) throw bad('Give the unit of the new ingredient.');
  return db.tx(() => {
    const id = newItem(ctx, { ...spec, name }, kind, true);
    audit(ctx, 'create', 'items', id, { via: 'recipe' });
    const row = db.get('SELECT name, uom, kind FROM items WHERE id = ?', id);
    return { id, name: row.name, uom: row.uom, kind: row.kind, created: true };
  });
}

function newItem(ctx, spec, kind, recipeWriter = false) {
  if (!recipeWriter) rbac.require(ctx.user, 'inventory.items.create');
  const name = text(spec.name);
  if (!name) throw bad('A new item needs a name.');
  if (!KINDS.includes(kind)) throw bad(`Unknown item kind "${kind}".`);
  const uom = text(spec.uom, 20) || (kind === 'finished' ? 'case' : 'kg');
  if (sameName(name)) throw bad(`An item called "${name}" already exists. Pick it from the list instead.`);
  const code = text(spec.code, 20) || nextCode(kind);
  if (db.get('SELECT id FROM items WHERE code = ?', code)) throw bad(`Item code ${code} is already used.`);
  const life = spec.shelf_life_days == null || spec.shelf_life_days === '' ? null : Math.max(0, Math.round(Number(spec.shelf_life_days)));
  const row = { code, name, kind, uom, gst_rate: 18, std_cost: money(spec.std_cost) || 0, price: money(spec.price) || 0, shelf_life_days: life };
  row.category = text(spec.category) || null;
  if (spec.excise_rate != null && spec.excise_rate !== '') {
    row.excise_rate = Number(spec.excise_rate);
    if (typeof spec.excise_rate === 'boolean' || !Number.isFinite(row.excise_rate) || row.excise_rate < 0) throw bad('Enter a valid excise rate');
  }
  defaultItemExcise(row);
  return db.insert('items', row);
}

/** Customer names only, for whoever writes recipes: nothing else of the customer record is shown. */
function customers(ctx, query = {}) {
  if (!rbac.can(ctx.user, 'production.recipes.create') && !rbac.can(ctx.user, 'production.recipes.edit')) throw forbidden();
  const size = 20;
  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  const like = `%${text(query.q).replace(/[!%_]/g, '!$&')}%`;
  return { rows: db.all("SELECT id, name label FROM customers WHERE name LIKE ? ESCAPE '!' ORDER BY name COLLATE NOCASE, id LIMIT ? OFFSET ?", like, size, (page - 1) * size),
    total: db.val("SELECT COUNT(*) FROM customers WHERE name LIKE ? ESCAPE '!'", like), page, size };
}

function view(ctx) {
  rbac.require(ctx.user, 'production.recipes.view');
  const cost = rbac.can(ctx.user, 'inventory.cost.view');
  const items = db.all("SELECT id, code, name, kind, uom, std_cost, price, shelf_life_days FROM items WHERE kind != 'spare' ORDER BY kind, name")
    .map(i => ({ ...i, std_cost: cost && i.std_cost != null ? i.std_cost / 100 : null, price: i.price == null ? null : i.price / 100 }));
  const lines = db.all('SELECT product_id, component_id, qty_per_unit, waste_pct, stage, note FROM bom_lines ORDER BY product_id, id');
  const kind = new Map(items.map(i => [i.id, i.kind]));
  const recipes = {};
  for (const l of lines) {
    const waste = Number(l.waste_pct) || 0;
    (recipes[l.product_id] ??= []).push({
      component_id: l.component_id, qty: Math.round((l.qty_per_unit / (1 + waste / 100)) * 1e6) / 1e6, waste_pct: waste,
      stage: l.stage || stageFor(kind.get(l.component_id)), note: l.note || ''
    });
  }
  const versions = {};
  const components = new Map();
  for (const line of db.all('SELECT * FROM recipe_version_lines ORDER BY id')) {
    if (!components.has(line.recipe_version_id)) components.set(line.recipe_version_id, []);
    components.get(line.recipe_version_id).push({ ...line, qty: line.qty_per_unit / (1 + line.waste_pct / 100) });
  }
  for (const version of db.all('SELECT v.*, c.name customer FROM recipe_versions v LEFT JOIN customers c ON c.id=v.customer_id ORDER BY v.product_id,v.version_no DESC')) {
    (versions[version.product_id] ??= []).push({ ...version, components: components.get(version.id) || [] });
  }
  return { items, recipes, versions, stages: STAGES, canEdit: rbac.can(ctx.user, 'production.recipes.create') || rbac.can(ctx.user, 'production.recipes.edit'), canCreateItems: rbac.can(ctx.user, 'inventory.items.create'), canCreateCustomers: rbac.can(ctx.user, 'sales.customers.create'), showCost: cost };
}

function save(ctx, body = {}) {
  const versionId = body.version_id || body.recipe_version_id;
  rbac.require(ctx.user, versionId ? 'production.recipes.edit' : 'production.recipes.create');
  const rows = Array.isArray(body.components) ? body.components : [];
  if (!rows.length) throw bad('Add at least one component.');
  if (rows.length > 60) throw bad('A recipe can have at most 60 components.');
  return db.tx(() => {
    const p = body.product || {};
    let productId = Number(p.id) || null;
    if (productId) {
      const item = db.get('SELECT kind FROM items WHERE id = ?', productId);
      if (!item) throw notFound();
      if (item.kind !== 'finished') throw bad('The product must be a finished item.');
    } else productId = newItem(ctx, p, 'finished');

    const seen = new Set();
    const lines = rows.map((r, n) => {
      const at = `Component ${n + 1}`;
      let componentId = Number(r.component_id) || null;
      if (!componentId && r.new) componentId = sameName(r.new.name)?.id || newItem(ctx, r.new, r.new.kind || 'raw');
      if (!componentId || !db.get('SELECT id FROM items WHERE id = ?', componentId)) throw bad(`${at}: choose an item or describe a new one.`);
      if (componentId === productId) throw bad(`${at}: a product cannot be its own component.`);
      if (seen.has(componentId)) throw bad(`${at}: this item is already in the recipe. Combine the quantities instead.`);
      seen.add(componentId);
      const qty = Number(r.qty);
      if (!Number.isFinite(qty) || !(qty > 0)) throw bad(`${at}: quantity must be more than zero.`);
      const waste = r.waste_pct == null || r.waste_pct === '' ? 0 : Number(r.waste_pct);
      if (!(waste >= 0 && waste <= 50)) throw bad(`${at}: waste must be between 0 and 50%.`);
      const stage = STAGES.includes(r.stage) ? r.stage : null;
      return { component_id: componentId, qty_per_unit: Math.round(qty * (1 + waste / 100) * 1e6) / 1e6, waste_pct: waste, stage, note: text(r.note, 200) || null };
    });

    const draft = versionId ? db.get('SELECT * FROM recipe_versions WHERE id=?', Number(versionId)) :
      db.get("SELECT * FROM recipe_versions WHERE product_id=? AND created_by=? AND status='draft' ORDER BY id DESC LIMIT 1", productId, ctx.user.id);
    if (versionId && !draft) throw notFound();
    // A recipe written for one order's request is always a custom version of that order's product.
    let forOrder = null;
    if (body.for_order) {
      forOrder = Number(body.for_order);
      const ask = db.get("SELECT * FROM requests WHERE type = 'recipe' AND status = 'open' AND sales_order_id = ?", forOrder);
      if (!ask) throw conflict('This order has no open recipe request');
      if (!db.get('SELECT 1 FROM so_lines WHERE parent_id = ? AND item_id = ?', forOrder, productId)) throw bad('That product is not on the order');
    }
    const kind = forOrder ? 'custom' : body.kind ?? draft?.kind ?? 'standard';
    const yieldPct = Number(body.yield_pct ?? draft?.yield_pct ?? 100);
    if (!['standard','custom'].includes(kind) || !(yieldPct > 0 && yieldPct <= 100)) throw bad('Choose a recipe kind and yield between 0 and 100%');
    // Optional: the customer a custom recipe is made for. A recipe written for an order belongs to that order's customer unless said otherwise.
    let customerId = body.customer_id === undefined ? draft?.customer_id ?? null : body.customer_id === '' || body.customer_id == null ? null : Number(body.customer_id);
    if (kind !== 'custom') {
      if (body.customer_id) throw bad('Only a custom recipe can belong to a customer');
      customerId = null;
    } else if (customerId == null && forOrder) customerId = db.val('SELECT customer_id FROM sales_orders WHERE id = ?', forOrder);
    if (customerId != null && (!Number.isInteger(customerId) || !db.get('SELECT 1 FROM customers WHERE id = ?', customerId))) throw bad('Choose a customer from the list');
    const data = { customer_id: customerId, kind, yield_pct: yieldPct, effective_from: body.effective_from ?? draft?.effective_from ?? null, note: text(body.note ?? draft?.note, 500) };
    let id;
    if (draft) {
      rbac.require(ctx.user, 'production.recipes.edit');
      if (draft.status !== 'draft' || draft.product_id !== productId) throw conflict('Only a draft for this product can be edited');
      if (draft.created_by !== ctx.user.id) throw forbidden('Only the author may edit the draft');
      if (body.version != null && Number(body.version) !== draft.version) throw conflict('Reload the recipe before saving');
      id = draft.id;
      db.update('recipe_versions', id, { ...data, version: draft.version + 1 });
      db.run('DELETE FROM recipe_version_lines WHERE recipe_version_id=?', id);
    } else {
      const version_no = db.val('SELECT COALESCE(MAX(version_no),0)+1 FROM recipe_versions WHERE product_id=?', productId);
      id = db.insert('recipe_versions', { ...data, product_id: productId, version_no, created_by: ctx.user.id, created_at: nowIso(), ...(forOrder ? { sales_order_id: forOrder } : {}) });
    }
    for (const l of lines) db.insert('recipe_version_lines', { recipe_version_id: id, ...l });
    audit(ctx, 'recipe_saved', 'recipe_versions', id, { components: lines.length });
    return { product_id: productId, version_id: id, components: lines.length };
  });
}

/** The approved version goes onto the order's line of that product and closes the request; the plant manager is told. */
function applyToOrder(ctx, v) {
  db.run('UPDATE so_lines SET recipe_version_id = ? WHERE parent_id = ? AND item_id = ?', v.id, v.sales_order_id, v.product_id);
  const ask = db.get("SELECT * FROM requests WHERE type = 'recipe' AND status = 'open' AND sales_order_id = ?", v.sales_order_id);
  if (ask) db.update('requests', ask.id, { status: 'done', version: ask.version + 1 });
  const so = db.get('SELECT * FROM sales_orders WHERE id = ?', v.sales_order_id);
  audit(ctx, 'recipe_applied', 'sales_orders', so.id, { version: v.id });
  notify(require('./domain').usersWith('inventory.lots.edit', so).filter(u => u !== ctx.user.id), `${so.number}: the new recipe is approved, count the stock`, `#/order/${so.id}`);
}

function transition(ctx, id, action, body = {}) {
  const status = { submit: 'pending', withdraw: 'draft', reject: 'rejected', approve: 'approved' };
  if (!Object.hasOwn(status, action)) throw notFound();
  const deciding = ['approve','reject'].includes(action);
  rbac.require(ctx.user, 'production.recipes.' + (deciding ? 'approve' : 'edit'));
  return db.tx(() => {
    const v = db.get('SELECT * FROM recipe_versions WHERE id=?', Number(id));
    if (!v) throw notFound();
    if (v.status !== (action === 'submit' ? 'draft' : 'pending')) throw conflict('Recipe action unavailable in this state');
    if (body.version != null && Number(body.version) !== v.version) throw conflict('Reload the recipe before continuing');
    const director = ctx.user.roles.some(r => r.key === 'managing_director');
    if (deciding && !director && !ctx.user.roles.some(r => r.key === 'quality_manager')) throw forbidden();
    if (deciding === (ctx.user.id === v.created_by)) throw forbidden(deciding ? 'An independent approver is required' : 'Only the author may submit or withdraw');
    const note = text(body.reason || body.note, 500);
    if (action === 'approve' && director && !note) throw bad('Enter a reason for approving the recipe');
    if (action === 'approve') {
      if (v.effective_from > today()) throw conflict('Approval must wait until the recipe effective date');
      // A standard and a custom recipe live side by side: approving one replaces only the earlier approved one of its own kind and customer.
      db.run("UPDATE recipe_versions SET status='superseded',version=version+1 WHERE product_id=? AND kind=? AND customer_id IS ? AND status='approved'", v.product_id, v.kind, v.customer_id);
      // Only the standard recipe is the default everywhere, so only it feeds the bill of materials.
      if (v.sales_order_id) applyToOrder(ctx, v);
      if (v.kind === 'standard') {
        db.run('DELETE FROM bom_lines WHERE product_id=?', v.product_id);
        db.run(`INSERT INTO bom_lines(product_id,component_id,qty_per_unit,waste_pct,stage,note)
          SELECT ?,component_id,qty_per_unit,waste_pct,stage,note FROM recipe_version_lines WHERE recipe_version_id=?`, v.product_id, v.id);
      }
    }
    db.update('recipe_versions', v.id, { status: status[action], version: v.version + 1, ...(deciding ?
      { decided_by: ctx.user.id, decided_at: nowIso(), decision_note: note } : { submitted_at: action === 'submit' ? nowIso() : null }) });
    audit(ctx, action, 'recipe_versions', v.id, { note });
    return { id: v.id, status: status[action] };
  });
}

module.exports = { view, customers, save, transition, findOrCreateIngredient, STAGES };
