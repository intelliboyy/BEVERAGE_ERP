'use strict';
// Declarative definition of every record type. The CRUD engine (crud.js) and the web UI are both driven by this.
const db = require('./db');
const rbac = require('./rbac');
const domain = require('./domain');
const bills = require('./bills');
const taxEngine = require('./tax');
const fx = require('./fx');
const stages = require('./stages');
const { bad, forbidden, conflict, locked, nextNumber, today, nowIso } = require('./core');

const F = (name, label, type = 'text', extra = {}) => ({ name, label, type, ...extra });
const req = { required: true };
const ro = { readonly: true };
const ref = (name, label, to, extra = {}) => F(name, label, 'ref', { to, ...extra });
const sel = (name, label, options, extra = {}) => F(name, label, 'select', { options, ...extra });
const status = F('status', 'Status', 'status', ro);
const site = ref('site_id', 'Site', 'sites', { required: true, from: 'site_id' });

/** Only finished products can be sold; ingredients and packaging are bought, not ordered by customers. */
function finishedOnly(lines) {
  for (const l of lines || []) {
    const item = db.get('SELECT name, kind FROM items WHERE id = ?', Number(l.item_id));
    if (item && item.kind !== 'finished') throw bad(`Only finished products can be sold: ${item.name}`);
  }
}

const lineFields = () => [
  ref('item_id', 'Item', 'items', req),
  F('qty', 'Quantity', 'number', { required: true, positive: true }),
  F('unit_price', 'Unit price', 'money', { min: 0 }),
  F('gst_rate', 'Tax rate %', 'number', { min: 0, max: 40 })
];

/** Prices lines from the item master when blank, and totals the header. */
function totals(priceColumn, direction = 'output') {
  return (data, lines, before) => {
    if (!lines) return;
    if (!lines.length) throw bad('Add at least one line');
    const header = { ...before, ...data };
    for (const l of lines) {
      const item = db.get('SELECT * FROM items WHERE id = ?', l.item_id);
      l.unit_price ??= item[priceColumn];
      l.gst_rate ??= item.gst_rate;
      l.excise_rate = item.excise_rate;
      l.kind = item.kind;
      l.amount = Math.round(l.qty * discounted(l.unit_price, header.discount_pct));
    }
    const site = db.get('SELECT * FROM sites WHERE id = ?', header.site_id);
    const partyTable = direction === 'input' ? 'suppliers' : 'customers';
    const party = db.get(`SELECT * FROM ${partyTable} WHERE id = ?`, direction === 'input' ? header.supplier_id : header.customer_id);
    if (direction === 'output' && site.country !== 'IN' && !party.country) throw bad('Customer country is required for a non-India site');
    const result = taxEngine.compute({
      seller: direction === 'input' ? party : site,
      buyer: direction === 'input' ? site : party,
      lines, date: header.date, direction
    });
    result.lines.forEach((line, i) => {
      Object.assign(lines[i], line);
      delete lines[i].kind;
    });
    data.subtotal = result.subtotal;
    data.tax = result.tax;
    data.total = result.total;
  };
}

const action = (key, label, permission, when, run, extra = {}) => ({ key, label, permission, when, run, ...extra });
/** Stage guards run before the state check so an out-of-order attempt always says which stage is missing. */
const guardOrder = key => (ctx, row) => stages.assertStage(row.id, key);
const guardLinked = (entity, key) => (ctx, row) => stages.linkedOrders(entity, row).forEach(id => stages.assertStage(id, key));
const is = (...s) => row => s.includes(row.status);
const set = (table, value, extra) => (ctx, row) => db.update(table, row.id, { status: value, ...(extra ? extra(row) : {}), version: row.version + 1 });

const RAISE = 'procurement.purchase_orders.raise';
/* Answering an allocation is for the receiving plant, not for head office. */
const receivingPlant = (ctx, row) => rbac.atSite(ctx.user, row.site_id) && rbac.scopes(ctx.user, 'procurement.purchase_orders.accept').has('site');
const answerable = row => row.allocation === 'pending' && row.status !== 'cancelled';

const bySite = { site: 't.site_id' };
const shared = { shared: true };

const R = {};
function define(key, def) {
  R[key] = { key, table: key, ops: ['create', 'edit', 'delete'], actions: [], search: [], shape: shared, ...def };
}

/* ---------- sales ---------- */
define('vehicles', {
  module: 'sales', perm: 'sales.sales_orders', label: 'Vehicles', title: 'name', search: ['name', 'plate'], shape: { site: 't.home_site_id' }, ops: [],
  fields: [F('plate', 'Plate'), F('name', 'Name'), F('type', 'Type'), F('photo', 'Photo'), F('capacity_kg', 'Capacity (kg)', 'number'), F('fuel_l_per_100km', 'Fuel per 100 km', 'number'), F('condition_pct', 'Condition (%)', 'number'), F('fixed_cost', 'Fixed cost', 'money'), F('driver', 'Driver'), status, ref('home_site_id', 'Home plant', 'sites'), F('summary', 'Summary')],
  list: ['name', 'plate', 'capacity_kg', 'home_site_id', 'status']
});
define('locations', {
  module: 'sales', perm: 'sales.customers', label: 'Locations', title: 'name', search: ['name', 'city'], ops: [],
  fields: [F('name', 'Name'), ref('customer_id', 'Customer', 'customers'), F('address', 'Address'), F('city', 'City'), F('state', 'State'), F('lat', 'Latitude', 'number'), F('lon', 'Longitude', 'number')],
  list: ['name', 'customer_id', 'city', 'address']
});

define('customers', {
  module: 'sales', perm: 'sales.customers', label: 'Customers', title: 'name', search: ['name', 'city', 'gstin'],
  fields: [F('name', 'Name', 'text', req), F('city', 'City'), F('state', 'State', 'text', { default: 'Maharashtra' }), sel('country', 'Country', ['IN', 'AE', 'GB', 'CD'], { required: true, default: user => db.val('SELECT country FROM sites WHERE id = ?', user.site_id) || 'IN' }), F('gstin', 'Tax ID'), F('address', 'Address'), F('email', 'Email', 'email'), F('phone', 'Phone'), F('credit_limit', 'Credit limit', 'money', { min: 0 })],
  compute(data, lines, before) {
    if (data.name != null && require('./names').sameCustomer(data.name)?.id !== before?.id && require('./names').sameCustomer(data.name)) throw conflict('This customer already exists');
  },
  list: ['name', 'city', 'state', 'credit_limit'], event: 'customers.created'
});

const editableDoc = row => row.status === 'draft';
const { discounted } = domain;
/* Only what the payment form asks for: a date or a direction sent along with it is ignored. */
const paymentInput = ({ amount, method, reference }) => ({ amount, method, reference });

