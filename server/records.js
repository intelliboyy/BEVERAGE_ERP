'use strict';
// Lean starting records: two plants, juice products, 15 months of closed sales, 120 customers, three open orders.
// With `large`, 120 orders in every state.
const crypto = require('node:crypto');
const db = require('./db');
const rbac = require('./rbac');
const domain = require('./domain');
const auth = require('./auth');
const crud = require('./crud');
const recipes = require('./recipes');
const planning = require('./planning');
const { excise, vat_classes: vat } = require('../config/tax-cd.json');
const { today, addDays, nowIso } = require('./core');
const freight = require('./freight');
const common = require('./seed-common');
const { NAMES } = common;

const minor = cdf => Math.round(cdf * 100);
const MONTHS = 15;
// [code, name, kind, uom, per bottle, unit cost CDF, supplier, lead days, Kinshasa stock, Lubumbashi stock]
const FRUIT = [
  ['FNC', NAMES.FNC, 'raw', 'kg', 0.02, 8290, 'Pulpco Foods', 5, 600, 175],
  ['FNS', NAMES.FNS, 'raw', 'kg', 0.01, 1735, 'Sweetfield Sugars', 3, 500, 290],
  ['FNB', NAMES.FNB, 'pack', 'pcs', 1, 188, 'Polypack Preforms', 4, 32000, 6500],
  ['FNK', NAMES.FNK, 'pack', 'pcs', 1, 47, 'Crownseal', 3, 45000, 12000],
  ['FNL', NAMES.FNL, 'pack', 'pcs', 1, 32, 'Printline Labels', 6, 38000, 4900]
];
const CITRUS = [
  ['CNC', NAMES.CNC, 'raw', 'kg', 0.025, 7650, 'Pulpco Foods', 5, 900, 400],
  ['CNB', NAMES.CNB, 'pack', 'pcs', 1, 188, 'Polypack Preforms', 4, 30000, 12000],
  ['CNK', NAMES.CNK, 'pack', 'pcs', 1, 47, 'Crownseal', 3, 30000, 12000],
  ['CNL', NAMES.CNL5, 'pack', 'pcs', 1, 32, 'Printline Labels', 6, 30000, 12000]
];
const SUPPLIERS = {
  'Pulpco Foods': ['Pulpe Lomami SARL', 'Mbuji-Mayi', 'Kasaï Oriental'],
  'Sweetfield Sugars': ['Sucrerie Mbali SARL', 'Matadi', 'Kongo Central'],
  'Polypack Preforms': ['Plastiques Kinsuka SARL', 'Kinshasa', 'Kinshasa'],
  Crownseal: ['Bouchons Kimia SARL', 'Goma', 'Nord-Kivu'],
  'Printline Labels': ['Imprimerie Lufira SARL', 'Likasi', 'Haut-Katanga']
};
const seasonal = [0.83, 0.84, 0.86, 0.93, 1.08, 1.22, 1.34, 1.41, 1.27, 0.98, 0.87, 0.91];

