'use strict';
const db = require('./db');
const crud = require('./crud');
const domain = require('./domain');
const rbac = require('./rbac');
const fx = require('./fx');
const plantOptions = require('./plant-options');
const { forbidden, today } = require('./core');

const major = values => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v === null ? null : v / 100]));

function stockEntries(id) {
  const sources = db.all(`SELECT 'dispatch_lines' type, s.id AS id, s.lot_id, s.cost, d.id record_id, d.number label
    FROM dispatch_lines s JOIN dispatches d ON d.id=s.dispatch_id WHERE d.sales_order_id=?
    UNION ALL SELECT 'allocations', a.id, a.lot_id, ROUND(a.qty*l.unit_cost), l.id, l.code
    FROM allocations a JOIN lots l ON l.id=a.lot_id WHERE a.sales_order_id=? ORDER BY type DESC, id`, id, id);
  const splits = new Map();
  const entries = [];
  for (const source of sources) {
    const shipped = source.type === 'dispatch_lines';
    if (!splits.has(source.lot_id)) {
      splits.set(source.lot_id, db.get(`SELECT SUM(CASE WHEN a.code='1200' THEN l.credit ELSE 0 END) material,
        SUM(l.credit) total FROM work_orders w JOIN journals j ON j.ref_type='work_orders' AND j.ref_id=w.id
        JOIN journal_lines l ON l.journal_id=j.id JOIN accounts a ON a.id=l.account_id
        WHERE w.lot_id=? AND a.code IN ('1200','4100')`, source.lot_id));
    }
    const split = splits.get(source.lot_id);
    const common = { source_type: source.type, source_id: source.id, state: shipped ? 'incurred' : 'reserved',
      href: '#/r/' + (shipped ? 'dispatches/' : 'lots/') + source.record_id };
    const value = source.cost;
    // Round the material fraction once. Conversion absorbs the remainder of this source's booked value.
    const material = split.total ? Number((2n * BigInt(value) * BigInt(split.material) + BigInt(split.total)) / (2n * BigInt(split.total))) : value;
    entries.push({ ...common, component: 'material', amount: material, label: source.label + (split.total ? ' material' : ' stock value') });
    if (split.total) entries.push({ ...common, component: 'conversion', amount: value - material, label: source.label + ' conversion' });
  }
  return entries;
}

function freightEstimate(orderId) {
  const e = db.get("SELECT number, amount, status FROM freight_estimates WHERE sales_order_id=? AND status IN ('approved','pending_approval') ORDER BY id DESC LIMIT 1", orderId);
  return e ? { number: e.number, amount: e.amount / 100, status: e.status } : null;
}

function estimate(so, lines, invoice) {
  let material = 0, conversion = 0;
  for (const l of lines) {
    const qty = invoice ? l.shipped_qty : l.qty;
    const parts = db.all(`SELECT b.qty_per_unit, i.std_cost, v.yield_pct FROM recipe_versions v
      JOIN recipe_version_lines b ON b.recipe_version_id=v.id JOIN items i ON i.id=b.component_id
      WHERE v.product_id=? AND ${l.recipe_version_id ? 'v.id=?' : "v.status='approved' AND v.kind='standard'"}`, l.item_id, ...(l.recipe_version_id ? [l.recipe_version_id] : []));
    for (const p of parts) material += Math.round(qty * p.qty_per_unit * 100 / p.yield_pct * p.std_cost);
    const rate = db.val(`SELECT SUM(p.conversion_cost * COALESCE(o.qty,w.qty_planned))/SUM(1.0*COALESCE(o.qty,w.qty_planned))
      FROM order_links o JOIN work_orders w ON w.id=o.entity_id JOIN production_lines p ON p.id=w.line_id
      WHERE o.sales_order_id=? AND o.entity='work_orders' AND w.product_id=? AND w.status<>'cancelled'`, so.id, l.item_id)
      ?? plantOptions.bestLine(so.site_id, qty, today())?.line.conversion_cost
      ?? db.val('SELECT conversion_cost FROM production_lines WHERE site_id=? ORDER BY id LIMIT 1', so.site_id);
    conversion += Math.round(qty * (rate || 0));
  }
  return { material, conversion, freight: null, total: material + conversion };
}