define('quotations', {
  module: 'sales', perm: 'sales.quotations', label: 'Quotations', title: 'number', search: ['number'], shape: bySite, number: 'QT', pdf: true, editable: editableDoc,
  fields: [F('number', 'Number', 'text', ro), ref('customer_id', 'Customer', 'customers', req), site, F('date', 'Date', 'date', { default: today }), F('valid_until', 'Valid until', 'date'), F('discount_pct', 'Discount %', 'number', { min: 0, max: 90, default: 0 }), status, F('subtotal', 'Before tax', 'money', ro), F('tax', 'Tax', 'money', ro), F('total', 'Total', 'money', ro), F('notes', 'Notes', 'textarea')],
  lines: { table: 'quotation_lines', fields: lineFields() }, compute(data, lines, before) {
    if (before && !lines && data.discount_pct !== undefined && data.discount_pct !== before.discount_pct) throw bad('Send the lines with a new discount');
    data.discount_pct ??= before?.discount_pct ?? 0;
    finishedOnly(lines); totals('price')(data, lines, before); },
  list: ['number', 'customer_id', 'date', 'valid_until', 'discount_pct', 'total', 'status'],
  actions: [
    action('send', 'Mark as sent', 'edit', is('draft'), set('quotations', 'sent')),
    action('viewed', 'Customer has seen it', 'edit', is('sent'), set('quotations', 'viewed')),
    action('accept', 'Customer accepted', 'edit', is('sent', 'viewed'), set('quotations', 'accepted')),
    action('decline', 'Customer declined', 'edit', is('sent', 'viewed'), set('quotations', 'rejected')),
    action('convert', 'Convert to sales order', 'sales.sales_orders.create', is('accepted'), domain.convertQuotation)
  ]
});

define('sales_orders', {
  module: 'sales', perm: 'sales.sales_orders', label: 'Sales orders', title: 'number', search: ['number', 'external_ref'], shape: bySite, number: 'SO', pdf: true, editable: editableDoc,
  fields: [F('number', 'Number', 'text', ro), ref('customer_id', 'Customer', 'customers', req), site, F('date', 'Date', 'date', { default: today }), F('due_date', 'Due date', 'date'), status, F('total', 'Total', 'money', ro), F('external_ref', 'Customer reference', 'text'), F('source', 'Source', 'text', ro), F('settled_at', 'Settled', 'datetime', ro), F('notes', 'Notes', 'textarea')],
  lines: { table: 'so_lines', fields: [...lineFields(), F('recipe_version_id', 'Custom recipe', 'number')], extra: ['shipped_qty'] },
  compute(data, lines, before) {
    if (before && data.site_id && data.site_id !== before.site_id) throw bad('Use Set plant to move the order');
    // A line may follow an approved custom recipe of its own product; the standard recipe stays the default. It is fixed once the plant is chosen.
    for (const l of lines || []) {
      if (!l.recipe_version_id) { l.recipe_version_id = null; continue; }
      const v = db.get('SELECT product_id, kind, status FROM recipe_versions WHERE id = ?', Number(l.recipe_version_id));
      if (!v || v.status !== 'approved' || v.product_id !== Number(l.item_id)) throw bad('Choose an approved recipe of that product');
    }
    if (before && before.status !== 'draft' && lines) {
      const key = rows => rows.map(l => `${l.item_id}:${l.recipe_version_id || 0}`).sort().join();
      if (key(lines) !== key(db.all('SELECT item_id, recipe_version_id FROM so_lines WHERE parent_id = ?', before.id))) throw conflict('The recipe cannot change once the plant is assigned');
    }
    totals('price')(data, lines, before);
  },
  afterCreate(ctx, id, body) {
    require('./destinations').attach(ctx, id, body);
    domain.recipeRequest(ctx, id, body);
  },
  list: ['number', 'external_ref', 'customer_id', 'due_date', 'total', 'status'],
  extra: row => ({ reservations: require('./lifecycle').reservations(row.id) }),
  flow: ['draft', 'confirmed', 'allocated', 'part_dispatched', 'dispatched'],
  actions: [
    action('set_plant', 'Set plant', 'edit', row => row.status === 'confirmed' && !db.get("SELECT 1 FROM allocations WHERE sales_order_id=? UNION ALL SELECT 1 FROM order_links WHERE sales_order_id=? AND entity='work_orders'", row.id, row.id), domain.setPlant, { input: [ref('site_id', 'Plant', 'sites', req)] }),
    action('assign', 'Assign to plant', 'edit', is('draft'), domain.assignOrder, { input: [ref('site_id', 'Plant', 'sites', req)], note: 'The plant manager there is told at once.' }),
    action('confirm', 'Confirm order', 'edit', is('draft'), domain.confirmOrder),
    action('allocate', 'Allocate stock', 'fulfil', is('confirmed', 'part_dispatched'), domain.allocateOrder, { guard: guardOrder('laboratory'), input: [F('partial', 'Allow partial reservation', 'bool')] }),
    action('dispatch', 'Dispatch', 'fulfil', row => !!db.get('SELECT 1 FROM allocations WHERE sales_order_id=?', row.id) && ['confirmed','allocated','part_dispatched'].includes(row.status), domain.dispatchOrder,
      { guard: guardOrder('laboratory'), input: [F('transporter', 'Transporter'), F('vehicle', 'Vehicle'), F('driver', 'Driver'), F('expected_on', 'Expected delivery', 'date'), F('client_key', 'Reference')] }),
    action('close_short', 'Close short', 'approve', is('part_dispatched'), domain.closeShort, { input: [F('reason', 'Reason', 'text', req)] }),
    action('cancel', 'Cancel order', 'edit', is('draft', 'confirmed', 'allocated'), domain.cancelOrder, { danger: true }),
    action('settle', 'Settle order', 'finance.payments.create', row => row.status === 'dispatched' && !row.settled_at, domain.settleOrder,
      { guard: guardOrder('billing'), input: [F('note', 'Note')], note: 'Closes the order once it is shipped, paid and the costs agree with the ledger.' })
  ]
});

define('dispatches', {
  module: 'sales', perm: 'sales.sales_orders', label: 'Delivery notes', title: 'number', search: ['number'], shape: bySite, ops: [], pdf: true,
  fields: [F('number', 'Number'), ref('sales_order_id', 'Order', 'sales_orders'), site, F('date', 'Date', 'date'), status, F('transporter', 'Transporter'), F('vehicle', 'Vehicle'),
    F('driver', 'Driver'), F('expected_on', 'Expected delivery', 'date'), F('delivered_on', 'Delivered on', 'date'), F('received_by', 'Received by'),
    ref('invoice_id', 'Invoice', 'invoices'), ref('freight_expense_id', 'Freight expense', 'expenses')],
  list: ['number', 'sales_order_id', 'site_id', 'date', 'status'],
  lines: { table: 'dispatch_lines', parent: 'dispatch_id', fields: [ref('lot_id', 'Batch', 'lots'), F('qty', 'Quantity', 'number')] },
  actions: [
    action('deliver', 'Record delivery', 'fulfil', is('dispatched'), (ctx, row, input) => {
      if (row.vehicle_id) db.run("UPDATE vehicles SET status='available',version=version+1 WHERE id=? AND status='in_transit'",row.vehicle_id);
      db.update('dispatches', row.id, { status: 'delivered', delivered_on: input.delivered_on, received_by: input.received_by.trim(), version: row.version + 1 });
    }, { input: [F('delivered_on', 'Delivered on', 'date', req), F('received_by', 'Received by', 'text', req)] }),
    action('freight', 'Record freight', 'finance.expenses.create', row => !row.freight_expense_id, domain.freight, { input: [F('amount', 'Amount', 'number', { ...req, money: true }), F('note', 'Supplier note')] })
  ]
});

