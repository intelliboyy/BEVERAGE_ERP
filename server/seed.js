'use strict';
// Populate company records through the application workflows.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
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
const common = require('./seed-common');

function plantCatalog() {
  const BW = { clock: { ymd: () => '000000', ws: new Date(0) } };
  const code = fs.readFileSync(path.join(db.ROOT, 'data', 'master-catalog.js'), 'utf8');
  vm.runInNewContext(code, { window: { BW } });
  return BW.data;
}

/** Extra invented activity, including the second plant, so every screen has something to show. */
function plantActivity({ ctx, act, items, lines, assets, customers, supplier, users, dept, kinshasa, lubumbashi, minor }) {
  lines.N1 = db.val("SELECT id FROM production_lines WHERE code = 'N1'");
  lines.N2 = db.insert('production_lines', { code: 'N2', name: 'Lubumbashi Line 2 · Can', site_id: lubumbashi, rated_per_hour: 1100, conversion_cost: minor(30 * 41.73) });
  [['N-101', 'N1', 'Blow moulder', 93], ['N-102', 'N1', 'Filler and capper', 86], ['N-201', 'N2', 'Can filler', 95], ['N-202', 'N2', 'Seamer', 79], ['N-901', null, 'Water treatment', 91]]
    .forEach(([code, line, name, health], i) => { assets[code] = db.insert('assets', { code, name, site_id: lubumbashi, line_id: lines[line] ?? null, health, next_pm_date: addDays(today(), 2 + i * 4) }); });

  /* second plant: two finished runs, one running, one waiting */
  for (const [sku, line, qty, stage] of [['CL300P', 'N1', 800, 'complete'], ['LM330C', 'N2', 600, 'complete'], ['CL300P', 'N1', 900, 'start'], ['LM330C', 'N2', 700, 'release'], ['SW500P', 'N1', 500, 'plan']]) {
    const { id } = crud.create(ctx('lubumbashi'), 'work_orders', { product_id: items[sku], line_id: lines[line], qty_planned: qty });
    if (stage === 'plan') continue;
    act('lubumbashi', 'work_orders', id, 'release');
    if (stage === 'release') continue;
    act('lubumbashi', 'work_orders', id, 'start');
    if (stage === 'complete') {
      act('lubumbashi', 'work_orders', id, 'complete', { qty_good: Math.round(qty * 0.975) });
      const day = addDays(today(), sku === 'CL300P' ? -2 : -1);
      db.run('UPDATE work_orders SET planned_date = ?, completed_on = ? WHERE id = ?', day, day, id);
      const lot = db.val('SELECT lot_id FROM work_orders WHERE id = ?', id);
      if (lot) db.run('UPDATE lots SET made_on = ? WHERE id = ?', day, lot);
    }
  }

  /* purchase orders for both plants, at every stage */
  for (const [vendor, site, code, qty, days, stage] of [
    ['Printline Labels', kinshasa, 'LBC', 200000, 5, 'submit'], ['Polypack Preforms', kinshasa, 'PF3', 150000, 2, 'submit'], ['Sweetland Sugars', lubumbashi, 'SUG', 6000, 4, 'submit'],
    ['Crownseal', lubumbashi, 'CAP', 250000, 6, 'draft'], ['Boxcraft', kinshasa, 'SHP', 5000, 7, 'draft'], ['Chemline', lubumbashi, 'CO2', 2000, 1, 'submit']]) {
    const { id } = crud.create(ctx('md'), 'purchase_orders', { supplier_id: supplier(vendor), site_id: site, expected_date: addDays(today(), days), lines: [{ item_id: items[code], qty }] });
    if (stage === 'submit') act('md', 'purchase_orders', id, 'submit');
    // Head office has asked each plant about one of these.
    if (code === 'PF3' || code === 'SUG') {
      approvePurchase(ctx, id);
      act('md', 'purchase_orders', id, 'allocate', { site_id: site });
    }
  }

  /* quotations and more orders */
  [[1, 'CL300P', 900, []], [2, 'LM330C', 500, ['send']], [3, 'SW500P', 300, ['send', 'accept']], [4, 'JJ250G', 250, ['send', 'decline']], [5, 'MG200T', 400, ['send']]].forEach(([c, sku, qty, steps]) => {
    const { id } = crud.create(ctx('md'), 'quotations', { customer_id: customers[c % customers.length], site_id: kinshasa, valid_until: addDays(today(), 15), lines: [{ item_id: items[sku], qty }] });
    for (const step of steps) act('md', 'quotations', id, step);
  });

  /* maintenance, deviations, tasks, expenses, leave */
  const ticket = (actor, asset, site, type, issue, stage) => {
    const { id } = crud.create(ctx(actor), 'tickets', { asset_id: assets[asset], site_id: site, type, issue });
    if (stage) act(actor, 'tickets', id, 'start');
    if (stage === 'close') act(actor, 'tickets', id, 'close', { resolution: 'Adjusted, tested and returned to service' });
  };
  ticket('plant', 'A-101', kinshasa, 'preventive', 'Monthly lubrication and mould check', 'start');
  ticket('plant', 'A-203', kinshasa, 'inspection', 'Seam thickness check', 'close');
  ticket('lubumbashi', 'N-202', lubumbashi, 'preventive', 'Seaming roll replacement due', '');
  ticket('lubumbashi', 'N-102', lubumbashi, 'inspection', 'Capper torque verification', 'close');
  for (const [title, site, due] of [['Label skew on Line 1 outfeed', kinshasa, 3], ['Low torque on checked closures', lubumbashi, 5]]) {
    crud.create(ctx('quality'), 'deviations', { title, site_id: site, owner_id: users.quality, due_date: addDays(today(), due) });
  }
  for (const [title, instructions] of [['Count closures at goods inward', 'Verify pallet labels against the delivery note.'], ['Calibrate the Brix meter', 'Use the 10 and 12 °Bx standards and record both.']]) {
    crud.create(ctx('lubumbashi'), 'tasks', { title, instructions, assignee_id: users.lubumbashi, site_id: lubumbashi, department_id: dept.PRD, due_date: addDays(today(), 1) });
  }
  for (const [actor, site, amount, description] of [['plant', kinshasa, 18500, 'Boiler water treatment chemicals'], ['lubumbashi', lubumbashi, 72000, 'Forklift repair'], ['lubumbashi', lubumbashi, 9400, 'Safety shoes and hairnets']]) {
    const { id } = crud.create(ctx(actor), 'expenses', { account_id: db.val("SELECT id FROM accounts WHERE code = '5200'"), amount, description, site_id: site });
    act(actor, 'expenses', id, 'submit');
    // One is already through the Managing Director and waiting for Finance.
    if (amount === 72000) domain.decide(ctx('md'), db.val("SELECT id FROM approvals WHERE entity = 'expenses' AND entity_id = ?", id), 'approved');
  }
}

