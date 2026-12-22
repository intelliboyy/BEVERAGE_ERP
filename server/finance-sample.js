'use strict';
// Adds example accounting records to an existing company, once. It only adds: no order, invoice, payment or stock figure that is already there changes.
// Run with the app stopped or running: node server/finance-sample.js --yes
const db = require('./db');
const fx = require('./fx');
const rbac = require('./rbac');
const domain = require('./domain');
const accounting = require('./accounting');
const { nextNumber, today, addDays } = require('./core');

const MARKER = 'finance:examples';
const VAT = 0.16;
const cdf = v => Math.round(v * 100);
const round3 = v => Math.round(v * 1000) / 1000;
/** The day `d` of the month `back` months ago, never later than today. */
function day(back, d) {
  const [y, m] = today().split('-').map(Number);
  const at = new Date(Date.UTC(y, m - 1 - back, d)).toISOString().slice(0, 10);
  return at > today() ? today() : at;
}

function people() {
  const user = key => rbac.load(db.get('SELECT u.* FROM users u JOIN user_roles x ON x.user_id = u.id JOIN roles r ON r.id = x.role_id WHERE r.key = ? AND u.active = 1 ORDER BY u.id LIMIT 1', key));
  const site = id => rbac.load(db.get("SELECT u.* FROM users u JOIN user_roles x ON x.user_id = u.id JOIN roles r ON r.id = x.role_id WHERE r.key = 'site_manager' AND u.site_id = ? ORDER BY u.id LIMIT 1", id) || db.get('SELECT * FROM users ORDER BY id LIMIT 1'));
  return { md: { user: user('managing_director') }, finance: { user: user('finance_head') }, quality: { user: user('quality_manager') }, plant: id => ({ user: site(id) }) };
}

const log = (ctx, action, entity, id, date, hour = 10) => db.insert('audit_log', { at: `${date}T${String(hour).padStart(2, '0')}:15:00.000Z`, user_id: ctx.user.id, action, entity, entity_id: id });
const account = code => db.val('SELECT id FROM accounts WHERE code = ?', code);

const TAGS = [['Wholesale', 'blue'], ['Rush order', 'red'], ['VIP customer', 'violet'], ['Festive season', 'amber'], ['Recurring', 'teal'], ['Export quality', 'green'], ['Needs receipt', 'pink'], ['Checked', 'grey']];
function tags() {
  const ids = TAGS.map(([name, color]) => db.val('SELECT id FROM tags WHERE name = ?', name) ?? db.insert('tags', { name, color }));
  return (entity, id, ...picks) => { for (const p of picks) db.insert('record_tags', { tag_id: ids[p], entity, entity_id: id }); };
}

/* Purchases of past months: quotes, order, delivery, bill and payment. The goods arrived and were used in the bottles already sold,
   so the stock count ends where it started and their value goes against the opening capital that stood in for it. */
const PURCHASES = [
  [11, 'FNC', 180, 1, 1], [10, 'CNC', 160, 2, 1], [9, 'FNS', 900, 1, 1], [8, 'FNB', 9000, 1, 1], [7, 'CNB', 8000, 2, 1], [6, 'FNC', 210, 1, 1],
  [5, 'FNK', 18000, 1, 1], [4, 'CNS', 0, 1, 1], [4, 'CNC', 190, 2, 1], [3, 'FNL', 20000, 1, 1], [2, 'FNS', 1100, 1, 1], [1, 'FNC', 230, 1, 0.5], [1, 'CNB', 9500, 2, 0], [0, 'CNC', 150, 1, 0]];