define('invoices', {
  module: 'sales', perm: 'sales.invoices', label: 'Invoices', title: 'number', search: ['number'], shape: bySite, ops: [], pdf: true,
  fields: [F('number', 'Number'), ref('customer_id', 'Customer', 'customers'), site, F('date', 'Date', 'date'), F('due_date', 'Due date', 'date'), F('currency', 'Currency'), F('fx_rate', 'FX rate to base currency', 'number'), F('usd_rate', 'USD rate', 'number'), F('excise', 'Excise', 'money'), F('fiscal_status', 'Fiscal certification'), F('subtotal', 'Taxable value', 'money'), F('cgst', 'CGST', 'money'), F('sgst', 'SGST', 'money'), F('igst', 'IGST', 'money'), F('total', 'Total', 'money'), F('paid', 'Received', 'money'), status],
  list: ['number', 'customer_id', 'date', 'due_date', 'currency', 'total', 'paid', 'status'],
  lineSql: 'SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY id',
  lineView: lineFields(),
  actions: [
    action('receipt', 'Record receipt', 'finance.payments.create', is('open', 'partial'), (ctx, row, input) => domain.pay(ctx, { ...paymentInput(input), direction: 'in', doc: row }),
      { input: [F('amount', 'Amount received', 'number', { ...req, money: true }), sel('method', 'Method', ['bank', 'upi', 'cheque', 'cash']), F('reference', 'Reference')] })
  ]
});

/* ---------- procurement ---------- */
define('suppliers', {
  module: 'procurement', perm: 'procurement.suppliers', label: 'Suppliers', title: 'name', search: ['name', 'city', 'gstin'],
  fields: [F('name', 'Name', 'text', req), F('city', 'City'), F('state', 'State'), sel('country', 'Country', ['IN', 'AE', 'GB', 'CD'], { default: 'IN' }), F('gstin', 'Tax ID (GSTIN/TRN/VAT no.)'), F('email', 'Email', 'email'), F('phone', 'Phone')],
  list: ['name', 'city', 'email', 'phone']
});

define('purchase_orders', {
  module: 'procurement', perm: 'procurement.purchase_orders', label: 'Purchase orders', title: 'number', search: ['number'], shape: bySite, number: 'PO', pdf: true, editable: editableDoc,
  statusOptions: { allocation: ['pending', 'accepted', 'rejected'] },
  fields: [F('number', 'Number', 'text', ro), ref('supplier_id', 'Supplier', 'suppliers', req), site, F('date', 'Date', 'date', { default: today }), F('expected_date', 'Expected', 'date'), status, F('allocation', 'Plant response', 'status', ro), F('allocation_note', 'Plant reason', 'text', ro), F('total', 'Total', 'money', ro), F('received_value', 'Received value', 'money', ro), F('paid', 'Paid', 'money', ro), F('notes', 'Notes', 'textarea')],
  lines: { table: 'po_lines', fields: lineFields(), extra: ['received_qty'] },
  compute(data, lines, before) {
    if (before && data.site_id !== undefined && data.site_id !== before.site_id) throw bad('Only an allocation can move a purchase order to another plant');
    totals('std_cost', 'input')(data, lines, before);
  },
  list: ['number', 'supplier_id', 'expected_date', 'total', 'status', 'allocation'],
  flow: ['draft', 'pending_approval', 'approved', 'part_received', 'received'],
  actions: [
    action('submit', 'Submit for approval', RAISE, is('draft'), domain.submitPurchaseOrder),
    action('allocate', 'Allocate to plant', 'procurement.purchase_orders.allocate', is('draft', 'pending_approval', 'approved', 'rejected'), domain.allocatePurchaseOrder,
      { input: [ref('site_id', 'Plant', 'sites', req)], note: 'The plant manager there is asked to accept it.' }),
    action('accept', 'Accept allocation', 'procurement.purchase_orders.accept', answerable, domain.acceptAllocation, { allow: receivingPlant }),
    action('decline', 'Reject allocation', 'procurement.purchase_orders.accept', answerable, domain.rejectAllocation,
      { allow: receivingPlant, danger: true, input: [F('reason', 'Reason', 'text', req)] }),
    action('receive', 'Receive goods', 'procurement.goods_receipts.create', row => ['approved', 'part_received'].includes(row.status) && !['pending', 'rejected'].includes(row.allocation), domain.receivePurchaseOrder,
      { guard: (ctx, row) => { if (!['approved', 'part_received'].includes(row.status) && stages.linkedOrders('purchase_orders', row).length) throw locked('Finance must approve the purchase first'); },
        input: [F('quantities', 'Receipt lines', 'po_receipt')], note: 'Enter the quantity and supplier lot for each line received. Goods wait in quarantine until Quality releases them.' }),
    action('pay', 'Pay supplier', 'finance.payments.create', row => row.received_value > row.paid, (ctx, row, input) => bills.paySupplier(ctx, row, paymentInput(input)),
      { input: [F('amount', 'Amount', 'number', { ...req, money: true }), sel('method', 'Method', ['bank', 'upi', 'cheque']), F('reference', 'Reference')] }),
    action('cancel', 'Cancel', 'edit', is('draft', 'rejected', 'approved'), set('purchase_orders', 'cancelled'),
      // Only whoever raises purchase orders (the Managing Director) cancels one.
      { danger: true, allow: ctx => rbac.can(ctx.user, RAISE) })
  ]
});

define('supplier_bills', {
  module: 'finance', perm: 'finance.bills', label: 'Supplier bills', title: 'number', number: 'SB', search: ['number', 'bill_no'], shape: bySite, ops: ['create','edit'],
  fields: [F('number', 'Number', 'text', ro), F('bill_no', 'Supplier bill number', 'text', req), ref('purchase_order_id', 'Purchase order', 'purchase_orders', req),
    ref('supplier_id', 'Supplier', 'suppliers', ro), ref('site_id', 'Site', 'sites', ro), F('date', 'Date', 'date', { default: today }), F('due_date', 'Due date', 'date'),
    F('amount', 'Amount', 'money', { ...req, positive: true }), status, F('note', 'Note')],
  list: ['number','bill_no','purchase_order_id','supplier_id','amount','status'],
  compute: bills.compute
});

/* ---------- inventory ---------- */
define('items', {
  module: 'inventory', perm: 'inventory.items', label: 'Items', title: 'name', search: ['code', 'name'],
  fields: [F('code', 'Code', 'text', req), F('name', 'Name', 'text', req), sel('kind', 'Kind', ['raw', 'pack', 'finished', 'spare', 'utility'], req), F('uom', 'Unit', 'text', req),
    F('reorder_point', 'Reorder point', 'number', { min: 0 }), F('moq', 'Minimum order', 'number', { min: 0 }), F('lead_days', 'Lead days', 'number', { min: 0, integer: true }),
    F('std_cost', 'Standard cost', 'money', { min: 0, secret: 'inventory.cost.view' }), F('price', 'List price', 'money', { min: 0 }), F('hsn', 'HSN'), F('category', 'Excise category'), F('excise_rate', 'Excise %', 'number', { min: 0 }), F('gst_rate', 'Tax rate %', 'number', { min: 0, max: 40 }),
    F('shelf_life_days', 'Shelf life (days)', 'number', { min: 0, integer: true }), ref('supplier_id', 'Preferred supplier', 'suppliers')],
  compute(data, lines, before) {
    if (!before) {
      if (data.excise_rate == null) delete data.excise_rate;
      domain.defaultItemExcise(data);
    }
  },
  computed: { on_hand: { label: 'On hand', type: 'stock', sql: "(SELECT ROUND(COALESCE(SUM(qty),0),3) FROM lots l WHERE l.item_id = t.id AND l.status = 'available' AND {lotScope})" } },
  list: ['code', 'name', 'kind', 'on_hand', 'uom', 'reorder_point']
});