/** One request at each kind of step, so every approver has something to look at. */
function openRequests({ ctx, items, supplier, kinshasa, lubumbashi }) {
  const raise = (actor, body) => {
    const { id } = crud.create(ctx(actor), 'requests', body);
    crud.act(ctx(actor), 'requests', id, 'submit', { version: 1 });
    return id;
  };
  raise('supervisor', { type: 'material', site_id: kinshasa, item_id: items.SUG, qty: 4000, description: 'Sucrose for the next blending run', needed_by: addDays(today(), 4), amount: 172000 });
  const stock = raise('plant', { type: 'material', site_id: kinshasa, item_id: items.CAP, qty: 300000, description: 'Closures running low', needed_by: addDays(today(), 6), amount: 240000 });
  crud.act(ctx('buyer'), 'requests', stock, 'quote', { version: 2, input: { supplier_id: supplier('Crownseal'), unit_price: 0.55, lead_days: 6 } });
  raise('technician2', { type: 'spare', site_id: lubumbashi, description: 'Seaming roll set for the can seamer', needed_by: addDays(today(), 3) });
  raise('quality', { type: 'lab', site_id: kinshasa, description: 'Brix standards and pH buffer kits', amount: 14500, needed_by: addDays(today(), 7) });
}

/** Completed workflows across requesting, payroll, leave and quality. */
function workflowHistory({ ctx, items, supplier, kinshasa, lubumbashi }) {
  const act = (actor, key, id, name, input) => crud.act(ctx(actor), key, id, name, { version: db.val(`SELECT version FROM ${key === 'leave' ? 'leave_requests' : key} WHERE id = ?`, id), input });
  const decide = (actor, entity, id, decision = 'approved', note) =>
    domain.decide(ctx(actor), db.val("SELECT id FROM approvals WHERE entity = ? AND entity_id = ? AND status = 'pending'", entity, id), decision, note);
  const raise = (actor, body) => {
    const { id } = crud.create(ctx(actor), 'requests', body);
    act(actor, 'requests', id, 'submit');
    return id;
  };

  /* requests: waiting for a purchase order, ordered, supplied, turned into an expense, refused */
  const material = (actor, manager, site, code, qty, amount, description) => {
    const id = raise(actor, { type: 'material', site_id: site, item_id: items[code], qty, amount, description, needed_by: addDays(today(), 8) });
    decide(manager, 'requests', id);
    decide('md', 'requests', id);
    return id;
  };
  material('supervisor2', 'lubumbashi', lubumbashi, 'CO2', 1500, 27000, 'CO₂ refill before the weekend run');
  const ordered = material('supervisor', 'plant', kinshasa, 'LBC', 120000, 48000, 'Labels for next week, 300 ml line');
  act('md', 'requests', ordered, 'order', { supplier_id: supplier('Printline Labels') });

  const spare = raise('technician', { type: 'spare', site_id: kinshasa, description: 'Gripper pads for the capper', needed_by: addDays(today(), 2) });
  decide('plant', 'requests', spare);
  act('plant', 'requests', spare, 'fulfil');
  const refused = raise('technician2', { type: 'spare', site_id: lubumbashi, description: 'Spare gearbox, to keep on the shelf' });
  decide('lubumbashi', 'requests', refused, 'rejected', 'Raise again with a quote after the service visit');

  const lab = raise('quality', { type: 'lab', site_id: lubumbashi, description: 'Microbiology media, one month', amount: 22800 });
  decide('lubumbashi', 'requests', lab);
  decide('md', 'expenses', db.val('SELECT expense_id FROM requests WHERE id = ?', lab));

  /* last month's payroll: Kinshasa paid, Lubumbashi waiting for the Managing Director */
  const last = new Date(Date.parse(today().slice(0, 7) + '-01T00:00:00Z') - 864e5).toISOString().slice(0, 7);
  for (const [site, finish] of [[kinshasa, true], [lubumbashi, false]]) {
    const { id } = crud.create(ctx('finance'), 'payroll_runs', { period: last, site_id: site });
    act('finance', 'payroll_runs', id, 'build');
    act('finance', 'payroll_runs', id, 'submit');
    if (!finish) continue;
    decide('md', 'payroll_runs', id);
    act('finance', 'payroll_runs', id, 'pay');
  }

  /* leave at different stages */
  for (const [actor, from, days, type, reason, approver] of [
    ['supervisor', 14, 1, 'casual', 'Personal work', null], ['worker2', 9, 0, 'sick', 'Medical check-up', null],
    ['technician', 20, 2, 'earned', 'Travel home', 'plant'], ['quality', 24, 1, 'casual', 'Family function', 'md']]) {
    const employee = db.val('SELECT e.id FROM employees e JOIN users u ON u.id = e.user_id WHERE u.email = ?', `${actor}@visio.internal`);
    const { id } = crud.create(ctx(actor), 'leave', { employee_id: employee, from_date: addDays(today(), from), to_date: addDays(today(), from + days), type, reason });
    act(actor, 'leave', id, 'submit');
    if (approver) decide(approver, 'leave_requests', id);
  }

  /* one deviation already investigated and closed */
  const { id: closed } = crud.create(ctx('quality'), 'deviations', {
    title: 'Fill volume drift on the can filler', site_id: kinshasa, due_date: addDays(today(), -2),
    root_cause: 'Worn valve seal on head 6', capa: 'Seal replaced and the head added to weekly checks'
  });
  act('quality', 'deviations', closed, 'close');

  /* only what still needs someone stays unread */
  db.run("UPDATE notifications SET read_at = ? WHERE title NOT LIKE 'Approval needed%' AND title NOT LIKE '%create the purchase order' AND title NOT LIKE '%accept or reject'", nowIso());
}

function approvePurchase(ctx, id) {
  const step = db.val("SELECT id FROM approvals WHERE entity='purchase_orders' AND entity_id=? AND status='pending'", id);
  domain.decide(ctx('finance'), step, 'approved');
}