const HOME = { FNC: 0, CNC: 0, FNS: 1, FNB: 2, CNB: 2, FNK: 3, CNK: 3, FNL: 4, CNL: 4 };
function purchases(p, tag) {
  const suppliers = db.all('SELECT id FROM suppliers ORDER BY id').map(s => s.id);
  let made = 0;
  for (const [back, code, qty, siteWanted, share] of PURCHASES) {
    const item = db.get('SELECT * FROM items WHERE code = ?', code);
    const site = db.get('SELECT * FROM sites WHERE id = ?', siteWanted) || db.get('SELECT * FROM sites ORDER BY id LIMIT 1');
    if (!item || !qty || suppliers.length < 2) continue;
    const plant = p.plant(site.id), rate = fx.rate(site.currency);
    const own = HOME[code] % suppliers.length, date = day(back, 6), arrived = addDays(date, 5) > today() ? today() : addDays(date, 5);
    const price = Math.round(item.std_cost * (1 + ((made * 7) % 5 - 2) / 100));
    const net = Math.round(qty * price), tax = Math.round(net * VAT), total = net + tax;
    const request = db.insert('requests', { number: nextNumber('RQ'), type: 'material', site_id: site.id, item_id: item.id, qty, description: `${item.name} for the ${date.slice(0, 7)} programme`, needed_by: addDays(date, 9), amount: net, status: 'fulfilled', created_by: plant.user.id });
    const quote = (i, factor, days, note) => db.insert('request_quotes', { request_id: request, supplier_id: suppliers[(own + i) % suppliers.length], unit_price: Math.round(price * factor), lead_days: days, note, created_by: plant.user.id, at: `${addDays(date, -4 + i)}T09:30:00.000Z` });
    const best = quote(0, 1, 5, 'Usual supplier, delivery included');
    const second = quote(1, 1.06, 8, 'Longer delivery');
    if (made % 2) quote(2, 1.11, 4, 'Fast delivery, higher price');
    const po = db.insert('purchase_orders', { number: nextNumber('PO'), supplier_id: suppliers[own], site_id: site.id, date, expected_date: addDays(date, 6), status: 'received', subtotal: net, tax, total, paid: 0, received_value: total, created_by: p.md.user.id, notes: 'Monthly material programme' });
    db.insert('po_lines', { parent_id: po, item_id: item.id, qty, unit_price: price, gst_rate: VAT * 100, amount: net, tax, received_qty: qty });
    db.update('requests', request, { quote_id: best, supplier_id: suppliers[own], po_id: po });
    const lot = db.insert('lots', { code: `${code}-${date.replaceAll('-', '')}`, item_id: item.id, site_id: site.id, qty: 0, status: 'available', made_on: arrived, unit_cost: price });
    db.insert('stock_moves', { at: `${arrived}T08:00:00.000Z`, lot_id: lot, item_id: item.id, site_id: site.id, qty: round3(qty), reason: 'receipt', ref_type: 'purchase_orders', ref_id: po, user_id: plant.user.id });
    db.insert('stock_moves', { at: `${arrived}T16:00:00.000Z`, lot_id: lot, item_id: item.id, site_id: site.id, qty: -round3(qty), reason: 'consumption', user_id: plant.user.id });
    const base = v => fx.toBase(v, rate);
    domain.post(plant, { memo: `Goods receipt ${db.val('SELECT number FROM purchase_orders WHERE id = ?', po)}`, date: arrived, refType: 'purchase_orders', refId: po, siteId: site.id, lines: [['1200', base(net), 0], ['1320', base(tax), 0], ['2000', 0, base(net) + base(tax)]] });
    domain.post(plant, { memo: `Materials used, ${code} ${date.slice(0, 7)}`, date: arrived, siteId: site.id, lines: [['3000', base(net), 0], ['1200', 0, base(net)]] });
    const bill = db.insert('supplier_bills', { number: nextNumber('SB'), bill_no: `F-${date.slice(2, 4)}${date.slice(5, 7)}-${String(410 + made * 13)}`, purchase_order_id: po, supplier_id: suppliers[own], site_id: site.id, date: arrived, due_date: addDays(arrived, 30), amount: total, status: 'matched', created_by: p.finance.user.id });
    log(plant, 'create', 'requests', request, date, 8); log(p.md, 'create', 'purchase_orders', po, date, 11); log(p.finance, 'create', 'supplier_bills', bill, arrived, 14);
    if (share) payOut(p, { po, number: db.val('SELECT number FROM purchase_orders WHERE id = ?', po), site, amount: Math.round(total * share), date: addDays(arrived, made % 4 === 3 ? 38 : 22), method: made % 3 ? 'bank' : 'cheque', base });
    tag('request_quotes', best, 7); if (made % 3 === 0) tag('supplier_bills', bill, 7); if (made % 4 === 1) tag('request_quotes', second, 1);
    made++;
  }
  return made;
}
function payOut(p, { po, number, site, amount, date, method, base }) {
  const at = date > today() ? today() : date;
  const no = nextNumber('PAY');
  const id = db.insert('payments', { number: no, direction: 'out', purchase_order_id: po, site_id: site.id, date: at, amount, method, reference: `TR-${at.replaceAll('-', '')}`, note: 'Supplier payment run', created_by: p.finance.user.id });
  db.run('UPDATE purchase_orders SET paid = paid + ? WHERE id = ?', amount, po);
  domain.post(p.finance, { memo: `${no} against ${number}`, date: at, refType: 'payments', refId: id, siteId: site.id, lines: [['2000', base(amount), 0], ['1000', 0, base(amount)]] });
  log(p.finance, 'create', 'payments', id, at, 15);
}