define('lots', {
  module: 'inventory', perm: 'inventory.lots', label: 'Stock lots', title: 'code', search: ['code'], shape: bySite, ops: [],
  fields: [F('code', 'Lot'), ref('item_id', 'Item', 'items'), site, F('qty', 'Quantity', 'number'), status, F('made_on', 'Made / received', 'date'), F('expires_on', 'Expires', 'date')],
  list: ['code', 'item_id', 'site_id', 'qty', 'status', 'expires_on'],
  actions: [
    action('adjust', 'Adjust stock', 'edit', () => true, (ctx, lot, input) => { domain.adjustLot(ctx, lot, input.counted, input.reason); },
      { input: [F('counted', 'Counted quantity', 'number', req), F('reason', 'Reason', 'text', req)] }),
    action('block', 'Block lot (recall)', 'quality.inspections.approve', row => row.status !== 'blocked', (ctx, lot) => db.run("UPDATE lots SET status = 'blocked' WHERE id = ?", lot.id), { danger: true }),
    action('unblock', 'Return to quarantine', 'quality.inspections.approve', is('blocked'), (ctx, lot) => db.run("UPDATE lots SET status = 'quarantine' WHERE id = ?", lot.id))
  ]
});

define('stock_moves', {
  module: 'inventory', perm: 'inventory.moves', label: 'Stock movements', title: 'id', search: ['reason'], shape: bySite, ops: [],
  fields: [F('at', 'When', 'datetime'), ref('lot_id', 'Lot', 'lots'), ref('item_id', 'Item', 'items'), site, F('qty', 'Quantity', 'number'), F('reason', 'Reason')],
  list: ['at', 'item_id', 'lot_id', 'qty', 'reason']
});

/* ---------- production ---------- */
define('production_lines', {
  module: 'production', perm: 'production.lines', label: 'Lines', title: 'name', search: ['code', 'name'], shape: bySite,
  fields: [F('code', 'Code', 'text', req), F('name', 'Name', 'text', req), site, F('rated_per_hour', 'Rated per hour', 'number', { min: 0, integer: true }), F('conversion_cost', 'Conversion cost per unit', 'money', { min: 0 })],
  list: ['code', 'name', 'site_id', 'rated_per_hour']
});

define('bom_lines', {
  module: 'production', perm: 'production.bom', ops: [], label: 'Bills of materials', title: 'id',
  fields: [ref('product_id', 'Product', 'items', req), ref('component_id', 'Component', 'items', req), F('qty_per_unit', 'Quantity per unit', 'number', { required: true, positive: true }),
    F('waste_pct', 'Waste %', 'number', { min: 0, max: 50 }), sel('stage', 'Stage', ['syrup', 'blend', 'fill', 'pack', 'utility']), F('note', 'Note')],
  list: ['product_id', 'component_id', 'qty_per_unit', 'waste_pct', 'stage']
});

define('work_orders', {
  module: 'production', perm: 'production.work_orders', label: 'Work orders', title: 'number', search: ['number'], shape: { site: 't.site_id', owner: 't.assignee_id' }, number: 'WO',
  editable: row => ['planned', 'released'].includes(row.status),
  fields: [F('number', 'Number', 'text', ro), ref('product_id', 'Product', 'items', req), ref('line_id', 'Line', 'production_lines', req), site, F('planned_date', 'Planned date', 'date', { default: today }),
    F('qty_planned', 'Planned quantity', 'number', { required: true, positive: true }), F('qty_good', 'Good quantity', 'number', ro), ref('assignee_id', 'Assigned to', 'people'), ref('sales_order_id', 'Sales order', 'sales_orders', { virtual: true }), F('shift','Shift'), ref('supervisor_id','Supervisor','people'), F('planned_end','Planned end','date'), F('recipe_version_id','Recipe version','number',ro), F('recipe_basis','Recipe basis','text',ro), status, ref('lot_id', 'Output lot', 'lots', ro)],
  compute(data, lines, before) {
    const m = { ...before, ...data };
    if (before?.recipe_version_id && (m.product_id !== before.product_id || m.site_id !== before.site_id)) throw conflict('The released recipe and plant are fixed');
    if (db.val('SELECT site_id FROM production_lines WHERE id = ?', m.line_id) !== m.site_id) throw bad('That line is at another site');
    if (db.val('SELECT kind FROM items WHERE id = ?', m.product_id) !== 'finished') throw bad('Choose a finished product');
  },
  list: ['number', 'product_id', 'line_id', 'planned_date', 'qty_planned', 'status'],
  flow: ['planned', 'released', 'in_progress', 'completed'],
  extra: row => (['planned', 'in_progress'].includes(row.status) ? { materials: domain.materialCheck(row).map(({ component_id, name, uom, need, have, short }) => ({ component_id, name, uom, need, have, short })) } : {}),
  actions: [
    action('release', 'Release to floor', 'release', is('planned'), domain.releaseWorkOrder, { guard: guardLinked('work_orders', 'incoming') }),
    action('start', 'Accept and start', 'edit', is('released'), set('work_orders', 'in_progress'), { guard: guardLinked('work_orders', 'incoming') }),
    action('complete', 'Complete', 'edit', is('in_progress'), domain.completeWorkOrder, { input: [F('qty_good', 'Good quantity', 'number', req), F('qty_rejected', 'Rejected', 'number'), F('qty_rework', 'Rework', 'number'), F('downtime_min', 'Downtime (minutes)', 'number'), F('deviation_note', 'Deviation note'), F('used', 'Material used', 'component_usage')], note: 'Enter actual quantities by component, or leave them blank to use the recipe for good and rejected output.' }),
    action('cancel', 'Cancel', 'delete', is('planned', 'released'), set('work_orders', 'cancelled'), { danger: true })
  ]
});

/* ---------- quality ---------- */
define('specs', {
  module: 'quality', perm: 'quality.specs', label: 'Specifications', title: 'id',
  fields: [ref('product_id', 'Product', 'items', req), ...[['brix', 'Brix'], ['co2', 'CO₂'], ['ph', 'pH'], ['fill', 'Fill ml']].flatMap(([k, n]) => [F(k + '_min', n + ' min', 'number'), F(k + '_max', n + ' max', 'number')])],
  list: ['product_id', 'brix_min', 'brix_max', 'ph_min', 'ph_max']
});

const judge = (data, lines, before) => {
  const merged = { micro: 'pending', ...before, ...data };
  if (merged.kind === 'incoming') {
    const checks = [merged.appearance, merged.quantity_ok, merged.certificate_ok];
    data.result = checks.includes('fail') ? 'fail' : checks.every(c => c === 'pass') ? 'pass' : 'pending';
  } else data.result = domain.evaluate(merged).result;
};