function postings(id) {
  // An expense can be lowered or withdrawn later, which credits its account; goods in transit (1220) count what was sent.
  return db.val(`SELECT COALESCE(SUM(CASE WHEN a.type='expense' THEN l.debit-l.credit ELSE l.debit END),0) FROM journal_lines l JOIN accounts a ON a.id=l.account_id
    JOIN journals j ON j.id=l.journal_id WHERE
    (a.code='1220' AND j.ref_type='dispatches' AND j.ref_id IN (SELECT id FROM dispatches WHERE sales_order_id=?))
    OR (a.code='5600' AND j.ref_type='expenses' AND j.ref_id IN (SELECT freight_expense_id FROM dispatches WHERE sales_order_id=?))
    OR (a.type='expense' AND j.ref_type='expenses' AND j.ref_id IN (SELECT id FROM expenses WHERE sales_order_id=? AND id NOT IN (SELECT freight_expense_id FROM dispatches WHERE freight_expense_id IS NOT NULL)))`, id, id, id);
}

function purchaseMemo(id) {
  const memo = { po_committed: 0, received: 0, billed: 0, paid_suppliers: 0 };
  const rows = db.all(`SELECT p.total, p.status, p.received_value, p.paid, s.currency,
    (SELECT SUM(b.amount) FROM supplier_bills b WHERE b.purchase_order_id=p.id) billed
    FROM order_links o JOIN purchase_orders p ON p.id=o.entity_id JOIN sites s ON s.id=p.site_id
    WHERE o.sales_order_id=? AND o.entity='purchase_orders'`, id);
  for (const p of rows) {
    const rate = fx.rate(p.currency);
    if (['approved','part_received','received'].includes(p.status)) memo.po_committed += fx.toBase(p.total, rate);
    memo.received += fx.toBase(p.received_value, rate);
    memo.billed += fx.toBase(p.billed, rate);
    memo.paid_suppliers += fx.toBase(p.paid, rate);
  }
  return major(memo);
}