function seed({ password, large = false } = {}) {
  db.open();
  rbac.syncRoles();
  domain.ensureChart();
  if (db.val('SELECT COUNT(*) FROM users')) throw new Error('The database already has users. Delete the data folder to seed again.');
  const pass = password || process.env.ERP_SEED_PASSWORD || crypto.randomBytes(9).toString('base64url') + '7a';
  auth.checkStrength(pass);
  const hash = auth.hashPassword(pass);

  db.tx(() => {
    db.run("INSERT INTO settings(key,value) VALUES('base_currency','CDF') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    db.insert('settings', { key: 'company_name', value: 'Brimworks Beverages SARL' });
    const plant = (code, city, state, rccm, tax_id, address) =>
      db.insert('sites', { code, name: 'Brimworks Beverages SARL - ' + city, city, state, rccm, tax_id, address, country: 'CD', currency: 'CDF' });
    const kinshasa = plant('KIN', 'Kinshasa', 'Kinshasa', 'CD/KIN/RCCM/26-B-01472', 'A2614072F', '18 avenue des Brasseurs, Limete');
    const lubumbashi = plant('LUB', 'Lubumbashi', 'Haut-Katanga', 'CD/LSH/RCCM/26-B-00631', 'A2606318K', '42 avenue des Ateliers, Kampemba');
    const dept = Object.fromEntries([['PRD', 'Production'], ['QA', 'Quality'], ['FIN', 'Finance']].map(([code, name]) => [code, db.insert('departments', { code, name })]));

    /* people: five logins, three operators without one */
    const users = {};
    let n = 0;
    const employee = (name, site, department, designation, salary, user_id = null) =>
      db.insert('employees', { code: `E${String(++n).padStart(3, '0')}`, name, user_id, site_id: site, department_id: dept[department], designation, join_date: '2025-04-01', monthly_salary: minor(salary * 18) });
    const person = (key, name, role, site, department, manager, designation, salary) => {
      const id = db.insert('users', { email: `${key}@visio.internal`, name, photo: common.photoOf(key), password_hash: hash, site_id: site, department_id: dept[department], manager_id: manager ? users[manager] : null });
      db.run('INSERT INTO user_roles SELECT ?, id FROM roles WHERE key = ?', id, role);
      employee(name, site, department, designation, salary, id);
      users[key] = id;
    };
    person('md', 'Nadine Ilunga', 'managing_director', kinshasa, 'FIN', null, 'Managing Director', 450000);
    person('finance', 'Pascal Mbemba', 'finance_head', kinshasa, 'FIN', 'md', 'Finance Head', 220000);
    person('quality', 'Yves Kabuya', 'quality_manager', kinshasa, 'QA', 'md', 'Quality Manager', 125000);
    person('plant', 'Patricia Mbuyi', 'site_manager', kinshasa, 'PRD', 'md', 'Plant Manager, Kinshasa', 140000);
    person('lubumbashi', 'Alain Kalala', 'site_manager', lubumbashi, 'PRD', 'md', 'Plant Manager, Lubumbashi', 135000);
    employee('David Mwamba', kinshasa, 'PRD', 'Line Operator', 24000);
    employee('Rosalie Tshibanda', kinshasa, 'PRD', 'Line Operator', 24000);
    employee('Céline Mutombo', lubumbashi, 'PRD', 'Line Operator', 23000);

    const ctx = key => ({ user: rbac.load(db.get('SELECT * FROM users WHERE id = ?', users[key])), ip: 'seed', historyImport: true });
    const md = ctx('md');
    const act = (actor, key, id, name, input) => crud.act(ctx(actor), key, id, name, { version: db.val(`SELECT version FROM ${key} WHERE id = ?`, id), input });

    /* suppliers, products, recipes, specifications */
    const suppliers = Object.fromEntries(Object.entries(SUPPLIERS).map(([key, [name, city, state]], i) => [key, db.insert('suppliers', {
      name, city, state, country: 'CD', gstin: 'A26018' + String(i + 1).padStart(2, '0') + 'X', phone: '+243810240' + String(i + 1).padStart(3, '0') })]));
    const items = {};
    const costs = {};
    for (const [code, name, kind, uom, , cost, vendor, lead_days] of [...FRUIT, ...CITRUS]) {
      costs[code] = minor(cost);
      items[code] = db.insert('items', { code, name, kind, uom, std_cost: costs[code], gst_rate: vat.standard.rate, supplier_id: suppliers[vendor], lead_days, reorder_point: 0 });
    }
    const product = (code, name, price, cost, parts, brix) => {
      costs[code] = minor(cost);
      items[code] = db.insert('items', { code, name, kind: 'finished', uom: 'bottle', price: minor(price), std_cost: costs[code], gst_rate: vat.standard.rate,
        excise_rate: excise.juice.rate, shelf_life_days: 180, reorder_point: 0 });
      const { version_id } = recipes.save(ctx('plant'), { product: { id: items[code] }, components: parts.map(([c, , , , qty]) => ({ component_id: items[c], qty })) });
      recipes.transition(ctx('plant'), version_id, 'submit');
      recipes.transition(ctx('quality'), version_id, 'approve');
      db.insert('specs', { product_id: items[code], brix_min: brix - 0.2, brix_max: brix + 0.2, ph_min: 3.3, ph_max: 3.6, fill_min: 500, fill_max: 510 });
    };
    product('RFN500', NAMES.RFN500, 1645, 578.15, FRUIT, 12);
    product('RCN500', NAMES.RCN500, 1590, 512.4, CITRUS, 11);

    /* plants, lines, machines */
    const lines = {};
    for (const [code, name, site, rate] of [['KMJ', 'Juice bottling 1', kinshasa, 2300], ['KMJ2', 'Juice bottling 2', kinshasa, 1500], ['LMJ', 'Juice bottling', lubumbashi, 1350]]) {
      lines[code] = db.insert('production_lines', { code, name, site_id: site, rated_per_hour: rate, conversion_cost: minor(128) });
    }
    [['KMJ', kinshasa, 'Filler'], ['KMJ', kinshasa, 'Capper'], ['KMJ', kinshasa, 'Labeller'], ['KMJ2', kinshasa, 'Filler'], ['KMJ2', kinshasa, 'Capper'], ['LMJ', lubumbashi, 'Filler'], ['LMJ', lubumbashi, 'Capper'], ['LMJ', lubumbashi, 'Labeller']]
      .forEach(([line, site, name], i) => db.insert('assets', { code: `${line}-${name.slice(0, 3).toUpperCase()}`, name: `${name}, ${line}`, site_id: site, line_id: lines[line], health: 90 - (i % 4) * 3, next_pm_date: addDays(today(), 20 + i * 3) }));

    /* customers */
    [['FreshDrop Distributor', 'Kinshasa', 'Kinshasa', 500000000], ['Marchés Kitoko SARL', 'Matadi', 'Kongo Central', 300000000], ['Négoce Bupole SARL', 'Lubumbashi', 'Haut-Katanga', 250000000]]
      .forEach(([name, city, state, limit], i) => db.insert('customers', { name, city, state, country: 'CD', credit_limit: minor(limit), gstin: 'A26320' + (i + 1) + 'M',
        phone: '+243820140' + String(i + 1).padStart(3, '0'), address: (31 + i) + ' avenue du Commerce, ' + city }));
    const customers = db.all('SELECT id FROM customers ORDER BY id').map(c => c.id);
    common.customers(120);
    common.fleet([kinshasa, lubumbashi]);
    common.locations();

    /* opening stock, funded by capital */
    const funding = { stock: 0, finished: 0 };
    const stock = (siteId, code, qty, finished = false, suffix = 'OPEN') => {
      domain.createLot(md, { code: code + '-' + suffix, itemId: items[code], siteId, qty, status: 'available', unitCost: costs[code], reason: 'opening', madeOn: today() });
      funding[finished ? 'finished' : 'stock'] += qty * costs[code];
    };
    const materials = [...FRUIT, ...CITRUS];
    for (const [code, , , , , , , , kin, lub] of materials) {
      stock(kinshasa, code, kin);
      stock(lubumbashi, code, lub);
    }
    const target = Object.fromEntries(materials.map(m => [m[0], { [kinshasa]: m[8], [lubumbashi]: m[9] }]));
    const history = [];
    const now = new Date(today() + 'T00:00:00Z');
    for (let ago = MONTHS; ago >= 1; ago--) {
      const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - ago, 10));
      [['RFN500', 2400], ['RCN500', 1600]].forEach(([code, base], i) => [kinshasa, lubumbashi].forEach((site, j) => history.push({ code, site, day: month.toISOString().slice(0, 10),
        qty: Math.round(base * (site === kinshasa ? 1 : 0.55) * seasonal[month.getUTCMonth()] * (0.97 + ((ago * 7 + i * 3 + j) % 7) / 100)) })));
    }
    const openingDate = addDays(history[0].day, -1);
    db.run('UPDATE lots SET made_on=?', openingDate);
    db.run("UPDATE stock_moves SET at=? || substr(at,11) WHERE reason='opening'", openingDate);
    const fund = (memo, value, cash = 0) => domain.post(md, { date: openingDate, memo,
      lines: [...(cash ? [['1000', cash, 0]] : []), ['1200', value, 0], ['3000', 0, value + cash]] });
    fund('Opening balances', Math.round(funding.stock), minor(2500000000));
    funding.stock = 0;

    /* closed orders go through the normal workflow actions, then get their dates */
    const HISTORY = ['work_orders', 'lots', 'inspections', 'sales_orders', 'dispatches', 'invoices', 'journals', 'stock_moves', 'payments', 'expenses'];
    const marks = () => Object.fromEntries(HISTORY.map(t => [t, db.val(`SELECT COALESCE(MAX(id), 0) FROM ${t}`)]));
    const backdate = (since, day) => {
      const set = (table, sql, ...p) => db.run(`UPDATE ${table} SET ${sql} WHERE id > ?`, ...p, since[table]);
      set('work_orders', 'planned_date = ?, completed_on = ?', day, day);
      set('lots', "made_on=?, expires_on=CASE WHEN expires_on IS NOT NULL THEN date(?, '+' || (SELECT shelf_life_days FROM items WHERE id=lots.item_id) || ' days') END", day, day);
      set('inspections', 'date = ?', day);
      set('sales_orders', 'date = ?, due_date = ?, settled_at = CASE WHEN settled_at IS NULL THEN NULL ELSE ? END', day, day, day);
      set('dispatches', "date = ?, started_at = ? || 'T06:30:00.000Z'", day, day);
      set('expenses', 'date = ?', day);
      set('invoices', 'date = ?, due_date = ?', day, addDays(day, 30));
      set('journals', 'date = ?', day);
      set('payments', 'date = ?', day);
      set('stock_moves', 'at = ? || substr(at, 11)', day);
    };
    const managerOf = site => (site === kinshasa ? 'plant' : 'lubumbashi');
    const orderOf = id => db.get('SELECT * FROM sales_orders WHERE id = ?', id);
    /* Freight follows the same path as the screens: the plant estimates and forwards, Finance decides. */
    const freightTo = (id, step, input = {}) => {
      const actor = ctx(managerOf(orderOf(id).site_id));
      const estimate = freight.quote(actor, orderOf(id), input);
      freight.review(actor, estimate.id, {}, true);
      if (step === 'approved') freight.review(ctx('finance'), estimate.id, { decision: 'approved', note: 'Cost agrees with the distance and load' }, false);
      return estimate;
    };
    const ship = (id, input) => {
      const actor = managerOf(orderOf(id).site_id);
      return crud.act({ ...ctx(actor), historyImport: false }, 'sales_orders', id, 'dispatch', { version: orderOf(id).version, input });
    };
    const close = (id, day) => {
      // Older shipments predate freight estimates.
      if (day < addDays(today(), -100)) act('md', 'sales_orders', id, 'dispatch');
      else { freightTo(id, 'approved'); ship(id); }
      act('md', 'dispatches', db.val('SELECT id FROM dispatches WHERE sales_order_id=?', id), 'deliver', { delivered_on: day, received_by: 'Distribution receiving desk' });
      const invoice = db.get('SELECT * FROM invoices WHERE sales_order_id=?', id);
      act('finance', 'invoices', invoice.id, 'receipt', { amount: invoice.total / 100 });
      act('finance', 'sales_orders', id, 'settle', { note: 'Paid in full' });
    };
    const as = (stage, so) => ctx(stage === 'budget' ? 'finance' : ['incoming', 'laboratory'].includes(stage) ? 'quality' : so.site_id === kinshasa ? 'plant' : 'lubumbashi');
    const sell = (customer, site, code, qty, day) => {
      const { id } = crud.create(md, 'sales_orders', { customer_id: customer, site_id: site, date: day, lines: [{ item_id: items[code], qty }] });
      act('md', 'sales_orders', id, 'assign', { site_id: site });
      require('./signoff').clear(id, as);
      act('md', 'sales_orders', id, 'allocate');
      return id;
    };

    function salesHistory() {
      for (const [i, { code, site, day, qty }] of history.entries()) {
        const since = marks();
        const lotId = domain.createLot(md, { code: code + '-' + day.slice(0, 7), itemId: items[code], siteId: site, qty, status: 'available', unitCost: costs[code], reason: 'opening' });
        domain.post(md, { memo: 'Opening finished goods', refType: 'lots', refId: lotId, siteId: site, lines: [['1210', qty * costs[code], 0], ['3000', 0, qty * costs[code]]] });
        close(sell(customers[i % customers.length], site, code, qty, day), day);
        backdate(since, day);
      }
    }

    /* the finished order: made, tested, released, shipped, invoiced once and paid in full */
    function finishedOrder() {
      const day = addDays(today(), -40);
      const since = marks();
      const good = 2950;
      const { id } = crud.create(md, 'sales_orders', { customer_id: customers[0], site_id: kinshasa, date: day, lines: [{ item_id: items.RFN500, qty: good }] });
      act('md', 'sales_orders', id, 'assign', { site_id: kinshasa });
      const check = {};
      for (const m of FRUIT) check[items[m[0]]] = domain.onHand(items[m[0]], kinshasa);
      planning.stockCheck(ctx('plant'), id, { counts: { ...check, [items.RFN500]: domain.onHand(items.RFN500, kinshasa) }, note: 'Counted before production' });
      require('./signoff').clear(id, as);
      const wo = crud.create(ctx('plant'), 'work_orders', { product_id: items.RFN500, line_id: lines.KMJ, qty_planned: 3000, sales_order_id: id });
      for (const step of ['release', 'start']) act('plant', 'work_orders', wo.id, step);
      act('plant', 'work_orders', wo.id, 'complete', { qty_good: good });
      const lot = db.val('SELECT lot_id FROM work_orders WHERE id = ?', wo.id);
      const spec = db.get('SELECT * FROM specs WHERE product_id = ?', items.RFN500);
      const ins = crud.create(ctx('quality'), 'inspections', { lot_id: lot, site_id: kinshasa, micro: 'pass', brix: (spec.brix_min + spec.brix_max) / 2, ph: (spec.ph_min + spec.ph_max) / 2, fill_ml: (spec.fill_min + spec.fill_max) / 2 });
      act('quality', 'inspections', ins.id, 'release');
      require('./signoff').clear(id, as);
      act('md', 'sales_orders', id, 'allocate');
      close(id, day);
      backdate(since, day);
    }

    const place = (customer, site, code, qty, due, assigned = true) => {
      const places = db.all('SELECT id FROM locations WHERE customer_id = ? ORDER BY id', customer);
      const first = places.length > 1 ? Math.floor(qty / 2) : qty;
      const { id } = crud.create(md, 'sales_orders', { customer_id: customer, site_id: site, due_date: addDays(today(), due), lines: [{ item_id: items[code], qty }],
        locations: places.map((l, i) => ({ location_id: l.id, qty: i ? qty - first : first })) });
      if (assigned) act('md', 'sales_orders', id, 'assign', { site_id: site });
      return id;
    };
    const clear = id => require('./signoff').clear(id, as);

    /* three open orders: waiting for the stock count, in production, and waiting for the freight decision */
    function openOrders() {
      place(customers[1], kinshasa, 'RCN500', 2400, 12);
      const made = place(5, kinshasa, 'RCN500', 8000, 8);
      clear(made);
      const wo = crud.create(ctx('plant'), 'work_orders', { product_id: items.RCN500, line_id: lines.KMJ, qty_planned: 2000, sales_order_id: made });
      for (const step of ['release', 'start']) act('plant', 'work_orders', wo.id, step);
      const ready = place(db.val("SELECT customer_id FROM locations WHERE city = 'Likasi' GROUP BY customer_id HAVING COUNT(*) = 1 ORDER BY customer_id LIMIT 1"), lubumbashi, 'RFN500', 1200, 4);
      clear(ready);
      act('lubumbashi', 'sales_orders', ready, 'allocate');
      freightTo(ready, 'forwarded', { location_id: db.val('SELECT location_id FROM order_locations WHERE sales_order_id = ? ORDER BY seq', ready) });
    }

    /* orders in every state, each shipped one with its own stock */
    function moreOrders(count) {
      const states = ['draft', 'assigned', 'counted', 'reserved', 'freight waiting', 'freight approved', 'part shipped', 'unpaid', 'part paid', 'paid', 'cancelled'];
      const buyers = db.all('SELECT id FROM customers WHERE id > 10 ORDER BY id').map(c => c.id);
      for (let i = 0; i < count; i++) {
        const state = states[i % states.length];
        const site = i % 3 === 2 ? lubumbashi : kinshasa;
        const manager = managerOf(site);
        const code = i % 2 ? 'RFN500' : 'RCN500';
        const qty = 300 + (i * 70) % 900;
        const since = marks();
        const id = place(buyers[(i * 2) % buyers.length], site, code, qty, 3 + (i * 5) % 24, state !== 'draft');
        if (['draft', 'assigned'].includes(state)) continue;
        if (state === 'cancelled') { act('md', 'sales_orders', id, 'cancel'); continue; }
        const lot = domain.createLot(md, { code: `${code}-L${String(i + 1).padStart(3, '0')}`, itemId: items[code], siteId: site, qty, status: 'available', unitCost: costs[code], reason: 'opening', madeOn: today() });
        domain.post(md, { memo: 'Opening finished goods', refType: 'lots', refId: lot, siteId: site, lines: [['1210', qty * costs[code], 0], ['3000', 0, qty * costs[code]]] });
        if (state === 'counted') {
          const plan = planning.calculate(orderOf(id));
          const counts = Object.fromEntries([...plan.products, ...plan.materials].map(m => [m.item_id, domain.onHand(m.item_id, site)]));
          planning.stockCheck(ctx(manager), id, { counts, note: 'Counted on the shelf' });
          continue;
        }
        clear(id);
        act(manager, 'sales_orders', id, 'allocate');
        if (state === 'reserved') continue;
        const stops = db.all('SELECT * FROM order_locations WHERE sales_order_id = ? ORDER BY seq', id);
        if (state.startsWith('freight')) {
          freightTo(id, state === 'freight waiting' ? 'forwarded' : 'approved', { location_id: stops[0].location_id });
          continue;
        }
        const send = (stop, share) => {
          const estimate = freightTo(id, 'approved', { location_id: stop.location_id, qty: share });
          let left = share;
          const quantities = {};
          for (const a of db.all('SELECT id, qty FROM allocations WHERE sales_order_id = ? ORDER BY id', id)) {
            quantities[a.id] = Math.min(left, a.qty);
            left -= quantities[a.id];
          }
          const { dispatch_id } = ship(id, { freight_estimate_id: estimate.id, quantities });
          act(manager, 'dispatches', dispatch_id, 'deliver', { delivered_on: today(), received_by: 'Receiving desk' });
        };
        if (state === 'part shipped') { send(stops[0], stops.length > 1 ? stops[0].qty : Math.floor(qty / 2)); continue; }
        for (const stop of stops) send(stop, stop.qty);
        const invoice = db.get('SELECT * FROM invoices WHERE sales_order_id = ?', id);
        if (state !== 'unpaid') act('finance', 'invoices', invoice.id, 'receipt', { amount: state === 'paid' ? invoice.total / 100 : Math.floor(invoice.total / 300) });
        if (state === 'paid') act('finance', 'sales_orders', id, 'settle', { note: 'Paid in full' });
        backdate(since, addDays(today(), -(2 + i % 40)));
      }
    }

    salesHistory();
    finishedOrder();
    /* top the starting figures back up after the past order used materials */
    for (const [code, per] of Object.entries(target)) {
      for (const site of [kinshasa, lubumbashi]) {
        const short = per[site] - domain.onHand(items[code], site);
        if (short > 0) stock(site, code, short, false, 'TOP');
      }
    }
    stock(kinshasa, 'RFN500', 10000, true);
    stock(lubumbashi, 'RFN500', 1850, true);
    stock(kinshasa, 'RCN500', 6000, true);
    stock(lubumbashi, 'RCN500', 2500, true);
    domain.post(md, { memo: 'Opening stock topped up', lines: [['1200', Math.round(funding.stock), 0], ['1210', Math.round(funding.finished), 0], ['3000', 0, Math.round(funding.stock + funding.finished)]] });

    db.run('UPDATE notifications SET read_at = ? WHERE read_at IS NULL', nowIso());
    openOrders();
    if (large) moreOrders(120 - db.val('SELECT COUNT(*) FROM sales_orders'));
    db.run('INSERT INTO audit_log(at, action, entity) VALUES(?, ?, ?)', nowIso(), 'seed', 'database');
  });
  return pass;
}

module.exports = { seed };

if (require.main === module) {
  const pass = seed({ large: process.argv.includes('--large') });
  console.log('Company records created. Sign in with any of these accounts:');
  console.log(db.all('SELECT u.email, r.name role FROM users u JOIN user_roles x ON x.user_id = u.id JOIN roles r ON r.id = x.role_id ORDER BY r.level').map(u => `  ${u.email.padEnd(24)} ${u.role}`).join('\n'));
  console.log(process.env.ERP_SEED_PASSWORD ? 'Password: the value of ERP_SEED_PASSWORD' : `Password for all of them (shown once): ${pass}`);
}