define('inspections', {
  module: 'quality', perm: 'quality.inspections', ops: ['create','edit'], label: 'Inspections', title: 'id', shape: bySite,
  // Once the lot has left quarantine the reading is a signed record.
  editable: row => db.val('SELECT status FROM lots WHERE id = ?', row.lot_id) === 'quarantine',
  fields: [ref('lot_id', 'Lot', 'lots', req), site, F('kind', 'Kind', 'text', ro), F('date', 'Date', 'date', { default: today }), sel('appearance', 'Appearance', ['pass', 'fail']), sel('quantity_ok', 'Quantity as delivered', ['pass', 'fail']), sel('certificate_ok', 'Supplier certificate', ['pass', 'fail']), F('brix', 'Brix', 'number'), F('co2', 'CO₂ vol', 'number'), F('ph', 'pH', 'number'), F('fill_ml', 'Fill ml', 'number'),
    sel('micro', 'Micro', ['pending', 'pass', 'fail'], { default: 'pending' }), F('result', 'Result', 'status', ro), F('note', 'Note', 'textarea')],
  compute(data, lines, before) {
    if (data.date > today()) throw bad('Inspection date cannot be in the future');
    const lotId = data.lot_id ?? before?.lot_id;
    const lot = db.get('SELECT l.site_id, i.kind FROM lots l JOIN items i ON i.id = l.item_id WHERE l.id = ?', lotId);
    if (lot.site_id !== (data.site_id ?? before?.site_id)) throw bad('That lot is at another site');
    // What is being inspected decides the checks: delivered materials against the delivery, finished batches against the specification.
    data.kind = ['raw', 'pack'].includes(lot.kind) ? 'incoming' : 'batch';
    judge(data, lines, before);
  },
  defaults: ctx => ({ inspector_id: ctx.user.id }),
  list: ['id', 'lot_id', 'date', 'micro', 'result'],
  actions: [
    action('release', 'Release lot', 'approve', row => row.result === 'pass' && !row.released_by, domain.releaseLot, { input: [F('reason', 'Release reason')] }),
    action('reject', 'Block lot and open deviation', 'approve', row => row.result === 'fail', domain.rejectLot,
      { danger: true, input: [F('reason', 'Reason (required for a delivery)')], note: 'A rejected delivery leaves stock and the supplier\'s account, so the supplier can replace it.' })
  ]
});

define('deviations', {
  module: 'quality', perm: 'quality.deviations', label: 'Deviations', title: 'number', search: ['number', 'title'], shape: bySite, number: 'DV',
  editable: row => row.status !== 'closed',
  fields: [F('number', 'Number', 'text', ro), F('title', 'Issue', 'text', req), site, ref('lot_id', 'Lot', 'lots'), ref('owner_id', 'Owner', 'people'), F('due_date', 'Due', 'date'), status, F('root_cause', 'Root cause', 'textarea'), F('capa', 'Corrective action', 'textarea')],
  list: ['number', 'title', 'due_date', 'status'],
  actions: [
    action('close', 'Close', 'approve', is('open', 'investigating'), (ctx, row) => {
      if (!row.root_cause || !row.capa) throw conflict('Record the root cause and corrective action first');
      set('deviations', 'closed')(ctx, row);
    })
  ]
});

/* ---------- maintenance ---------- */
define('assets', {
  module: 'maintenance', perm: 'maintenance.assets', label: 'Assets', title: 'name', search: ['code', 'name'], shape: bySite,
  fields: [F('code', 'Code', 'text', req), F('name', 'Name', 'text', req), site, ref('line_id', 'Line', 'production_lines'), F('health', 'Health %', 'number', { min: 0, max: 100, integer: true }), F('pm_interval_days', 'Service every (days)', 'number', { min: 1, integer: true }), F('next_pm_date', 'Next service', 'date')],
  list: ['code', 'name', 'line_id', 'health', 'next_pm_date']
});

define('tickets', {
  module: 'maintenance', perm: 'maintenance.tickets', label: 'Maintenance tickets', title: 'number', search: ['number', 'issue'], shape: { site: 't.site_id', owner: 't.assignee_id' }, number: 'MT',
  editable: row => row.status !== 'closed',
  fields: [F('number', 'Number', 'text', ro), ref('asset_id', 'Asset', 'assets', req), site, sel('type', 'Type', ['breakdown', 'preventive', 'inspection'], req), F('issue', 'Issue', 'text', req), ref('assignee_id', 'Technician', 'people'), status, F('opened_at', 'Opened', 'datetime', ro), F('closed_at', 'Closed', 'datetime', ro), F('resolution', 'Resolution', 'textarea')],
  defaults: () => ({ opened_at: nowIso() }),
  compute(data, lines, before) {
    const assetId = data.asset_id ?? before?.asset_id;
    if (db.val('SELECT site_id FROM assets WHERE id = ?', assetId) !== (data.site_id ?? before?.site_id)) throw bad('That asset is at another site');
  },
  list: ['number', 'asset_id', 'type', 'issue', 'assignee_id', 'status'],
  flow: ['open', 'in_progress', 'closed'],
  actions: [
    action('start', 'Start work', 'edit', is('open'), (ctx, row) => db.update('tickets', row.id, { status: 'in_progress', assignee_id: row.assignee_id || ctx.user.id, version: row.version + 1 })),
    action('close', 'Close ticket', 'edit', is('in_progress'), (ctx, row, input) => {
      db.update('tickets', row.id, { status: 'closed', closed_at: nowIso(), resolution: input.resolution, version: row.version + 1 });
      if (row.type === 'preventive') {
        db.run("UPDATE assets SET next_pm_date = date(?, '+' || pm_interval_days || ' days'), health = 100, version = version + 1 WHERE id = ?", today(), row.asset_id);
      }
    }, { input: [F('resolution', 'What was done', 'textarea', req)] })
  ]
});

/* ---------- people and operations ---------- */
const byPerson = { site: 't.site_id', department: 't.department_id', owner: '(SELECT user_id FROM employees e WHERE e.id = t.employee_id)' };

const payslipOwners = new WeakMap();
const ownPayslip = (user, row) => {
  if (!row?.employee_id) return false;
  let owner = payslipOwners.get(row);
  if (owner === undefined) {
    owner = db.val('SELECT user_id FROM employees WHERE id = ?', row.employee_id) ?? null;
    payslipOwners.set(row, owner);
  }
  return owner === user.id;
};

/** Site and department always follow the employee, never the request body. */
function fromEmployee(data, lines, before) {
  const id = data.employee_id ?? before?.employee_id;
  const e = db.get('SELECT site_id, department_id FROM employees WHERE id = ?', id);
  data.site_id = e.site_id;
  data.department_id = e.department_id;
}

define('employees', {
  module: 'hr', perm: 'hr.employees', label: 'Employees', title: 'name', search: ['code', 'name', 'designation'], shape: { site: 't.site_id', department: 't.department_id', owner: 't.user_id' },
  fields: [F('code', 'Code', 'text', req), F('name', 'Name', 'text', req), site, ref('department_id', 'Department', 'departments', req), F('designation', 'Designation'), F('join_date', 'Joined', 'date'),
    F('monthly_salary', 'Monthly salary', 'money', { min: 0, secret: 'hr.salary.view' }), F('bank_account', 'Bank account', 'text', { secret: 'hr.salary.view' }), ref('user_id', 'Login account', 'people'), F('active', 'Active', 'bool', { default: 1 })],
  list: ['code', 'name', 'department_id', 'site_id', 'designation', 'active']
});