/* Running costs of the two plants, month by month. [code, text, amount, supplier paid, everyday person] */
const MONTHLY = [['5700', 'Warehouse and office rent', 620000, 'finance'], ['5300', 'Electricity and water, bottling hall', 540000, 'plant'], ['5800', 'Diesel for the delivery vans', 310000, 'plant']];
const EXTRA = [['5200', 'Filler valve seals and labour', 285000, 'plant', 'deductible'], ['5500', 'Brix and pH reagents for the laboratory', 142000, 'quality', 'deductible'], ['5400', 'Travel to a distributor meeting', 96000, 'md', 'not_deductible'], ['5200', 'Conveyor motor rewinding', 340000, 'plant', 'deductible'],
  ['5850', 'Unloading crew for concentrate drums', 78000, 'plant', 'deductible'], ['5500', 'Outside microbiology test', 165000, 'quality', 'deductible'], ['5400', 'Printer toner and stationery', 54000, 'finance', 'deductible']];
function expense(p, { code, text, amount, who, date, site, status, tax_type = 'deductible', order = null, stage = 'general', note = null, customer = null }) {
  const ctx = who === 'plant' ? p.plant(site) : p[who];
  const id = db.insert('expenses', { number: nextNumber('EX'), date, account_id: account(code), amount: cdf(amount), description: text, site_id: site, department_id: ctx.user.department_id ?? null, status, created_by: ctx.user.id, sales_order_id: order, stage, tax_type, customer_id: customer, notes: note,
    employee_id: db.val('SELECT id FROM employees WHERE user_id = ?', ctx.user.id) ?? null, paid_from: tax_type === 'not_deductible' ? 'own_money' : 'company' });
  log(ctx, 'create', 'expenses', id, date, 9);
  const row = db.get('SELECT * FROM expenses WHERE id = ?', id);
  if (['approved', 'paid'].includes(status)) {
    const decider = ctx.user.id === p.finance.user.id ? p.md : p.finance;
    db.insert('approvals', { entity: 'expenses', entity_id: id, title: `Expense ${row.number}: ${text}`, amount: row.amount, permission: 'finance.expenses.approve', requested_by: ctx.user.id, submitted_by: ctx.user.id, status: 'approved', decided_by: decider.user.id, decided_at: `${date}T15:00:00.000Z`, at: `${date}T09:00:00.000Z`, role: 'finance_head', kind: 'expense', sales_order_id: order });
    domain.post(decider, { memo: `Expense ${row.number}: ${text}`, date, refType: 'expenses', refId: id, siteId: site, lines: [[row.account_id, row.amount, 0], ['2300', 0, row.amount]] });
  }
  if (status === 'paid') domain.post(p.finance, { memo: `Expense paid ${row.number}`, date: addDays(date, 3) > today() ? today() : addDays(date, 3), refType: 'expenses', refId: id, siteId: site, lines: [['2300', row.amount, 0], ['1000', 0, row.amount]] });
  if (status === 'waiting') { db.update('expenses', id, { status: 'draft' }); domain.requestApproval(ctx, 'expenses', { ...row, status: 'draft' }, `Expense ${row.number}: ${text}`, row.amount); }
  if (status === 'rejected') db.insert('approvals', { entity: 'expenses', entity_id: id, title: `Expense ${row.number}: ${text}`, amount: row.amount, permission: 'finance.expenses.approve', requested_by: ctx.user.id, submitted_by: ctx.user.id, status: 'rejected', decided_by: p.finance.user.id, decided_at: `${date}T15:00:00.000Z`, note: 'Paid twice, see the earlier receipt', at: `${date}T09:00:00.000Z`, role: 'finance_head', kind: 'expense' });
  return id;
}
function expenses(p, tag) {
  const sites = db.all('SELECT id FROM sites ORDER BY id').map(s => s.id);
  for (let back = 11; back >= 0; back--) {
    MONTHLY.forEach(([code, text, amount, who], i) => { if (day(back, 4 + i * 6) < today() || back) expense(p, { code, text, amount: Math.round(amount * (1 + ((back * (i + 3)) % 7 - 3) / 40) / 100) * 100, who, date: day(back, 4 + i * 6), site: sites[i === 2 && back % 2 ? sites.length - 1 : 0], status: 'paid' }); });
    const [code, text, amount, who, tax_type] = EXTRA[(11 - back) % EXTRA.length];
    if (back) tag('expenses', expense(p, { code, text, amount, who, tax_type, date: day(back, 19), site: sites[back % sites.length], status: back === 1 ? 'approved' : 'paid' }), back % 3 ? 7 : 4);
  }
  // Costs people added to recent finished orders, at the step where they happened.
  const orders = db.all("SELECT o.id, o.site_id, o.customer_id, o.date FROM sales_orders o JOIN invoices v ON v.sales_order_id = o.id ORDER BY o.id DESC LIMIT 8");
  const onOrder = [['5850', 'Unloading crew, incoming bottles', 45000, 'plant', 'incoming'], ['5500', 'Extra shelf-life test', 60000, 'quality', 'laboratory'], ['5850', 'Pallet wrap and corner boards', 38000, 'plant', 'dispatch'], ['5800', 'Night delivery fuel supplement', 52000, 'plant', 'dispatch'], ['5400', 'Customer visit before the order', 41000, 'md', 'order'], ['5200', 'Line changeover technician', 88000, 'plant', 'production']];
  onOrder.forEach(([code, text, amount, who, stage], i) => { const o = orders[(i + 1) % orders.length]; if (o) expense(p, { code, text, amount, who, stage, order: o.id, site: o.site_id, date: o.date, status: 'paid', tax_type: i === 3 ? 'billable' : 'deductible', customer: i === 3 ? o.customer_id : null }); });
  // The open pile Finance sees today, and one it turned down.
  tag('expenses', expense(p, { code: '5850', text: 'Forklift hire for a concentrate delivery', amount: 135000, who: 'plant', date: addDays(today(), -2), site: sites[0], status: 'waiting', stage: 'incoming', note: 'Our forklift was in repair' }), 6);
  expense(p, { code: '5500', text: 'Calibration of the refractometer', amount: 92000, who: 'quality', date: addDays(today(), -1), site: sites[0], status: 'waiting', stage: 'laboratory' });
  expense(p, { code: '5800', text: 'Fuel for a trial delivery to a new distributor', amount: 47000, who: 'plant', date: today(), site: sites.at(-1), status: 'waiting' });
  expense(p, { code: '5400', text: 'Taxi to the port office', amount: 18000, who: 'plant', date: addDays(today(), -9), site: sites[0], status: 'rejected' });
}