function order(ctx, id) {
  rbac.require(ctx.user, 'sales.sales_orders.view');
  const so = crud.find(ctx, crud.resource('sales_orders'), id);
  if (!domain.covers(ctx.user, 'inventory.cost.view', so)) throw forbidden();
  const lines = db.all(`SELECT l.*, COALESCE((SELECT ROUND(SUM(d.qty),3) FROM dispatch_lines d
    WHERE d.so_line_id=l.id),0) documented_qty FROM so_lines l WHERE l.parent_id=?`, so.id);
  const invoice = db.get('SELECT * FROM invoices WHERE sales_order_id=?', so.id);
  const entries = stockEntries(so.id);
  const freight = db.all(`SELECT e.* FROM expenses e WHERE e.id IN
    (SELECT freight_expense_id FROM dispatches WHERE sales_order_id=?) ORDER BY e.id`, so.id);
  for (const e of freight) {
    if (['rejected','cancelled'].includes(e.status)) continue;
    const decided = ['approved','paid'].includes(e.status);
    entries.push({ source_type: 'expenses', source_id: e.id, component: 'freight', state: decided ? 'incurred' : 'reserved',
      amount: e.amount, label: e.number + (decided ? ' freight' : ' freight pending approval'), href: '#/r/expenses/' + e.id });
  }
  // Expenses anyone added to the order. They count once Finance approves them; until then they show as reserved.
  for (const e of db.all('SELECT e.*, a.name category FROM expenses e JOIN accounts a ON a.id=e.account_id WHERE e.sales_order_id=? AND e.id NOT IN (SELECT freight_expense_id FROM dispatches WHERE freight_expense_id IS NOT NULL) ORDER BY e.id', so.id)) {
    if (['rejected','cancelled','draft'].includes(e.status)) continue; // a withdrawn freight has been reversed in the ledger
    const decided = ['approved','paid'].includes(e.status);
    entries.push({ source_type: 'expenses', source_id: e.id, component: 'other', state: decided ? 'incurred' : 'reserved',
      amount: e.amount, label: `${e.number} ${e.category}` + (decided ? '' : ' waiting for Finance'), href: '#/r/expenses/' + e.id });
  }
  const incurred = { material: 0, conversion: 0, freight: 0, total: 0 };
  if (entries.some(e => e.component === 'other')) incurred.other = 0;
  for (const e of entries) if (e.state === 'incurred') {
    incurred[e.component] += e.amount;
    incurred.total += e.amount;
  }
  const estimated = estimate(so, lines, invoice);
  const ledger = postings(so.id);
  const doc = invoice || so;
  const rate = invoice?.fx_rate ?? fx.rate(db.val('SELECT currency FROM sites WHERE id=?', so.site_id));
  const net = fx.toBase(doc.subtotal, rate);
  const excise = fx.toBase(invoice ? invoice.excise : lines.reduce((s,l) => s + l.excise, 0), rate);
  const total = fx.toBase(doc.total, rate);
  const received = fx.toBase(invoice?.paid, rate);
  const revenue = { net, excise, vat: total - net - excise, total, invoiced: invoice ? total : 0, received, outstanding: invoice ? total - received : 0 };
  const contribution = net - incurred.total;
  const shipped = lines.reduce((sum, l) => sum + l.shipped_qty, 0);
  const missingDispatch = lines.some(l => l.shipped_qty > l.documented_qty + 0.0005);
  return { currency: fx.base(), provisional: !invoice || missingDispatch || lines.some(l => l.shipped_qty < l.qty)
      || entries.some(e => ['freight', 'other'].includes(e.component) && e.state === 'reserved'),
    entries: entries.map(e => ({ ...e, amount: e.amount / 100 })), incurred: major(incurred), estimated: major(estimated),
    // Shown beside the figures as an estimate only: it is not part of estimated.total, and once dispatched the real cost is in incurred.freight.
    freight_estimate: freightEstimate(so.id),
    variance: (incurred.total - estimated.total) / 100, per_unit: shipped ? Math.round(incurred.total / shipped) / 100 : null,
    memo: purchaseMemo(so.id), revenue: major(revenue), contribution: contribution / 100,
    contribution_pct: net ? Math.round(contribution / net * 10000) / 100 : null,
    reconciliation: major({ ledger, rollup: incurred.total, difference: ledger - incurred.total }),
    allocation_note: missingDispatch ? 'Missing dispatch detail leaves some shipped stock without a recorded cost.'
      : 'Each shipment and reservation uses its lot value. Production postings split that value between material and conversion.' };
}