function financeHistory({ ctx, act, items, supplier, kinshasa, lubumbashi }) {
  const now = new Date(today() + 'T00:00:00Z');
  const vendors = [
    ['Boxcraft', 'SHP', kinshasa, 'plant', 1250],
    ['Polypack Preforms', 'PF3', kinshasa, 'plant', 9050],
    ['Sweetland Sugars', 'SUG', lubumbashi, 'lubumbashi', 1400],
    ['Gasline Industrial', 'CO2', lubumbashi, 'lubumbashi', 280],
    ['Crownseal', 'CAP', kinshasa, 'plant', 8600]
  ];
  const overheads = [['5300', 'Power and water charges', 1831750], ['5200', 'Filler and compressor spares', 643725],
    ['5400', 'Distributor visits and office', 381750], ['5500', 'Microbiology testing and reagents', 211330]];
  for (let ago = 12; ago >= 1; ago--) {
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - ago, 5)).toISOString().slice(0, 10);
    overheads.forEach(([code, description, base], i) => {
      const actor = i % 2 ? 'lubumbashi' : 'plant';
      const date = addDays(month, i * 4);
      const { id } = crud.create(ctx(actor), 'expenses', { account_id: db.val('SELECT id FROM accounts WHERE code=?', code),
        amount: Math.round(base * (0.87 + ((ago + i * 5) % 9) / 30)), description, date, site_id: i % 2 ? lubumbashi : kinshasa });
      act(actor, 'expenses', id, 'submit');
      for (const approver of ['md', 'finance']) {
        domain.decide(ctx(approver), db.val("SELECT id FROM approvals WHERE entity='expenses' AND entity_id=? AND status='pending'", id), 'approved');
      }
    });
    vendors.forEach(([vendor, code, site_id, actor, base], i) => {
      const date = addDays(month, i * 3);
      const expected_date = addDays(date, 7);
      const qty = Math.round(base * (0.88 + ((ago * 3 + i) % 9) / 35));
      const { id } = crud.create(ctx('md'), 'purchase_orders', { supplier_id: supplier(vendor), site_id, date, expected_date,
        lines: [{ item_id: items[code], qty }] });
      act('md', 'purchase_orders', id, 'submit');
      approvePurchase(ctx, id);
      if (ago === 1) return;
      const received = addDays(expected_date, (ago + i) % 4 === 0 ? 4 : -1);
      act(actor, 'purchase_orders', id, 'receive');
      // Everything delivered waits in quarantine until Quality checks the delivery and releases it.
      for (const lot of db.all("SELECT DISTINCT lot_id FROM stock_moves WHERE ref_type='purchase_orders' AND ref_id=? AND reason='receipt'", id)) {
        const ins = crud.create(ctx('quality'), 'inspections', { lot_id: lot.lot_id, site_id, date: received, appearance: 'pass', quantity_ok: 'pass', certificate_ok: 'pass' });
        act('quality', 'inspections', ins.id, 'release');
      }
      db.run("UPDATE lots SET made_on=? WHERE id IN (SELECT lot_id FROM stock_moves WHERE ref_type='purchase_orders' AND ref_id=?)", received, id);
      db.run("UPDATE stock_moves SET at=? || substr(at,11) WHERE ref_type='purchase_orders' AND ref_id=?", received, id);
      db.run("UPDATE journals SET date=? WHERE ref_type='purchase_orders' AND ref_id=?", received, id);
      if (ago < 3) return;
      act('finance', 'purchase_orders', id, 'pay', { amount: db.val('SELECT received_value FROM purchase_orders WHERE id=?', id) / 100 });
      const paymentId = db.val('SELECT id FROM payments WHERE purchase_order_id=?', id);
      const paidOn = addDays(received, 21);
      db.update('payments', paymentId, { date: paidOn });
      db.run("UPDATE journals SET date=? WHERE ref_type='payments' AND ref_id=?", paidOn, paymentId);
    });
  }
}

/** Finance closes the books on every order that is shipped, paid and agrees with the ledger; the rest stay open for someone to look at. */
function settleHistory(act) {
  const stages = require('./stages');
  const ids = db.all("SELECT id FROM sales_orders WHERE status = 'dispatched' AND settled_at IS NULL").map(r => r.id);
  const open = stages.stagesFor(ids, stages.environment());
  for (const id of ids) {
    if ((open.get ? open.get(id) : open[id]).at?.key !== 'review') continue;
    try { act('finance', 'sales_orders', id, 'settle'); } catch (e) { if (e.status !== 409) throw e; }
  }
}

function finishTouches(act) {
  settleHistory(act);
  db.run("UPDATE sales_orders SET due_date=date(date, '+' || (2 + (id * 7) % 20) || ' days') WHERE date < ?", today());
  for (const p of db.all('SELECT id, date FROM payments WHERE reference IS NULL')) {
    const digits = String((p.id * 7919) % 1e8).padStart(8, '0');
    db.update('payments', p.id, { reference: 'VIR ' + p.date.replaceAll('-', '') + digits });
  }
}