const ESTIMATES = [[3, 'accepted', 4200, 5, [0]], [2, 'rejected', 2600, 0, []], [2, 'accepted', 5100, 3, [2]], [1, 'sent', 3800, 0, [0]], [1, 'viewed', 6400, 4, [2, 3]], [0, 'sent', 2900, 0, [1]], [0, 'viewed', 7200, 6, [3, 5]], [0, 'draft', 1500, 0, []]];
function estimates(p, tag) {
  const customers = db.all('SELECT id FROM customers ORDER BY id LIMIT 12'), products = db.all("SELECT * FROM items WHERE kind = 'finished' ORDER BY id"), sites = db.all('SELECT id FROM sites ORDER BY id');
  if (!products.length) return;
  ESTIMATES.forEach(([back, status, qty, discount, picks], i) => {
    const item = products[i % products.length], date = day(back, 3 + (i * 5) % 16);
    const amount = Math.round(qty * item.price * (1 - discount / 100)), excise = Math.round(amount * (item.excise_rate || 0) / 100), tax = Math.round((amount + excise) * VAT);
    const id = db.insert('quotations', { number: nextNumber('QT'), customer_id: customers[(i * 3 + 1) % customers.length].id, site_id: sites[i % sites.length].id, date, valid_until: addDays(date, back ? 45 : 30), status, discount_pct: discount, subtotal: amount, tax: tax + excise, total: amount + excise + tax, notes: 'Prices include delivery to the depot', created_by: p.md.user.id });
    db.insert('quotation_lines', { parent_id: id, item_id: item.id, qty, unit_price: item.price, gst_rate: VAT * 100, amount, tax, excise_rate: item.excise_rate || 0, excise });
    log(p.md, 'create', 'quotations', id, date); if (status !== 'draft') log(p.md, 'send', 'quotations', id, date, 12); tag('quotations', id, ...picks);
  });
}