/** Cost so far and expected profit for many orders at once, with a fixed number of reads. costs.order stays the full account of one order. */
function rollups(ids) {
  const out = new Map();
  const all = ids.length > 800;
  const marks = ids.map(() => '?').join(',');
  const where = (col, extra = '') => (all ? (extra ? 'WHERE ' + extra : '') : `WHERE ${col} IN (${marks})${extra ? ' AND ' + extra : ''}`);
  const params = all ? [] : ids;
  const orders = db.all(`SELECT o.id, o.site_id, o.subtotal, s.currency FROM sales_orders o JOIN sites s ON s.id=o.site_id ${where('o.id')}`, ...params);
  const invoices = new Map(db.all(`SELECT sales_order_id id, subtotal, fx_rate FROM invoices ${where('sales_order_id')}`, ...params).map(i => [i.id, i]));
  const shipped = new Map(db.all(`SELECT d.sales_order_id id, SUM(l.cost) cost FROM dispatch_lines l JOIN dispatches d ON d.id=l.dispatch_id ${where('d.sales_order_id')} GROUP BY d.sales_order_id`, ...params).map(r => [r.id, r.cost]));
  const freight = new Map(db.all(`SELECT d.sales_order_id id, SUM(e.amount) amount FROM dispatches d JOIN expenses e ON e.id=d.freight_expense_id
    ${where('d.sales_order_id', "e.status IN ('approved','paid')")} GROUP BY d.sales_order_id`, ...params).map(r => [r.id, r.amount]));
  const added = new Map(db.all(`SELECT sales_order_id id, SUM(amount) amount FROM expenses
    ${where('sales_order_id', "status IN ('approved','paid') AND sales_order_id IS NOT NULL AND id NOT IN (SELECT freight_expense_id FROM dispatches WHERE freight_expense_id IS NOT NULL)")} GROUP BY sales_order_id`, ...params).map(r => [r.id, r.amount]));
  const lines = db.all(`SELECT parent_id id, item_id, qty, shipped_qty, recipe_version_id FROM so_lines ${where('parent_id')}`, ...params);
  const recipe = new Map();
  const custom = new Map();
  for (const r of db.all(`SELECT v.id, v.kind, v.status, v.product_id, b.qty_per_unit, i.std_cost, v.yield_pct FROM recipe_versions v
    JOIN recipe_version_lines b ON b.recipe_version_id=v.id JOIN items i ON i.id=b.component_id WHERE v.status IN ('approved','superseded')`)) {
    const into = (map, key) => { if (!map.has(key)) map.set(key, []); map.get(key).push(r); };
    into(custom, r.id);
    if (r.status === 'approved' && r.kind === 'standard') into(recipe, r.product_id);
  }
  const rates = new Map(db.all(`SELECT o.sales_order_id id, w.product_id, SUM(p.conversion_cost * COALESCE(o.qty,w.qty_planned))/SUM(1.0*COALESCE(o.qty,w.qty_planned)) rate
    FROM order_links o JOIN work_orders w ON w.id=o.entity_id JOIN production_lines p ON p.id=w.line_id
    ${where('o.sales_order_id', "o.entity='work_orders' AND w.status<>'cancelled'")} GROUP BY o.sales_order_id, w.product_id`, ...params).map(r => [r.id + ':' + r.product_id, r.rate]));
  const siteLines = new Map();
  for (const l of db.all('SELECT * FROM production_lines ORDER BY id')) siteLines.set(l.site_id, [...(siteLines.get(l.site_id) || []), l]);
  const queue = new Map(db.all("SELECT line_id, SUM(qty_planned) qty FROM work_orders WHERE status IN ('planned','released','in_progress') GROUP BY line_id").map(r => [r.line_id, r.qty]));
  const day = today();
  const rateOf = new Map(db.all('SELECT DISTINCT currency FROM sites').map(({ currency }) => [currency, fx.rate(currency)]));
  const rateFor = currency => rateOf.get(currency);
  const byOrder = new Map();
  for (const l of lines) { if (!byOrder.has(l.id)) byOrder.set(l.id, []); byOrder.get(l.id).push(l); }
  for (const so of orders) {
    const invoice = invoices.get(so.id);
    const ls = byOrder.get(so.id) || [];
    const other = added.get(so.id) || 0;
    const incurred = (shipped.get(so.id) || 0) + (freight.get(so.id) || 0) + other;
    let estimate = other;
    for (const l of ls) {
      const qty = invoice ? l.shipped_qty : l.qty;
      for (const p of (l.recipe_version_id ? custom.get(l.recipe_version_id) : recipe.get(l.item_id)) || []) estimate += Math.round(qty * p.qty_per_unit * 100 / p.yield_pct * p.std_cost);
      estimate += Math.round(qty * ((rates.get(so.id + ':' + l.item_id) ?? plantOptions.pickLine(siteLines.get(so.site_id) || [], id => queue.get(id), qty, day)?.line.conversion_cost ?? siteLines.get(so.site_id)?.[0].conversion_cost) || 0));
    }
    const net = fx.toBase(invoice ? invoice.subtotal : so.subtotal, invoice?.fx_rate ?? rateFor(so.currency));
    const complete = !!invoice && ls.every(l => l.shipped_qty >= l.qty);
    out.set(so.id, { cost_so_far: incurred / 100, expected_profit: (complete ? net - incurred : net - estimate) / 100 });
  }
  return out;
}

module.exports = { order, rollups };