define('attendance', {
  module: 'hr', perm: 'hr.attendance', label: 'Attendance', title: 'date', shape: byPerson,
  fields: [ref('employee_id', 'Employee', 'employees', req), F('date', 'Date', 'date', { required: true, default: today }), F('check_in', 'In (HH:MM)', 'time'), F('check_out', 'Out (HH:MM)', 'time'), sel('status', 'Status', ['present', 'half_day', 'absent', 'leave', 'unpaid_leave'], { default: 'present' })],
  compute: fromEmployee,
  list: ['date', 'employee_id', 'check_in', 'check_out', 'status']
});

define('leave', {
  table: 'leave_requests', module: 'hr', perm: 'hr.leave', label: 'Leave', title: 'from_date', shape: byPerson, editable: editableDoc,
  fields: [ref('employee_id', 'Employee', 'employees', req), F('from_date', 'From', 'date', req), F('to_date', 'To', 'date', req), sel('type', 'Type', ['casual', 'sick', 'earned', 'unpaid'], req), F('reason', 'Reason', 'textarea'), status],
  compute(data, lines, before) {
    const m = { ...before, ...data };
    if (m.to_date < m.from_date) throw bad('End date is before start date');
    if ((Date.parse(m.to_date) - Date.parse(m.from_date)) / 864e5 > 60) throw bad('A request can cover at most 60 days');
    fromEmployee(data, lines, before);
  },
  list: ['employee_id', 'from_date', 'to_date', 'type', 'status'],
  actions: [action('submit', 'Submit for approval', 'edit', is('draft'), (ctx, row) => {
    const name = db.val('SELECT name FROM employees WHERE id = ?', row.employee_id);
    domain.requestApproval(ctx, 'leave_requests', row, `Leave for ${name}, ${row.from_date} to ${row.to_date}`);
  })]
});

define('tasks', {
  module: 'operations', perm: 'operations.tasks', label: 'Tasks', title: 'title', search: ['title'], shape: { site: 't.site_id', department: 't.department_id', owner: 't.assignee_id' },
  fields: [F('title', 'Task', 'text', req), site, ref('department_id', 'Department', 'departments', { from: 'department_id' }), ref('assignee_id', 'Assigned to', 'people'), F('due_date', 'Due', 'date'), status, F('instructions', 'Work instructions', 'textarea')],
  list: ['title', 'assignee_id', 'due_date', 'status'],
  actions: [
    action('start', 'Start', 'progress', is('open'), set('tasks', 'in_progress')),
    action('done', 'Mark done', 'progress', is('open', 'in_progress'), set('tasks', 'done'))
  ]
});

define('payroll_runs', {
  module: 'hr', perm: 'hr.payroll', label: 'Payroll runs', title: 'number', search: ['number', 'period'], shape: bySite, number: 'PR', editable: editableDoc,
  fields: [F('number', 'Number', 'text', ro), F('period', 'Month (YYYY-MM)', 'month', req), site, status, F('total', 'Net total', 'money', ro)],
  list: ['number', 'period', 'site_id', 'total', 'status'],
  actions: [
    action('build', 'Calculate payslips', 'edit', is('draft'), domain.buildPayroll),
    action('submit', 'Submit for approval', 'edit', row => row.status === 'draft' && row.total > 0, (ctx, row) => domain.requestApproval(ctx, 'payroll_runs', row, `Payroll ${row.period}`, row.total)),
    action('pay', 'Mark salaries paid', 'finance.payments.create', is('approved'), domain.payPayroll)
  ]
});

define('payslips', {
  module: 'hr', perm: 'hr.payslips', label: 'Payslips', title: 'id', shape: byPerson, ops: [], pdf: true,
  fields: [ref('run_id', 'Run', 'payroll_runs'), ref('employee_id', 'Employee', 'employees'), F('gross', 'Gross', 'money', { secret: 'hr.salary.view', secretVisible: ownPayslip }), F('unpaid_days', 'Unpaid days', 'number'), F('deductions', 'Deductions', 'money', { secret: 'hr.salary.view', secretVisible: ownPayslip }), F('net', 'Net pay', 'money', { secret: 'hr.salary.view', secretVisible: ownPayslip })],
  list: ['run_id', 'employee_id', 'gross', 'unpaid_days', 'net'],
  // Employees only see their own payslip once the run has been approved.
  where: user => "(SELECT status FROM payroll_runs p WHERE p.id = t.run_id) IN('approved','paid')"
});

/* ---------- finance ---------- */
define('expenses', {
  module: 'finance', perm: 'finance.expenses', label: 'Plant expenses', title: 'number', search: ['number', 'description'], shape: { site: 't.site_id', department: 't.department_id', owner: 't.created_by' }, number: 'EX', editable: editableDoc,
  fields: [F('number', 'Number', 'text', ro), F('date', 'Date', 'date', { default: today }), ref('account_id', 'Category', 'accounts', req), F('amount', 'Amount', 'money', { required: true, positive: true }), F('description', 'Description', 'text', req), site, ref('department_id', 'Department', 'departments', { from: 'department_id' }), ref('sales_order_id', 'Order', 'sales_orders', ro), F('stage', 'Step', 'text', ro), ref('supplier_id', 'Paid to', 'suppliers', ro), ref('purchase_order_id', 'Purchase order', 'purchase_orders', ro), F('paid_from', 'Paid from', 'text', ro), F('tax', 'VAT', 'money', ro), F('estimate', 'Freight estimate with VAT', 'money', ro), F('tax_type', 'Tax', 'text', ro), ref('employee_id', 'Spent by', 'employees', ro), ref('customer_id', 'Bill to', 'customers', ro), F('notes', 'Notes', 'textarea'), ref('service_invoice_id', 'Recharged on', 'service_invoices', ro), status],
  compute(data) {
    if (data.account_id && db.val('SELECT type FROM accounts WHERE id = ?', data.account_id) !== 'expense') throw bad('Choose an expense account');
  },
  list: ['number', 'date', 'account_id', 'description', 'sales_order_id', 'stage', 'amount', 'status'],
  actions: [
    action('submit', 'Submit', 'edit', is('draft'), (ctx, row) => domain.requestApproval(ctx, 'expenses', row, `Expense ${row.number}: ${row.description}`, row.amount)),
    action('deduct', 'Deduct freight', 'finance.payments.create', row => row.status === 'approved' && row.kind === 'inbound_freight', (ctx, row, input) => require('./inbound-freight').deduct(ctx, row.id, input),
      { input: [F('amount', 'Amount the carrier charged, before VAT', 'number', { ...req, money: true })], note: 'The plant approved this estimate. The amount leaves the bank now.' }),
    action('pay', 'Mark paid', 'finance.payments.create', row => row.status === 'approved' && row.kind !== 'inbound_freight', (ctx, row) => {
      set('expenses', 'paid')(ctx, row);
      domain.post(ctx, { memo: `Expense paid ${row.number}`, refType: 'expenses', refId: row.id, siteId: row.site_id, lines: [['2300', row.amount, 0], ['1000', 0, row.amount]] });
    }),
    action('recharge', 'Recharge to a customer', 'finance.payments.create', row => ['approved', 'paid'].includes(row.status) && !row.service_invoice_id, (ctx, row, input) => require('./accounting').recharge(ctx, row, input),
      { input: [ref('customer_id', 'Customer', 'customers', req)], note: 'Creates a draft invoice for this expense.' })
  ]
});