const INCOMES = [[10, 'Sale of scrap PET and cartons', '4400', 185000], [8, 'Returned pallet deposits kept', '4400', 96000], [6, 'Cold room space rented to a distributor', '4300', 420000], [5, 'Sale of scrap PET and cartons', '4400', 210000], [3, 'Bottling line rented for a private label run', '4300', 680000], [2, 'Insurance refund for a damaged load', '4400', 340000], [1, 'Cold room space rented to a distributor', '4300', 420000], [0, 'Sale of scrap PET and cartons', '4400', 198000]];
function incomes(p, tag) {
  const customers = db.all('SELECT id FROM customers ORDER BY id LIMIT 8'), site = db.val('SELECT id FROM sites ORDER BY id LIMIT 1');
  INCOMES.forEach(([back, source, code, amount], i) => {
    const date = day(back, 14);
    const id = db.insert('incomes', { number: nextNumber('IN'), date, source, customer_id: code === '4300' ? customers[i % customers.length].id : null, account_id: account(code), amount: cdf(amount), method: i % 3 === 0 ? 'cash' : i % 3 === 1 ? 'mobile money' : 'bank', reference: `REC-${100 + i * 7}`, site_id: site, created_by: p.finance.user.id });
    accounting.postIncome(p.finance, id); log(p.finance, 'create', 'incomes', id, date); if (code === '4300') tag('incomes', id, 4);
  });
}

/* Hours our technicians work for customers, and bonuses owed to our own people. */
const HOURS = [[9, 6, 'Cooler installation at the depot'], [7, 4, 'Training on cold storage'], [5, 8, 'Dispenser repair and cleaning'], [3, 5, 'Shelf layout and stock rotation visit'], [2, 7, 'Cooler maintenance round'], [1, 6, 'Dispenser repair and cleaning'], [0, 5, 'Cooler installation at the depot'], [0, 3.5, 'Training on cold storage']];
const BONUSES = [[9, 'Quarter output target reached', 260000, 'paid'], [6, 'Quarter output target reached', 260000, 'paid'], [3, 'No lost-time accident in the quarter', 240000, 'paid'], [1, 'Record week on line 1', 180000, 'sent'], [0, 'Year-end bonus', 320000, 'draft']];
function invoice(p, { type, customer = null, employee = null, site, date, lines, tax_rate, status, notes }) {
  const subtotal = lines.reduce((s, l) => s + l.amount, 0), tax = Math.round(subtotal * tax_rate / 100);
  const id = db.insert('service_invoices', { number: nextNumber('SI'), type, customer_id: customer, employee_id: employee, site_id: site, date, due_date: addDays(date, type === 'bonus' ? 7 : 30), tax_rate, subtotal, tax, total: subtotal + tax, notes, created_by: p.finance.user.id });
  for (const l of lines) db.insert('service_invoice_lines', { ...l, parent_id: id });
  log(p.finance, 'create', 'service_invoices', id, date);
  const row = () => db.get('SELECT * FROM service_invoices WHERE id = ?', id);
  if (status !== 'draft') { accounting.issue(type === 'bonus' ? p.md : p.finance, row()); log(type === 'bonus' ? p.md : p.finance, 'issue', 'service_invoices', id, date, 12); }
  const paidOn = addDays(date, type === 'bonus' ? 5 : 24) > today() ? today() : addDays(date, type === 'bonus' ? 5 : 24);
  if (['paid', 'partial'].includes(status)) { accounting.settle(p.finance, row(), { amount: (status === 'paid' ? subtotal + tax : Math.round((subtotal + tax) * 0.4)) / 100, date: paidOn, method: type === 'bonus' ? 'mobile money' : 'bank' }); log(p.finance, 'settle', 'service_invoices', id, paidOn, 15); }
  return id;
}
function services(p, tag) {
  const workers = db.all('SELECT id, name, site_id FROM employees WHERE user_id IS NULL AND active = 1 ORDER BY id'), customers = db.all('SELECT id FROM customers ORDER BY id LIMIT 9');
  const staff = workers.length ? workers : db.all('SELECT id, name, site_id FROM employees ORDER BY id DESC LIMIT 3');
  if (!staff.length) return;
  const rate = cdf(28000);
  HOURS.forEach(([back, hours, text], i) => {
    const who = staff[i % staff.length], customer = customers[(i * 2) % customers.length].id, date = day(back, 11);
    const entry = db.insert('time_entries', { date, employee_id: who.id, customer_id: customer, hours, rate, description: text, site_id: who.site_id, created_by: p.finance.user.id });
    if (!back) return;
    const id = invoice(p, { type: 'hourly', customer, site: who.site_id, date: addDays(date, 2), tax_rate: 16, status: back > 2 ? 'paid' : back === 2 ? 'partial' : 'sent', notes: 'Service hours for customer equipment', lines: [{ description: `${date} ${who.name}: ${text}`, qty: hours, unit_price: rate, amount: Math.round(hours * rate) }] });
    db.update('time_entries', entry, { status: 'billed', invoice_id: id }); tag('service_invoices', id, 7);
  });
  BONUSES.forEach(([back, text, amount, status], i) => { const who = staff[i % staff.length]; invoice(p, { type: 'bonus', employee: who.id, site: who.site_id, date: day(back, 16), tax_rate: 0, status, notes: text, lines: [{ description: text, qty: 1, unit_price: cdf(amount), amount: cdf(amount) }] }); });
}