function seed({ password } = {}) {
  db.open();
  rbac.syncRoles();
  domain.ensureChart();
  if (db.val('SELECT COUNT(*) FROM users')) throw new Error('The database already has users. Delete the data folder to seed again.');

  const D = plantCatalog();
  const pass = password || process.env.ERP_SEED_PASSWORD || crypto.randomBytes(9).toString('base64url') + '7a';
  auth.checkStrength(pass);
  const hash = auth.hashPassword(pass);
  const minor = cdf => Math.round(cdf * 100);

  db.tx(() => {
    db.run("INSERT INTO settings(key,value) VALUES('base_currency','CDF') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    db.insert('settings', { key: 'company_name', value: 'Brimworks Beverages SARL' });
    const plant = (code, city, state, rccm, tax_id, address) =>
      db.insert('sites', { code, name: 'Brimworks Beverages SARL - ' + city, city, state, rccm, tax_id, address, country: 'CD', currency: 'CDF' });
    const kinshasa = plant('KIN', 'Kinshasa', 'Kinshasa', 'CD/KIN/RCCM/26-B-01472', 'A2614072F', '18 avenue des Brasseurs, Limete');
    const lubumbashi = plant('LUB', 'Lubumbashi', 'Haut-Katanga', 'CD/LSH/RCCM/26-B-00631', 'A2606318K', '42 avenue des Ateliers, Kampemba');
    const dept = Object.fromEntries([['PRD', 'Production'], ['QA', 'Quality'], ['MNT', 'Maintenance'], ['SAL', 'Sales'], ['FIN', 'Finance'], ['HR', 'People'], ['SCM', 'Supply chain'], ['IT', 'IT']]
      .map(([code, name]) => [code, db.insert('departments', { code, name })]));

    /* people */
    const users = {};
    let n = 0;
    const person = (key, name, role, site, department, manager, designation, salary) => {
      const id = db.insert('users', { email: `${key}@visio.internal`, name, photo: common.photoOf(key), password_hash: hash, site_id: site, department_id: dept[department], manager_id: manager ? users[manager] : null });
      db.run('INSERT INTO user_roles SELECT ?, id FROM roles WHERE key = ?', id, role);
      db.insert('employees', { code: `E${String(++n).padStart(3, '0')}`, name, user_id: id, site_id: site, department_id: dept[department], designation, join_date: '2025-04-01', monthly_salary: minor(salary * 18) });
      users[key] = id;
    };
    person('md', 'Nadine Ilunga', 'managing_director', kinshasa, 'FIN', null, 'Managing Director', 450000);
    person('finance', 'Pascal Mbemba', 'finance_head', kinshasa, 'FIN', 'md', 'Finance Head', 220000);
    person('buyer', 'Mireille Kasongo', 'procurement_manager', kinshasa, 'SCM', 'md', 'Procurement Manager', 120000);
    person('quality', 'Yves Kabuya', 'quality_manager', kinshasa, 'QA', 'md', 'Quality Manager', 125000);
    person('hr', 'Chantal Mukendi', 'hr_manager', kinshasa, 'HR', 'md', 'HR Manager', 115000);
    person('sales', 'Joël Banza', 'sales_manager', kinshasa, 'SAL', 'md', 'Sales Manager', 130000);
    person('plant', 'Patricia Mbuyi', 'site_manager', kinshasa, 'PRD', 'md', 'Plant Manager, Kinshasa', 140000);
    person('lubumbashi', 'Alain Kalala', 'site_manager', lubumbashi, 'PRD', 'md', 'Plant Manager, Lubumbashi', 135000);
    person('supervisor', 'Rosalie Tshibanda', 'supervisor', kinshasa, 'PRD', 'plant', 'Shift Supervisor', 55000);
    person('supervisor2', 'Luc Nzita', 'supervisor', lubumbashi, 'PRD', 'lubumbashi', 'Shift Supervisor', 53000);
    person('technician', 'Junior Kapinga', 'maintenance_technician', kinshasa, 'MNT', 'plant', 'Technician', 32000);
    person('technician2', 'Esther Mavungu', 'maintenance_technician', lubumbashi, 'MNT', 'lubumbashi', 'Technician', 31000);
    person('worker', 'David Mwamba', 'worker', kinshasa, 'PRD', 'supervisor', 'Line Operator', 24000);
    person('worker2', 'Céline Mutombo', 'worker', lubumbashi, 'PRD', 'supervisor2', 'Line Operator', 23000);

    const ctx = key => ({ user: rbac.load(db.get('SELECT * FROM users WHERE id = ?', users[key])), ip: 'seed', historyImport: true });
    const md = ctx('md');

    const suppliers = {};
    const directory = {
      'Sweetfield Sugars': ['Sucrerie Mbali SARL', 'Matadi', 'Kongo Central'],
      'Aroma Labs': ['Arômes Nsele SARL', 'Kinshasa', 'Kinshasa'],
      'Citrus Pure': ['Vergers Kalamu SARL', 'Kisangani', 'Tshopo'],
      'Pulpco Foods': ['Pulpe Lomami SARL', 'Mbuji-Mayi', 'Kasaï Oriental'],
      Chemline: ['Réactifs Lualaba SARL', 'Kolwezi', 'Lualaba'],
      'Spice Route Blends': ['Épices Kivu SARL', 'Bukavu', 'Sud-Kivu'],
      'Gasline Industrial': ['Gaz Mupala SARL', 'Lubumbashi', 'Haut-Katanga'],
      'Polypack Preforms': ['Plastiques Kinsuka SARL', 'Kinshasa', 'Kinshasa'],
      'Printline Labels': ['Imprimerie Lufira SARL', 'Likasi', 'Haut-Katanga'],
      Flexifilm: ['Films Lemba SARL', 'Kinshasa', 'Kinshasa'],
      'Canmet Packaging': ['Métal Kafue Packaging Ltd', 'Ndola', 'Copperbelt', 'ZM'],
      Boxcraft: ['Cartonnerie Lukaya SARL', 'Matadi', 'Kongo Central'],
      'Asepta Packaging': ['Kafue Carton Systems Ltd', 'Kitwe', 'Copperbelt', 'ZM'],
      Crownseal: ['Bouchons Kimia SARL', 'Goma', 'Nord-Kivu'],
      'Sweetland Sugars': ['Sucrerie Kasaï SARL', 'Kananga', 'Kasaï Central']
    };
    const supplier = key => {
      if (suppliers[key]) return suppliers[key];
      const [name, city, state, country = 'CD'] = directory[key];
      const i = Object.keys(directory).indexOf(key) + 1;
      return (suppliers[key] = db.insert('suppliers', {
        name, city, state, country, gstin: country === 'CD' ? 'A26018' + String(i).padStart(2, '0') + 'X' : '10063057' + i,
        phone: (country === 'CD' ? '+243810240' : '+260960240') + String(i).padStart(3, '0')
      }));
    };
    const HSN = { SUG: '1701', PF3: '3923', PF5: '3923', CAP: '8309', CRW: '8309', CNE: '8309', CO2: '2811', LBC: '4821', LBS: '4821', LBJ: '4821', SHP: '4819', TRY: '4819', ACB: '4819',
      SHR: '3920', CNL: '7612', CNO: '7612', STR: '3917', CCN: '3302', LMF: '3302', ORC: '2009', MPP: '2008', CIT: '2918', PHA: '2809', SBZ: '2916', ASC: '2936', JJS: '0910', BKS: '2501', MIN: '2106', WTR: '2201' };
    const items = {};
    const costs = {};
    for (const [code, v] of Object.entries(D.INV)) {
      const [name, cls, , uom, reorder, , , , sup, cost, lead, moq] = v;
      costs[code] = minor(cost * 41.73);
      items[code] = db.insert('items', {
        code, name: common.NAMES[code] || name, kind: cls.toLowerCase(), uom, reorder_point: cls === 'Utility' ? 0 : reorder, moq, lead_days: lead,
        hsn: HSN[code], std_cost: costs[code], gst_rate: vat.standard.rate, supplier_id: cls === 'Utility' ? null : supplier(sup)
      });
    }
    const version = (productId, bom, approve = true) => {
      const { version_id: id } = recipes.save(ctx('plant'), { product: { id: productId }, components: bom.map(([code, qty]) => ({ component_id: items[code], qty })) });
      recipes.transition(ctx('plant'), id, 'submit');
      if (approve) recipes.transition(ctx('quality'), id, 'approve');
    };
    const prices = { CL300P: 26940, SW500P: 20750, LM330C: 36480, OR330C: 36190, MG200T: 32760, JJ250G: 23280 };
    const conversion = amount => minor(amount * 41.73);
    for (const [code, s] of Object.entries(D.SKUS)) {
      const category = code === 'SW500P' ? 'mineral_water' : code === 'MG200T' ? 'juice' : 'sweetened_drinks';
      items[code] = db.insert('items', { code, name: common.NAMES[code] || s.n, kind: 'finished', uom: 'case',
        price: minor(prices[code]), gst_rate: vat.standard.rate, excise_rate: excise[category].rate, hsn: s.hsn, shelf_life_days: s.life });
      const r = D.RECIPES[s.rec];
      const litres = (s.pack * s.ml) / 1000;
      const bom = [...r.items.map(([c, q]) => [c, (q * litres) / 1000]), ...D.PACKS[s.pk]];
      version(items[code], bom);
      if (code === 'CL300P') version(items[code], bom, false);
      if (code === 'LM330C') version(items[code], bom);
      costs[code] = Math.round(bom.reduce((sum, [c, qty]) => sum + qty * costs[c], 0)) + conversion(D.LN(s.line).conv);
      db.update('items', items[code], { std_cost: costs[code] });
      const r2 = v => (v == null ? v : Math.round(v * 100) / 100);
      db.insert('specs', {
        product_id: items[code],
        brix_min: r2(r.brix ? r.brix - 0.2 : 0), brix_max: r2(r.brix ? r.brix + 0.2 : 0.1),
        co2_min: r2(r.co2 ? r.co2 - 0.2 : null), co2_max: r2(r.co2 ? r.co2 + 0.2 : null),
        ph_min: r2(r.ph - 0.1), ph_max: r2(r.ph + 0.1), fill_min: s.ml, fill_max: r2(s.ml * 1.02)
      });
    }
    const nectarMaterials = [
      ['FNC', common.NAMES.FNC, 'raw', 'kg', 0.02, 8290, 'Pulpco Foods', 5, 600, 175],
      ['FNS', common.NAMES.FNS, 'raw', 'kg', 0.01, 1735, 'Sweetfield Sugars', 3, 500, 290],
      ['FNB', common.NAMES.FNB, 'pack', 'pcs', 1, 188, 'Polypack Preforms', 4, 32000, 6500],
      ['FNK', common.NAMES.FNK, 'pack', 'pcs', 1, 47, 'Crownseal', 3, 45000, 12000],
      ['FNL', common.NAMES.FNL, 'pack', 'pcs', 1, 32, 'Printline Labels', 6, 38000, 4900]
    ];
    for (const [code, name, kind, uom, , cost, vendor, lead_days] of nectarMaterials) {
      costs[code] = minor(cost);
      items[code] = db.insert('items', { code, name, kind, uom, std_cost: costs[code], gst_rate: vat.standard.rate,
        supplier_id: supplier(vendor), lead_days, reorder_point: 0 });
    }
    costs.RFN500 = minor(578.15);
    items.RFN500 = db.insert('items', { code: 'RFN500', name: common.NAMES.RFN500, kind: 'finished', uom: 'bottle',
      price: minor(1645), std_cost: costs.RFN500, gst_rate: vat.standard.rate, excise_rate: excise.juice.rate, shelf_life_days: 180, reorder_point: 0 });
    version(items.RFN500, nectarMaterials.map(([code, , , , qty]) => [code, qty]));
    db.insert('specs', { product_id: items.RFN500, brix_min: 11.8, brix_max: 12.2, ph_min: 3.3, ph_max: 3.6, fill_min: 500, fill_max: 510 });
    const lines = {};
    for (const l of D.LINES) {
      lines[l.id] = db.insert('production_lines', { code: l.id, name: l.name, site_id: kinshasa, rated_per_hour: Math.round(l.rated / 24), conversion_cost: conversion(l.conv) });
    }
    db.insert('production_lines', { code: 'N1', name: 'Lubumbashi Line 1 · PET', site_id: lubumbashi, rated_per_hour: 700, conversion_cost: minor(28 * 41.73) });
    for (const [site_id, code, rated_per_hour] of [[kinshasa, 'KMJ', 2300], [lubumbashi, 'LMJ', 1350]]) {
      lines[code] = db.insert('production_lines', { code, name: 'Juice bottling', site_id, rated_per_hour, conversion_cost: minor(128) });
    }
    const assets = {};
    D.ASSETS.forEach(([code, line, name, health], i) => {
      assets[code] = db.insert('assets', { code, name, site_id: kinshasa, line_id: lines[line] ?? null, health, next_pm_date: addDays(today(), 1 + i * 2) });
    });
    const customer = (name, city, state, creditLimit, i, country = 'CD') => db.insert('customers', {
      name, city, state, country, credit_limit: minor(creditLimit), gstin: 'A26320' + i + 'M',
      phone: (country === 'CD' ? '+243820140' : '+260970140') + String(i).padStart(3, '0'), address: (30 + i) + ' avenue du Commerce, ' + city
    });
    const customers = [
      ['Distribution Mabanga SARL', 'Kinshasa', 'Kinshasa', 125000000],
      ['Marchés Kitoko SARL', 'Matadi', 'Kongo Central', 289000000],
      ['Dépôts Kivu Mosi SARL', 'Goma', 'Nord-Kivu', 269000000],
      ['Négoce Bupole SARL', 'Lubumbashi', 'Haut-Katanga', 312000000],
      ['Comptoir Lukunga SARL', 'Kinshasa', 'Kinshasa', 111000000],
      ['Distribution Lualaba Est SARL', 'Kolwezi', 'Lualaba', 208000000]
    ].map(([name, city, state, limit], i) => customer(name, city, state, limit, i + 1));
    customer('FreshDrop Distributor', 'Kinshasa', 'Kinshasa', 500000000, 7);
    customer('Copperleaf Beverage Distribution Ltd', 'Ndola', 'Copperbelt', 238000000, 8, 'ZM');

    common.fleet([kinshasa, lubumbashi]);
    common.locations();

    /* opening stock, funded by owner equity */
    let opening = 0;
    for (const [code, v] of Object.entries(D.INV)) {
      const [, cls, stock, , , , lot] = v;
      // Kinshasa runs thin on sucrose and citrus concentrate, so the buying plan has real shortages to cover.
      for (const [site, share] of [[kinshasa, { SUG: 0.38, ORC: 0.5 }[code] || 1], [lubumbashi, 0.9]]) {
        const qty = Math.round(stock * share);
        if (cls !== 'Utility') opening += qty * costs[code];
        domain.createLot(md, { code: lot, itemId: items[code], siteId: site, qty, status: 'available', unitCost: cls === 'Utility' ? 0 : costs[code], reason: 'opening', madeOn: today() });
      }
    }
    let openingFinished = 0;
    const stock = (siteId, code, qty, finished = false, suffix = 'OPEN') => {
      domain.createLot(md, { code: code + '-' + suffix, itemId: items[code], siteId, qty, status: 'available',
        unitCost: costs[code], reason: 'opening', madeOn: today() });
      if (finished) openingFinished += qty * costs[code];
      else opening += qty * costs[code];
    };
    for (const [code, , , , , , , , kin, lub] of nectarMaterials) {
      stock(kinshasa, code, kin);
      stock(lubumbashi, code, lub);
    }
    const seasonal = [0.83, 0.84, 0.86, 0.93, 1.08, 1.22, 1.34, 1.41, 1.27, 0.98, 0.87, 0.91];
    const history = [];
    const now = new Date(today() + 'T00:00:00Z');
    for (let ago = 18; ago >= 1; ago--) {
      const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - ago, 10));
      Object.keys(prices).concat('RFN500').forEach((code, i) => {
        const site = (ago + i) % 3 ? kinshasa : lubumbashi;
        history.push({ code, site, day: month.toISOString().slice(0, 10),
          qty: Math.round((code === 'RFN500' ? 1800 : 2200 + i * 350) * seasonal[month.getUTCMonth()] * (0.98 + ((ago * 7 + i) % 8) / 100)) });
      });
    }
    const openingDate = addDays(history[0].day, -1);
    db.run("UPDATE lots SET made_on=?", openingDate);
    db.run("UPDATE stock_moves SET at=? || substr(at,11) WHERE reason='opening'", openingDate);
    domain.post(md, { date: openingDate, memo: 'Opening balances',
      lines: [['1000', minor(2500000000), 0], ['1200', Math.round(opening), 0], ['3000', 0, minor(2500000000) + Math.round(opening)]] });

    /* Historical transactions use the application workflows before dates are set. */
    const HISTORY = ['work_orders', 'lots', 'inspections', 'sales_orders', 'dispatches', 'invoices', 'journals', 'stock_moves', 'payments'];
    const marks = () => Object.fromEntries(HISTORY.map(t => [t, db.val(`SELECT COALESCE(MAX(id), 0) FROM ${t}`)]));
    const backdate = (since, day, due) => {
      const set = (table, sql, ...p) => db.run(`UPDATE ${table} SET ${sql} WHERE id > ?`, ...p, since[table]);
      set('work_orders', 'planned_date = ?, completed_on = ?', day, day);
      set('lots', "made_on=?, expires_on=CASE WHEN expires_on IS NOT NULL THEN date(?, '+' || (SELECT shelf_life_days FROM items WHERE id=lots.item_id) || ' days') END", day, day);
      set('inspections', 'date = ?', day);
      set('sales_orders', 'date = ?, due_date = ?', day, day);
      set('dispatches', 'date = ?', day);
      set('invoices', 'date = ?, due_date = ?', day, due);
      set('journals', 'date = ?', day);
      set('payments', 'date = ?', day);
      set('stock_moves', 'at = ? || substr(at, 11)', day);
    };
    const act = (actor, key, id, name, input) => {
      const row = db.get(`SELECT * FROM ${key} WHERE id = ?`, id);
      return crud.act(ctx(actor), key, id, name, { version: row.version, input });
    };
    const as = (stage, so) => ctx(['budget'].includes(stage) ? 'finance' : ['incoming', 'laboratory'].includes(stage) ? 'quality' : so.site_id === kinshasa ? 'plant' : 'lubumbashi');
    const loads = Object.values(Object.groupBy(history, row => row.day + '/' + row.site));
    for (const [i, load] of loads.entries()) {
      const { site, day } = load[0];
      const since = marks();
      let gross = 0;
      for (const { code, qty } of load) {
        const value = qty * costs[code];
        const lotId = domain.createLot(md, { code: code + '-' + day.slice(0, 7), itemId: items[code], siteId: site, qty,
          status: 'available', unitCost: costs[code], reason: 'opening' });
        domain.post(md, { memo: 'Opening finished goods', refType: 'lots', refId: lotId, siteId: site,
          lines: [['1210', value, 0], ['3000', 0, value]] });
        const product = db.get('SELECT price,excise_rate,gst_rate FROM items WHERE id=?', items[code]);
        gross += qty * product.price * (1 + product.excise_rate / 100) * (1 + product.gst_rate / 100);
      }
      // A distributor receives mixed loads from one plant within its credit limit.
      const customer = customers[i % customers.length];
      const credit = db.val('SELECT credit_limit FROM customers WHERE id=?', customer);
      const parts = Math.ceil(gross / credit);
      for (let part = 0; part < parts; part++) {
        const lines = load.map(({ code, qty }) => ({ item_id: items[code],
          qty: Math.floor(qty * (part + 1) / parts) - Math.floor(qty * part / parts) }));
        const { id } = crud.create(md, 'sales_orders', { customer_id: customer, site_id: site, date: day, lines });
        act('md', 'sales_orders', id, 'confirm');
        require('./signoff').clear(id, as);
        for (const step of ['allocate', 'dispatch']) act('md', 'sales_orders', id, step);
        const invoice = db.get('SELECT * FROM invoices WHERE sales_order_id=?', id);
        act('md', 'dispatches', db.val('SELECT id FROM dispatches WHERE sales_order_id=?', id), 'deliver', { delivered_on: day, received_by: 'Distribution receiving desk' });
        act('finance', 'invoices', invoice.id, 'receipt', { amount: invoice.total / 100 });
      }
      backdate(since, day, addDays(day, 30));
    }
    stock(kinshasa, 'RFN500', 10000, true);
    stock(lubumbashi, 'RFN500', 1850, true);
    domain.post(md, { memo: 'Fruit nectar opening inventory', lines: [['1210', openingFinished, 0], ['3000', 0, openingFinished]] });

    const plan = [['CL300P', 'L1', 1900], ['LM330C', 'L2', 1600], ['JJ250G', 'L4', 1300], ['SW500P', 'L1', 1500], ['MG200T', 'L3', 650]];
    for (let ago = 13; ago >= 1; ago--) {
      const since = marks();
      const i = 13 - ago;
      const [sku, line, base] = plan[i % plan.length];
      const scatter = Math.sin((i + 31) * 12.9898) * 43758.5453;
      const qty = Math.round(base * (0.84 + (scatter - Math.floor(scatter)) * 0.28));
      const { id } = crud.create(ctx('plant'), 'work_orders', { product_id: items[sku], line_id: lines[line], qty_planned: qty, assignee_id: users.worker });
      act('plant', 'work_orders', id, 'release');
      act('plant', 'work_orders', id, 'start');
      act('plant', 'work_orders', id, 'complete', { qty_good: Math.round(qty * (0.955 + ((i * 3) % 5) / 100)) });
      const lot = db.val('SELECT lot_id FROM work_orders WHERE id = ?', id);
      const spec = db.get('SELECT s.* FROM specs s JOIN lots l ON l.item_id = s.product_id WHERE l.id = ?', lot);
      for (let sample = 0; sample < 3; sample++) {
        // Repeatable scatter inside the specification.
        const wave = (((Math.sin(i * 12.9898 + sample * 78.233) * 43758.5453) % 1) * 0.34) + Math.sin(i / 3) * 0.08;
        const read = (a, b) => (a == null ? undefined : Math.round(((a + b) / 2 + wave * (b - a)) * 100) / 100);
        const ins = crud.create(ctx('quality'), 'inspections', { lot_id: lot, site_id: kinshasa, micro: 'pass', brix: read(spec.brix_min, spec.brix_max), co2: read(spec.co2_min, spec.co2_max), ph: read(spec.ph_min, spec.ph_max), fill_ml: read(spec.fill_min, spec.fill_max) });
        if (sample === 2) act('quality', 'inspections', ins.id, 'release');
      }
      const so = crud.create(ctx('md'), 'sales_orders', { customer_id: customers[(i * 5) % customers.length], site_id: kinshasa, lines: [{ item_id: items[sku], qty: Math.round(qty * 0.02) * 10 }] });
      act('md', 'sales_orders', so.id, 'confirm');
      require('./signoff').clear(so.id, as);
      for (const step of ['allocate', 'dispatch']) act('md', 'sales_orders', so.id, step);
      const invoice = db.get('SELECT * FROM invoices WHERE sales_order_id = ?', so.id);
      if (i % 3 !== 2) act('finance', 'invoices', invoice.id, 'receipt', { amount: invoice.total / 100 });
      const age = i % 3 === 2 ? 42 + 15 * Math.floor(i / 3) : ago;
      backdate(since, addDays(today(), -age), addDays(today(), 30 - age));
      for (const e of db.all('SELECT * FROM employees')) {
        const absent = (e.id * 7 + i * 3) % 17 === 0;
        db.insert('attendance', { employee_id: e.id, site_id: e.site_id, department_id: e.department_id, date: addDays(today(), -ago), check_in: absent ? null : '06:02', check_out: absent ? null : '14:05', status: absent ? 'absent' : 'present' });
      }
    }

    /* production today: completed, running, ready and planned */
    const make = (sku, line, qty, { complete = true, release = true, finishedAgo = 0, lab = 'pass', sales_order_id } = {}) => {
      const { id } = crud.create(ctx('plant'), 'work_orders', { product_id: items[sku], line_id: lines[line], qty_planned: qty, assignee_id: users.worker, sales_order_id });
      const step = (actor, name, input) => act(actor, 'work_orders', id, name, input);
      if (!release) return id;
      step('plant', 'release');
      if (!complete) return id;
      step('plant', 'start');
      step('plant', 'complete', { qty_good: Math.round(qty * 0.985) });
      if (finishedAgo) {
        const day = addDays(today(), -finishedAgo);
        db.run('UPDATE work_orders SET planned_date = ?, completed_on = ? WHERE id = ?', day, day, id);
        const lotId = db.val('SELECT lot_id FROM work_orders WHERE id = ?', id);
        if (lotId) db.run('UPDATE lots SET made_on = ? WHERE id = ?', day, lotId);
      }
      const lot = db.val('SELECT lot_id FROM work_orders WHERE id = ?', id);
      if (!lab) return id;
      const spec = db.get('SELECT s.* FROM specs s JOIN lots l ON l.item_id = s.product_id WHERE l.id = ?', lot);
      const mid = (a, b) => (a == null ? undefined : Math.round(((a + b) / 2) * 100) / 100);
      const ins = crud.create(ctx('quality'), 'inspections', {
        lot_id: lot, site_id: kinshasa, micro: lab, brix: lab === 'fail' ? spec.brix_max + 0.1 : mid(spec.brix_min, spec.brix_max), co2: mid(spec.co2_min, spec.co2_max), ph: mid(spec.ph_min, spec.ph_max), fill_ml: mid(spec.fill_min, spec.fill_max)
      });
      if (finishedAgo) db.run('UPDATE inspections SET date = ? WHERE id = ?', addDays(today(), -finishedAgo), ins.id);
      if (lab === 'pass') act('quality', 'inspections', ins.id, 'release');
      return id;
    };
    make('CL300P', 'L1', 1400, { finishedAgo: 1 });
    make('LM330C', 'L2', 900, { finishedAgo: 2 });
    make('MG200T', 'L3', 500, { finishedAgo: 3 });
    make('JJ250G', 'L4', 600, { finishedAgo: 4 });
    make('SW500P', 'L1', 3000, { complete: false });
    make('LM330C', 'L2', 2200, { complete: false });
    make('MG200T', 'L3', 900, { complete: false });
    // Two lines are running; the others are ready or stopped.
    for (const code of ['L1', 'L2']) {
      act('plant', 'work_orders', db.val("SELECT id FROM work_orders WHERE status = 'released' AND line_id = ?", lines[code]), 'start');
    }
    make('OR330C', 'L2', 1500, { release: false });

    /* The plant counts the stock an order needs before anything is bought or made for it. */
    const checkStock = id => {
      const so = db.get('SELECT * FROM sales_orders WHERE id = ?', id);
      const plan = planning.calculate(so);
      const counts = {};
      for (const item of new Set([...plan.products.map(p => p.item_id), ...plan.materials.map(m => m.item_id)])) counts[item] = domain.onHand(item, so.site_id);
      planning.stockCheck(ctx(so.site_id === kinshasa ? 'plant' : 'lubumbashi'), id, { counts, note: 'Counted on the shelf' });
    };

    /* sales through the whole cycle */
    const order = (customer, lineItems, steps, site = kinshasa, due = 2) => {
      const { id } = crud.create(ctx('md'), 'sales_orders', { customer_id: customers[customer], site_id: site, due_date: addDays(today(), due), lines: lineItems.map(([sku, qty]) => ({ item_id: items[sku], qty })) });
      for (const step of steps) {
        if (step === 'allocate') require('./signoff').clear(id, as);
        act('md', 'sales_orders', id, step);
      }
      return id;
    };
    order(0, [['CL300P', 420]], ['confirm', 'allocate', 'dispatch']);
    const freightOrder = order(1, [['LM330C', 300], ['CL300P', 180]], ['confirm', 'allocate', 'dispatch']);
    act('md', 'dispatches', db.val('SELECT id FROM dispatches WHERE sales_order_id=?', freightOrder), 'freight',
      { amount: 186375, note: 'Haulage from Limete to Matadi' });
    order(2, [['JJ250G', 800]], ['confirm', 'allocate']);
    order(3, [['MG200T', 900]], ['confirm']);
    order(4, [['CL300P', 500]], []);
    order(3, [['RFN500', 9000]], ['confirm'], lubumbashi, -3);
    order(5, [['RFN500', 2200]], [], lubumbashi, 7);
    order(0, [['MG200T', 380]], [], kinshasa, 12);
    order(3, [['LM330C', 180]], ['confirm'], lubumbashi, 5);
    for (const [i, approve] of [false, true].entries()) {
      const site = approve ? lubumbashi : kinshasa;
      const so = order(i + 1, [['LM330C', 3200]], ['confirm'], site, 9 + i);
      checkStock(so);
      const { id } = crud.create(md, 'purchase_orders', { supplier_id: supplier('Canmet Packaging'), site_id: site,
        expected_date: addDays(today(), 4 + i), lines: [{ item_id: items.CNL, qty: 55000 }] });
      domain.linkOrder(so, 'purchase_orders', id);
      act('md', 'purchase_orders', id, 'submit');
      if (approve) approvePurchase(ctx, id);
    }
    for (const [i, lab] of [null, 'fail', 'pass'].entries()) {
      const so = order(i, [['SW500P', 400]], ['confirm']);
      checkStock(so);
      require('./signoff').clear(so, as);
      const wo = make('SW500P', 'L1', 425, { sales_order_id: so, complete: i < 2, lab });
      if (i === 2) act('plant', 'work_orders', wo, 'start');
    }
    const part = order(2, [['CL300P', 220]], ['confirm', 'allocate']);
    const allocation = db.get('SELECT id, qty FROM allocations WHERE sales_order_id=? AND qty>1 LIMIT 1', part);
    act('md', 'sales_orders', part, 'dispatch', { quantities: { [allocation.id]: Math.floor(allocation.qty / 2) },
      transporter: 'Transport Lukaya SARL', vehicle: 'KN 4821 BC', driver: 'Martin Luyeye', expected_on: addDays(today(), 1) });
    const paidOrder = order(4, [['SW500P', 140]], ['confirm', 'allocate', 'dispatch']);
    const invoice = db.get('SELECT * FROM invoices WHERE sales_order_id=?', paidOrder);
    act('finance', 'invoices', invoice.id, 'receipt', { amount: Math.floor(invoice.total / 300) });
    const closedOrder = order(5, [['CL300P', 130]], ['confirm', 'allocate', 'dispatch']);
    act('md', 'dispatches', db.val('SELECT id FROM dispatches WHERE sales_order_id=?', closedOrder), 'deliver',
      { delivered_on: today(), received_by: 'Solange Kamona' });
    const closedInvoice = db.get('SELECT * FROM invoices WHERE sales_order_id=?', closedOrder);
    act('finance', 'invoices', closedInvoice.id, 'receipt', { amount: closedInvoice.total / 100 });

    /* purchasing, maintenance, people */
    const po = crud.create(ctx('md'), 'purchase_orders', { supplier_id: supplier('Citrus Pure'), site_id: kinshasa, expected_date: addDays(today(), 3), lines: [{ item_id: items.ORC, qty: 400 }] });
    crud.act(ctx('md'), 'purchase_orders', po.id, 'submit', { version: 1 });
    const { id: claim } = crud.create(ctx('plant'), 'expenses', { account_id: db.val("SELECT id FROM accounts WHERE code = '5200'"), amount: 68000, description: 'Compressor overhaul parts', site_id: kinshasa });
    crud.act(ctx('plant'), 'expenses', claim, 'submit', { version: 1 });
    crud.create(ctx('plant'), 'tickets', { asset_id: assets['A-402'], site_id: kinshasa, type: 'breakdown', issue: 'Crowner jam at filler outfeed', assignee_id: users.technician });
    for (const [title, who, instructions] of [
      ['Changeover to Sparkling 500 on Line 1', 'worker', 'Stage labels and closures, set the date coder, get first-off sample approved.'],
      ['Record CO₂ readings every hour', 'worker', 'Use the line gauge and enter readings in the quality log.'],
      ['Verify CIP records for Line 2', 'supervisor', 'Check caustic concentration and temperature were signed.']
    ]) crud.create(ctx('plant'), 'tasks', { title, instructions, assignee_id: users[who], site_id: kinshasa, department_id: dept.PRD, due_date: today() });
    const employees = db.all('SELECT * FROM employees');
    for (const e of employees) {
      if (e.user_id === users.worker) continue;
      db.insert('attendance', { employee_id: e.id, site_id: e.site_id, department_id: e.department_id, date: today(), check_in: '06:05' });
    }
    const leave = crud.create(ctx('worker'), 'leave', { employee_id: db.val('SELECT id FROM employees WHERE user_id = ?', users.worker), from_date: addDays(today(), 10), to_date: addDays(today(), 11), type: 'casual', reason: 'Family function' });
    crud.act(ctx('worker'), 'leave', leave.id, 'submit', { version: 1 });
    plantActivity({ ctx, act: (actor, key, id, name, input) => crud.act(ctx(actor), key, id, name, { version: db.val(`SELECT version FROM ${key} WHERE id = ?`, id), input }), items, lines, assets, customers, supplier, users, dept, kinshasa, lubumbashi, minor });
    // Runs on both shifts build the batch, stock movements and journal together.
    const runs = [['L1','SW500P'], ['L2','LM330C'], ['L3','MG200T'], ['L4','JJ250G'],
      ['KMJ','JJ250G'], ['N1','CL300P'], ['N2','LM330C'], ['LMJ','JJ250G']];
    for (let ago = 13; ago >= 0; ago--) {
      const day = addDays(today(), -ago);
      const since = marks();
      for (const [i, [line, sku]] of runs.entries()) {
        if ((ago + i) % 4 === 0) continue;
        const site_id = i < 5 ? kinshasa : lubumbashi;
        const actor = i < 5 ? 'plant' : 'lubumbashi';
        const qty = 150 + (ago * 17 + i * 13) % 90;
        const good = qty - 3 - (ago + i) % 9;
        const { id } = crud.create(ctx(actor), 'work_orders', { line_id: lines[line], product_id: items[sku], qty_planned: qty, planned_date: day });
        act(actor, 'work_orders', id, 'release');
        act(actor, 'work_orders', id, 'start');
        act(actor, 'work_orders', id, 'complete', { qty_good: good, qty_rejected: (ago + i) % 3, downtime_min: (ago * 5 + i) % 18 });
        const lot_id = db.val('SELECT lot_id FROM work_orders WHERE id=?', id);
        const spec = db.get('SELECT * FROM specs WHERE product_id=?', items[sku]);
        const fail = (ago * runs.length + i) % 11 === 0;
        const position = (2 + (ago + i * 3) % 7) / 10;
        const values = {};
        for (const [field, prefix] of [['brix','brix'], ['ph','ph'], ['co2','co2'], ['fill_ml','fill']]) {
          const lo = spec[prefix + '_min'], hi = spec[prefix + '_max'];
          if (lo != null && hi != null) values[field] = Math.round((lo + position * (hi - lo)) * 100) / 100;
        }
        if (fail) values.fill_ml = spec.fill_max + 1;
        const inspection = crud.create(ctx('quality'), 'inspections', { lot_id, site_id, date: day, micro: 'pass', ...values });
        act('quality', 'inspections', inspection.id, fail ? 'reject' : 'release');
        // A blocked batch from an earlier day has already been scrapped; the deviation stays on record.
        if (fail && ago > 0) domain.adjustLot(ctx('quality'), db.get('SELECT * FROM lots WHERE id = ?', lot_id), 0, 'Scrapped after failed test');
      }
      backdate(since, day, day);
    }

    // Earlier breakdowns are already repaired and closed on the days they happened.
    for (const [ago, actor, site_id, asset, issue] of [[9, 'plant', kinshasa, 'A-203', 'Seamer chuck worn, cans leaking'], [5, 'lubumbashi', lubumbashi, 'N-102', 'Capper torque drifting'], [2, 'plant', kinshasa, 'A-101', 'Conveyor drive belt slipping']]) {
      const { id } = crud.create(ctx(actor), 'tickets', { asset_id: assets[asset], site_id, type: 'breakdown', issue });
      act(actor, 'tickets', id, 'start');
      act(actor, 'tickets', id, 'close', { resolution: 'Part replaced, tested and returned to service' });
      db.run('UPDATE tickets SET opened_at = ?, closed_at = ? WHERE id = ?', addDays(today(), -ago) + 'T07:30:00.000Z', addDays(today(), -ago) + 'T10:15:00.000Z', id);
    }

    for (const [actor, site_id, code, budget, sugar, caps] of [
      ['plant', kinshasa, 'KIN', 22000000, 750, 50000], ['lubumbashi', lubumbashi, 'LUB', 50000000, 1300, 120000]
    ]) {
      db.insert('settings', { key: 'purchasing_budget:' + code, value: String(minor(budget)) });
      for (const [item_id, qty, description] of [[items.SUG, sugar, 'Sucrose for the next blending shift'], [items.CAP, caps, 'Closures for the bottling schedule']]) {
        const material = db.get('SELECT std_cost, supplier_id FROM items WHERE id=?', item_id);
        const { id } = crud.create(ctx(actor), 'requests', { type: 'material', site_id, item_id, qty, description, needed_by: addDays(today(), 5) });
        act(actor, 'requests', id, 'quote', { supplier_id: material.supplier_id, unit_price: material.std_cost / 100, lead_days: 5 });
        act(actor, 'requests', id, 'submit');
      }
    }
    openRequests({ ctx, items, supplier, kinshasa, lubumbashi });
    workflowHistory({ ctx, items, supplier, kinshasa, lubumbashi });
    financeHistory({ ctx, act, items, supplier, kinshasa, lubumbashi });
    finishTouches(act);
    db.run('INSERT INTO audit_log(at, action, entity) VALUES(?, ?, ?)', nowIso(), 'seed', 'database');
  });
  return pass;
}

module.exports = { seed };

if (require.main === module) {
  const pass = seed();
  console.log('Company records created. Sign in with any of these accounts:');
  console.log(db.all('SELECT u.email, r.name role FROM users u JOIN user_roles x ON x.user_id = u.id JOIN roles r ON r.id = x.role_id ORDER BY r.level').map(u => `  ${u.email.padEnd(24)} ${u.role}`).join('\n'));
  console.log(process.env.ERP_SEED_PASSWORD ? 'Password: the value of ERP_SEED_PASSWORD' : `Password for all of them (shown once): ${pass}`);
}