/* Money outside the order flow. The rules are in accounting.js. */
const book = () => require('./accounting');
const canPay = 'finance.payments.create';

define('incomes', {
  module: 'finance', perm: 'finance.payments', label: 'Other income', title: 'number', number: 'IN', search: ['number', 'source', 'reference'], shape: bySite, ops: ['create'],
  fields: [F('number', 'Number', 'text', ro), F('date', 'Date', 'date', { default: today }), F('source', 'Received for', 'text', req), ref('customer_id', 'From customer', 'customers'), ref('sales_order_id', 'Order', 'sales_orders'), ref('account_id', 'Category', 'accounts', req),
    F('amount', 'Amount', 'money', { required: true, positive: true }), sel('method', 'Method', ['bank', 'mobile money', 'cheque', 'cash'], { default: 'bank' }), F('reference', 'Reference'), site, F('notes', 'Notes', 'textarea')],
  compute(data) { book().checkIncome(data); }, afterCreate: (ctx, id) => book().postIncome(ctx, id),
  list: ['number', 'date', 'source', 'customer_id', 'account_id', 'amount', 'method']
});

define('time_entries', {
  module: 'finance', perm: 'finance.payments', label: 'Billable hours', title: 'description', search: ['description'], shape: bySite, editable: row => row.status === 'open',
  fields: [F('date', 'Date', 'date', { default: today }), ref('employee_id', 'Employee', 'employees', req), ref('customer_id', 'Customer', 'customers', req), ref('sales_order_id', 'Order', 'sales_orders'), F('description', 'Work done', 'text', req),
    F('hours', 'Hours', 'number', { required: true, positive: true, max: 24 }), F('rate', 'Rate per hour', 'money', { required: true, positive: true }), site, status, ref('invoice_id', 'Invoice', 'service_invoices', ro)],
  list: ['date', 'employee_id', 'customer_id', 'description', 'hours', 'rate', 'status']
});

define('service_invoices', {
  module: 'finance', perm: 'finance.payments', label: 'Service and bonus invoices', title: 'number', number: 'SI', search: ['number'], shape: bySite, editable: editableDoc,
  fields: [F('number', 'Number', 'text', ro), sel('type', 'Type', ['hourly', 'bonus', 'expense', 'other'], req), ref('customer_id', 'Customer', 'customers'), ref('employee_id', 'Employee', 'employees'), ref('sales_order_id', 'Order', 'sales_orders'), site,
    F('date', 'Date', 'date', { default: today }), F('due_date', 'Due date', 'date'), F('discount_pct', 'Discount %', 'number', { min: 0, max: 90, default: 0 }), F('tax_rate', 'Tax rate %', 'number', { min: 0, max: 40, default: 0 }),
    F('subtotal', 'Before tax', 'money', ro), F('tax', 'Tax', 'money', ro), F('total', 'Total', 'money', ro), F('paid', 'Paid', 'money', ro), status, F('notes', 'Notes', 'textarea')],
  lines: { table: 'service_invoice_lines', fields: [F('description', 'Description', 'text', req), F('qty', 'Quantity', 'number', { required: true, positive: true }), F('unit_price', 'Unit price', 'money', { required: true, min: 0 })] },
  compute: (data, lines, before) => book().priceInvoice(data, lines, before),
  list: ['number', 'type', 'customer_id', 'employee_id', 'date', 'due_date', 'total', 'paid', 'status'],
  actions: [
    action('issue', 'Issue invoice', canPay, is('draft'), (ctx, row) => book().issue(ctx, row), { allow: (ctx, row) => row.type !== 'bonus' || ctx.user.level === 1, note: 'A bonus is issued by the Managing Director.' }),
    action('settle', 'Record payment', canPay, is('sent', 'partial'), (ctx, row, input) => book().settle(ctx, row, input), { input: [F('amount', 'Amount', 'number', { ...req, money: true }), sel('method', 'Method', ['bank', 'mobile money', 'cash', 'cheque', 'card'], { default: 'bank' })] }),
    action('void', 'Void', canPay, row => row.status === 'draft' || (row.status === 'sent' && !row.paid), (ctx, row) => book().voidInvoice(ctx, row), { danger: true })
  ]
});

define('recurring_items', {
  module: 'finance', perm: 'finance.payments', label: 'Recurring items', title: 'name', search: ['name'], shape: bySite,
  fields: [F('name', 'Name', 'text', req), sel('kind', 'Creates', ['expense', 'invoice'], req), ref('account_id', 'Expense category', 'accounts', { showFor: ['expense'] }), ref('supplier_id', 'Paid to', 'suppliers', { showFor: ['expense'] }), ref('customer_id', 'Customer', 'customers', { showFor: ['invoice'] }),
    F('amount', 'Amount', 'money', { required: true, positive: true }), sel('frequency', 'Repeats', ['weekly', 'monthly', 'quarterly'], { default: 'monthly' }), F('next_date', 'Next date', 'date', { required: true, default: today }), F('active', 'Active', 'bool', { default: 1 }), site, F('last_created', 'Last created', 'date', ro)],
  compute: (data, lines, before) => book().checkRecurring(data, before),
  list: ['name', 'kind', 'amount', 'frequency', 'next_date', 'active'],
  actions: [action('run', 'Create now', canPay, row => Boolean(row.active), (ctx, row) => book().runRecurring(ctx, row))]
});

define('tags', {
  module: 'finance', perm: 'finance.payments', label: 'Tags', title: 'name', search: ['name'],
  fields: [F('name', 'Name', 'text', req), sel('color', 'Colour', ['blue', 'green', 'amber', 'red', 'violet', 'pink', 'teal', 'grey'], { default: 'blue' })],
  list: ['name', 'color']
});

define('budgets', {
  module: 'finance', perm: 'finance.statements', label: 'Budgets', title: 'period', search: ['period'],
  fields: [F('period', 'Month (YYYY-MM)', 'month', req), ref('account_id', 'Category', 'accounts', req), F('amount', 'Budget', 'money', { required: true, positive: true }), F('note', 'Note')],
  compute(data) { if (data.account_id && db.val('SELECT type FROM accounts WHERE id = ?', data.account_id) !== 'expense') throw bad('Choose an expense account'); },
  list: ['period', 'account_id', 'amount', 'note']
});

define('payments', {
  module: 'finance', perm: 'finance.payments', label: 'Payments', title: 'number', search: ['number', 'reference'], shape: bySite, ops: [],
  fields: [F('number', 'Number'), F('date', 'Date', 'date'), F('direction', 'Direction'), ref('invoice_id', 'Invoice', 'invoices'), ref('purchase_order_id', 'Purchase order', 'purchase_orders'), F('amount', 'Amount', 'money'), F('method', 'Method'), F('reference', 'Reference')],
  list: ['number', 'date', 'direction', 'amount', 'method']
});

define('accounts', {
  module: 'finance', perm: 'finance.accounts', label: 'Chart of accounts', title: 'name', search: ['code', 'name'],
  // Expense claimants need the category list without seeing the ledger.
  lookup: ['finance.expenses.create'],
  // A company on CDF does not see the Indian GST and other-regime VAT accounts until they carry postings.
  where: () => (fx.base() === 'CDF'
    ? "(t.code NOT IN ('1300','2100','1310','2110') OR EXISTS (SELECT 1 FROM journal_lines jl WHERE jl.account_id = t.id))" : '1'),
  fields: [F('code', 'Code', 'text', req), F('name', 'Name', 'text', req), sel('type', 'Type', ['asset', 'liability', 'equity', 'income', 'expense'], req)],
  list: ['code', 'name', 'type']
});