const RECURRING = [['Warehouse and office rent', 'expense', '5700', 620000, 'monthly', 14], ['Internet and phones', 'expense', '5700', 145000, 'monthly', 9], ['Generator service', 'expense', '5200', 390000, 'quarterly', 40], ['Cold room space for a distributor', 'invoice', null, 420000, 'monthly', 11], ['Weekly cleaning of the bottling hall', 'expense', '5400', 38000, 'weekly', 5]];
const BUDGETS = { 5700: 780000, 5300: 560000, 5800: 330000, 5200: 320000, 5500: 160000, 5400: 120000, 5600: 900000, 5650: 250000, 5850: 140000 };
function plans(p) {
  const site = db.val('SELECT id FROM sites ORDER BY id LIMIT 1'), customer = db.val('SELECT id FROM customers ORDER BY id LIMIT 1');
  for (const [name, kind, code, amount, frequency, ahead] of RECURRING) db.insert('recurring_items', { name, kind, account_id: code && account(code), customer_id: kind === 'invoice' ? customer : null, amount: cdf(amount), frequency, next_date: addDays(today(), ahead), last_created: null, site_id: site, created_by: p.finance.user.id });
  for (let back = 11; back >= -1; back--) for (const [code, amount] of Object.entries(BUDGETS)) db.run('INSERT OR IGNORE INTO budgets(period, account_id, amount) VALUES(?, ?, ?)', day(back, 1).slice(0, 7), account(code), cdf(amount));
}

function add() {
  if (db.get('SELECT 1 FROM sequences WHERE key = ?', MARKER)) return { added: false };
  return db.tx(() => {
    const p = people(), tag = tags();
    purchases(p, tag); expenses(p, tag); estimates(p, tag); incomes(p, tag); services(p, tag); plans(p);
    db.all('SELECT id FROM invoices ORDER BY id DESC LIMIT 9').forEach((v, i) => tag('invoices', v.id, i % 4));
    db.all("SELECT id FROM payments WHERE direction = 'in' AND invoice_id IS NOT NULL ORDER BY id DESC LIMIT 8").forEach((v, i) => tag('payments', v.id, i % 3 ? 7 : 0));
    db.run('INSERT INTO sequences(key, value) VALUES(?, 1)', MARKER);
    const off = db.val('SELECT COALESCE(SUM(debit), 0) - COALESCE(SUM(credit), 0) FROM journal_lines');
    if (off) throw new Error('The ledger does not balance; nothing was added');
    require('./core').audit(p.finance, 'examples_added', 'journals', null);
    return { added: true };
  });
}

module.exports = { add };

if (require.main === module) {
  if (!process.argv.includes('--yes')) { console.error('This adds example accounting records to the database. Run again with --yes.'); process.exit(1); }
  db.open(); rbac.syncRoles(); domain.ensureChart();
  console.log(add().added ? 'Example accounting records added.' : 'Example accounting records were already there; nothing changed.');
}