define('journals', {
  module: 'finance', perm: 'finance.journals', label: 'Journal', title: 'memo', search: ['memo'], shape: bySite, ops: ['create'],
  fields: [F('date', 'Date', 'date', { default: today }), F('memo', 'Memo', 'text', req), ref('site_id', 'Site', 'sites', { from: 'site_id' })],
  lines: {
    table: 'journal_lines', parent: 'journal_id',
    fields: [ref('account_id', 'Account', 'accounts', req), F('debit', 'Debit', 'money', { min: 0, default: 0 }), F('credit', 'Credit', 'money', { min: 0, default: 0 })]
  },
  compute(data, lines) {
    const d = lines.reduce((s, l) => s + (l.debit || 0), 0);
    const c = lines.reduce((s, l) => s + (l.credit || 0), 0);
    if (!d || d !== c || lines.some(l => (l.debit > 0) === (l.credit > 0))) throw bad('Debits must equal credits, with one side per line');
    for (const l of lines) { l.debit ||= 0; l.credit ||= 0; }
  },
  list: ['date', 'memo', 'site_id']
});

/* ---------- requests ---------- */
const REQUEST = { material: 'Material', spare: 'Spare part', lab: 'Lab spend', recipe: 'Recipe request' };

define('requests', {
  module: 'operations', perm: 'operations.requests', label: 'Requests', title: 'number', search: ['number', 'description'], shape: { site: 't.site_id', owner: 't.created_by' }, number: 'RQ', editable: editableDoc,
  fields: [F('number', 'Number', 'text', ro), sel('type', 'Type', Object.keys(REQUEST), req), site, F('description', 'What is needed', 'text', req), ref('item_id', 'Item', 'items', { showFor: ['material', 'spare'] }), F('qty', 'Quantity', 'number', { positive: true, showFor: ['material', 'spare'] }),
    ref('sales_order_id', 'Sales order', 'sales_orders'), F('needed_by', 'Needed by', 'date'), F('amount', 'Estimated cost', 'money', { min: 0, showFor: ['material', 'lab'] }), ref('supplier_id', 'Chosen supplier', 'suppliers', ro), ref('ticket_id', 'Maintenance ticket', 'tickets', { showFor: ['spare'] }), status, ref('po_id', 'Purchase order', 'purchase_orders', ro), ref('expense_id', 'Expense', 'expenses', ro)],
  list: ['number', 'type', 'description', 'site_id', 'needed_by', 'status'],
  createOptions: { type: user => Object.keys(REQUEST).filter(t => rbac.can(user, `operations.requests.${t}`)) },
  compute(data, lines, before, ctx) {
    const m = { ...before, ...data };
    // Which kinds a person may raise is a permission, so it can be changed under Roles.
    if (!rbac.can(ctx.user, `operations.requests.${m.type}`)) throw forbidden(`Your role does not raise ${REQUEST[m.type].toLowerCase()} requests`);
    if (m.type !== 'lab' && ctx.user.level > 1 && !rbac.atSite(ctx.user, m.site_id)) throw forbidden('Raise requests for your own plant');
    if (m.type === 'material' && (!m.item_id || !m.qty)) throw bad('Choose the item and quantity');
    if (m.type === 'lab' && !m.amount) throw bad('Give the estimated cost');
  },
  extra: row => ({
    quotes: db.all('SELECT q.id, q.supplier_id, s.name supplier, q.unit_price, q.lead_days, q.note, u.name by_name FROM request_quotes q JOIN suppliers s ON s.id = q.supplier_id LEFT JOIN users u ON u.id = q.created_by WHERE q.request_id = ? ORDER BY q.unit_price, q.id', row.id)
      .map(q => ({ ...q, unit_price: q.unit_price / 100, chosen: q.id === row.quote_id }))
  }),
  actions: [
    action('submit', 'Send request', 'edit', is('draft'), (ctx, row) => domain.submitRequest(ctx, row, `${REQUEST[row.type]} ${row.number}: ${row.description}`), { guard: guardLinked('requests', 'materials') }),
    action('quote', 'Add supplier quote', 'quote', row => row.type === 'material' && ['draft', 'pending_approval', 'approved'].includes(row.status) && !row.po_id, domain.addQuote,
      { input: [ref('supplier_id', 'Supplier', 'suppliers', req), F('unit_price', 'Unit price', 'number', { ...req, money: true }), F('lead_days', 'Delivery (days)', 'number'), F('note', 'Note')] }),
    action('choose_quote', 'Choose this quote', 'quote', row => row.type === 'material' && ['draft', 'approved'].includes(row.status) && !row.po_id, domain.chooseQuote,
      { input: [F('quote_id', 'Quote', 'number', req)], note: 'The chosen quote sets the supplier and the cost of the request.' }),
    action('order', 'Create purchase order', RAISE, row => row.type === 'material' && row.status === 'approved', (ctx, row, input) => {
      // Loaded here: the engine itself loads this file.
      const { id } = require('./crud').create(ctx, 'purchase_orders', {
        supplier_id: input.supplier_id, site_id: row.site_id, expected_date: input.expected_date || row.needed_by || undefined,
        lines: [{ item_id: row.item_id, qty: row.qty, unit_price: input.unit_price || undefined }]
      });
      if (row.sales_order_id) domain.linkOrder(row.sales_order_id, 'purchase_orders', id, row.qty);
      db.update('requests', row.id, { status: 'ordered', po_id: id, version: row.version + 1 });
      return { id: row.id, goto: `#/r/purchase_orders/${id}`, purchase_order_id: id };
    }, { guard: guardLinked('requests', 'budget'), input: [ref('supplier_id', 'Supplier', 'suppliers', req), F('unit_price', 'Unit price (blank: standard cost)', 'number', { money: true }), F('expected_date', 'Expected', 'date')] }),
    action('fulfil', 'Mark as supplied', 'fulfil', row => row.type === 'spare' && row.status === 'approved', set('requests', 'fulfilled')),
    action('cancel', 'Cancel request', 'edit', is('draft'), set('requests', 'cancelled'), { danger: true })
  ]
});

/* ---------- organisation ---------- */
define('sites', {
  module: 'admin', perm: 'admin.sites', label: 'Sites', title: 'name', search: ['code', 'name'], lookup: true,
  fields: [F('code', 'Code', 'text', req), F('name', 'Name', 'text', req), F('city', 'City'), F('state', 'State', 'text', { default: 'Maharashtra' }), sel('country', 'Country', ['IN', 'AE', 'GB', 'CD'], { default: 'IN' }), F('tax_id', 'Tax ID'), F('address', 'Address'), F('rccm', 'RCCM'), F('lat', 'Latitude', 'number'), F('lon', 'Longitude', 'number'), F('currency', 'Currency', 'text', { default: 'INR' })],
  list: ['code', 'name', 'city', 'state', 'country', 'currency']
});
define('departments', {
  module: 'admin', perm: 'admin.departments', label: 'Departments', title: 'name', search: ['code', 'name'], lookup: true,
  fields: [F('code', 'Code', 'text', req), F('name', 'Name', 'text', req)],
  list: ['code', 'name']
});

module.exports = R;
