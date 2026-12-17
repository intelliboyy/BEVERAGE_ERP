'use strict';
// Sample data for evaluation. Master data comes from the original plant demo's catalog, and
// transactions are produced by the real workflows so that stock and books reconcile.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const db = require('./db');
const rbac = require('./rbac');
const domain = require('./domain');
const auth = require('./auth');
const crud = require('./crud');
const { today, addDays, nowIso } = require('./core');

function demoCatalog() {
  const BW = { clock: { ymd: () => '000000', ws: new Date(0) } };
  const code = fs.readFileSync(path.join(db.ROOT, 'data', 'master-catalog.js'), 'utf8');
  vm.runInNewContext(code, { window: { BW } });
  return BW.data;
}

/** Extra invented activity, including the second plant, so every screen has something to show. */
function moreSamples({ ctx, act, items, lines, assets, customers, supplier, users, dept, pune, nashik, paise }) {
  lines.N1 = db.val("SELECT id FROM production_lines WHERE code = 'N1'");
  lines.N2 = db.insert('production_lines', { code: 'N2', name: 'Nashik Line 2 · Can', site_id: nashik, rated_per_hour: 1100, conversion_cost: paise(30) });
  [['N-101', 'N1', 'Blow moulder', 93], ['N-102', 'N1', 'Filler and capper', 86], ['N-201', 'N2', 'Can filler', 95], ['N-202', 'N2', 'Seamer', 79], ['N-901', null, 'Water treatment', 91]]
    .forEach(([code, line, name, health], i) => { assets[code] = db.insert('assets', { code, name, site_id: nashik, line_id: lines[line] ?? null, health, next_pm_date: addDays(today(), 2 + i * 4) }); });

  /* second plant: two finished runs, one running, one waiting */
  for (const [sku, line, qty, stage] of [['CL300P', 'N1', 800, 'complete'], ['LM330C', 'N2', 600, 'complete'], ['CL300P', 'N1', 900, 'start'], ['LM330C', 'N2', 700, 'release'], ['SW500P', 'N1', 500, 'plan']]) {
    const { id } = crud.create(ctx('nashik'), 'work_orders', { product_id: items[sku], line_id: lines[line], qty_planned: qty });
    if (stage === 'plan') continue;
    act('nashik', 'work_orders', id, 'release');
    if (stage === 'release') continue;
    act('nashik', 'work_orders', id, 'start');
    if (stage === 'complete') act('nashik', 'work_orders', id, 'complete', { qty_good: Math.round(qty * 0.975) });
  }

  /* purchase orders for both plants, at every stage */
  for (const [vendor, site, code, qty, days, stage] of [
    ['Printline Labels', pune, 'LBC', 200000, 5, 'submit'], ['Polypack Preforms', pune, 'PF3', 150000, 2, 'submit'], ['Sweetland Sugars', nashik, 'SUG', 6000, 4, 'submit'],
    ['Crownseal', nashik, 'CAP', 250000, 6, 'draft'], ['Boxcraft', pune, 'SHP', 5000, 7, 'draft'], ['Chemline', nashik, 'CO2', 2000, 1, 'submit']]) {
    const { id } = crud.create(ctx('md'), 'purchase_orders', { supplier_id: supplier(vendor), site_id: site, expected_date: addDays(today(), days), lines: [{ item_id: items[code], qty }] });
    if (stage === 'submit') act('md', 'purchase_orders', id, 'submit');
    // Head office has asked each plant about one of these.
    if (code === 'PF3' || code === 'SUG') act('md', 'purchase_orders', id, 'allocate', { site_id: site });
  }

  /* quotations and more orders */
  [[1, 'CL300P', 900, []], [2, 'LM330C', 500, ['send']], [3, 'SW500P', 300, ['send', 'accept']], [4, 'JJ250G', 250, ['send', 'decline']], [5, 'MG200T', 400, ['send']]].forEach(([c, sku, qty, steps]) => {
    const { id } = crud.create(ctx('md'), 'quotations', { customer_id: customers[c % customers.length], site_id: pune, valid_until: addDays(today(), 15), lines: [{ item_id: items[sku], qty }] });
    for (const step of steps) act('md', 'quotations', id, step);
  });

  /* maintenance, deviations, tasks, expenses, leave */
  const ticket = (actor, asset, site, type, issue, stage) => {
    const { id } = crud.create(ctx(actor), 'tickets', { asset_id: assets[asset], site_id: site, type, issue });
    if (stage) act(actor, 'tickets', id, 'start');
    if (stage === 'close') act(actor, 'tickets', id, 'close', { resolution: 'Adjusted, tested and returned to service' });
  };
  ticket('plant', 'A-101', pune, 'preventive', 'Monthly lubrication and mould check', 'start');
  ticket('plant', 'A-203', pune, 'inspection', 'Seam thickness check', 'close');
  ticket('nashik', 'N-202', nashik, 'preventive', 'Seaming roll replacement due', '');
  ticket('nashik', 'N-102', nashik, 'inspection', 'Capper torque verification', 'close');
  for (const [title, site, due] of [['Label skew on Line 1 outfeed', pune, 3], ['Low torque on sampled closures', nashik, 5]]) {
    crud.create(ctx('quality'), 'deviations', { title, site_id: site, owner_id: users.quality, due_date: addDays(today(), due) });
  }
  for (const [title, instructions] of [['Count closures at goods inward', 'Verify pallet labels against the delivery note.'], ['Calibrate the Brix meter', 'Use the 10 and 12 °Bx standards and record both.']]) {
    crud.create(ctx('nashik'), 'tasks', { title, instructions, assignee_id: users.nashik, site_id: nashik, department_id: dept.PRD, due_date: addDays(today(), 1) });
  }
  for (const [actor, site, amount, description] of [['plant', pune, 18500, 'Boiler water treatment chemicals'], ['nashik', nashik, 72000, 'Forklift repair'], ['nashik', nashik, 9400, 'Safety shoes and hairnets']]) {
    const { id } = crud.create(ctx(actor), 'expenses', { account_id: db.val("SELECT id FROM accounts WHERE code = '5200'"), amount, description, site_id: site });
    act(actor, 'expenses', id, 'submit');
    // One is already through the Managing Director and waiting for Finance.
    if (amount === 72000) domain.decide(ctx('md'), db.val("SELECT id FROM approvals WHERE entity = 'expenses' AND entity_id = ?", id), 'approved');
  }
}

/** One request at each kind of step, so every approver has something to look at. */
function sampleRequests({ ctx, items, supplier, pune, nashik }) {
  const raise = (actor, body) => {
    const { id } = crud.create(ctx(actor), 'requests', body);
    crud.act(ctx(actor), 'requests', id, 'submit', { version: 1 });
    return id;
  };
  raise('supervisor', { type: 'material', site_id: pune, item_id: items.SUG, qty: 4000, description: 'Sugar for the next cola run', needed_by: addDays(today(), 4), amount: 172000 });
  const stock = raise('plant', { type: 'material', site_id: pune, item_id: items.CAP, qty: 300000, description: 'Closures running low', needed_by: addDays(today(), 6), amount: 240000 });
  crud.act(ctx('buyer'), 'requests', stock, 'quote', { version: 2, input: { supplier_id: supplier('Crownseal'), unit_price: 0.55, lead_days: 6 } });
  raise('technician2', { type: 'spare', site_id: nashik, description: 'Seaming roll set for the can seamer', needed_by: addDays(today(), 3) });
  raise('quality', { type: 'lab', site_id: pune, description: 'Brix standards and pH buffer kits', amount: 14500, needed_by: addDays(today(), 7) });
}

/** Work that has already moved through its steps, so a demo shows every stage and no screen is empty. */
function sampleHistory({ ctx, items, supplier, pune, nashik }) {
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
  material('supervisor2', 'nashik', nashik, 'CO2', 1500, 27000, 'CO₂ refill before the weekend run');
  const ordered = material('supervisor', 'plant', pune, 'LBC', 120000, 48000, 'Cola labels for next week');
  act('md', 'requests', ordered, 'order', { supplier_id: supplier('Printline Labels') });

  const spare = raise('technician', { type: 'spare', site_id: pune, description: 'Gripper pads for the capper', needed_by: addDays(today(), 2) });
  decide('plant', 'requests', spare);
  act('plant', 'requests', spare, 'fulfil');
  const refused = raise('technician2', { type: 'spare', site_id: nashik, description: 'Spare gearbox, to keep on the shelf' });
  decide('nashik', 'requests', refused, 'rejected', 'Raise again with a quote after the service visit');

  const lab = raise('quality', { type: 'lab', site_id: nashik, description: 'Micro test media, one month', amount: 22800 });
  decide('nashik', 'requests', lab);
  decide('md', 'expenses', db.val('SELECT expense_id FROM requests WHERE id = ?', lab));

  /* last month's payroll: Pune paid, Nashik waiting for the Managing Director */
  const last = new Date(Date.parse(today().slice(0, 7) + '-01T00:00:00Z') - 864e5).toISOString().slice(0, 7);
  for (const [site, finish] of [[pune, true], [nashik, false]]) {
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
    const employee = db.val('SELECT e.id FROM employees e JOIN users u ON u.id = e.user_id WHERE u.email = ?', `${actor}@example.com`);
    const { id } = crud.create(ctx(actor), 'leave', { employee_id: employee, from_date: addDays(today(), from), to_date: addDays(today(), from + days), type, reason });
    act(actor, 'leave', id, 'submit');
    if (approver) decide(approver, 'leave_requests', id);
  }

  /* one deviation already investigated and closed */
  const { id: closed } = crud.create(ctx('quality'), 'deviations', {
    title: 'Fill volume drift on the can filler', site_id: pune, due_date: addDays(today(), -2),
    root_cause: 'Worn valve seal on head 6', capa: 'Seal replaced and the head added to weekly checks'
  });
  act('quality', 'deviations', closed, 'close');

  /* only what still needs someone stays unread */
  db.run("UPDATE notifications SET read_at = ? WHERE title NOT LIKE 'Approval needed%' AND title NOT LIKE '%create the purchase order' AND title NOT LIKE '%accept or reject'", nowIso());
}

function seed({ password } = {}) {
  db.open();
  rbac.syncRoles();
  domain.ensureChart();
  if (db.val('SELECT COUNT(*) FROM users')) throw new Error('The database already has users. Delete the data folder to seed again.');

  const D = demoCatalog();
  const pass = password || process.env.ERP_SEED_PASSWORD || crypto.randomBytes(9).toString('base64url') + '7a';
  auth.checkStrength(pass);
  const hash = auth.hashPassword(pass);
  const paise = rupees => Math.round(rupees * 100);

  db.tx(() => {
    const pune = db.insert('sites', { code: 'PUN', name: 'Plant 1 Pune', city: 'Pune', state: 'Maharashtra' });
    const nashik = db.insert('sites', { code: 'NSK', name: 'Plant 2 Nashik', city: 'Nashik', state: 'Maharashtra' });
    const dept = Object.fromEntries([['PRD', 'Production'], ['QA', 'Quality'], ['MNT', 'Maintenance'], ['SAL', 'Sales'], ['FIN', 'Finance'], ['HR', 'People'], ['SCM', 'Supply chain'], ['IT', 'IT']]
      .map(([code, name]) => [code, db.insert('departments', { code, name })]));

    /* people */
    const users = {};
    let n = 0;
    const person = (key, name, role, site, department, manager, designation, salary) => {
      const id = db.insert('users', { email: `${key}@example.com`, name, password_hash: hash, site_id: site, department_id: dept[department], manager_id: manager ? users[manager] : null });
      db.run('INSERT INTO user_roles SELECT ?, id FROM roles WHERE key = ?', id, role);
      db.insert('employees', { code: `E${String(++n).padStart(3, '0')}`, name, user_id: id, site_id: site, department_id: dept[department], designation, join_date: '2025-04-01', monthly_salary: paise(salary) });
      users[key] = id;
    };
    person('md', 'Anita Deshmukh', 'managing_director', pune, 'FIN', null, 'Managing Director', 450000);
    person('finance', 'Rahul Mehta', 'finance_head', pune, 'FIN', 'md', 'Finance Head', 220000);
    person('buyer', 'Imran Shaikh', 'procurement_manager', pune, 'SCM', 'md', 'Procurement Manager', 120000);
    person('quality', 'Priya Nair', 'quality_manager', pune, 'QA', 'md', 'Quality Manager', 125000);
    person('hr', 'Neha Kulkarni', 'hr_manager', pune, 'HR', 'md', 'HR Manager', 115000);
    person('sales', 'Vikram Rao', 'sales_manager', pune, 'SAL', 'md', 'Sales Manager', 130000);
    person('plant', 'Suresh Jadhav', 'site_manager', pune, 'PRD', 'md', 'Plant Manager, Pune', 140000);
    person('nashik', 'Meera Joshi', 'site_manager', nashik, 'PRD', 'md', 'Plant Manager, Nashik', 135000);
    person('supervisor', 'Ganesh Pawar', 'supervisor', pune, 'PRD', 'plant', 'Shift Supervisor', 55000);
    person('supervisor2', 'Kavita Shinde', 'supervisor', nashik, 'PRD', 'nashik', 'Shift Supervisor', 53000);
    person('technician', 'Ravi Patil', 'maintenance_technician', pune, 'MNT', 'plant', 'Technician', 32000);
    person('technician2', 'Sameer Khan', 'maintenance_technician', nashik, 'MNT', 'nashik', 'Technician', 31000);
    person('worker', 'Asha More', 'worker', pune, 'PRD', 'supervisor', 'Line Operator', 24000);
    person('worker2', 'Dinesh Kale', 'worker', nashik, 'PRD', 'supervisor2', 'Line Operator', 23000);

    const ctx = key => ({ user: rbac.load(db.get('SELECT * FROM users WHERE id = ?', users[key])), ip: 'seed' });
    const md = ctx('md');

    /* master data from the demo catalog */
    const suppliers = {};
    const supplier = name => (suppliers[name] ??= db.insert('suppliers', { name, state: 'Maharashtra' }));
    const items = {};
    const costs = {};
    for (const [code, v] of Object.entries(D.INV)) {
      const [name, cls, , uom, reorder, , , , sup, cost, lead, moq] = v;
      costs[code] = paise(cost);
      items[code] = db.insert('items', {
        code, name, kind: cls.toLowerCase(), uom, reorder_point: cls === 'Utility' ? 0 : reorder, moq, lead_days: lead,
        std_cost: paise(cost), gst_rate: 18, supplier_id: cls === 'Utility' ? null : supplier(sup)
      });
    }
    for (const [code, s] of Object.entries(D.SKUS)) {
      items[code] = db.insert('items', { code, name: s.n, kind: 'finished', uom: 'case', price: paise(s.price), gst_rate: s.gst, hsn: s.hsn, shelf_life_days: s.life });
      const r = D.RECIPES[s.rec];
      const litres = (s.pack * s.ml) / 1000;
      const bom = [...r.items.map(([c, q]) => [c, (q * litres) / 1000]), ...D.PACKS[s.pk]];
      let material = 0;
      for (const [c, q] of bom) {
        const qty = Math.round(q * 1e6) / 1e6;
        db.insert('bom_lines', { product_id: items[code], component_id: items[c], qty_per_unit: qty });
        material += qty * costs[c];
      }
      const line = D.LN(s.line);
      costs[code] = Math.round(material) + paise(line.conv);
      db.update('items', items[code], { std_cost: costs[code] });
      db.insert('specs', {
        product_id: items[code],
        brix_min: r.brix ? r.brix - 0.2 : 0, brix_max: r.brix ? r.brix + 0.2 : 0.1,
        co2_min: r.co2 ? r.co2 - 0.2 : null, co2_max: r.co2 ? r.co2 + 0.2 : null,
        ph_min: r.ph - 0.1, ph_max: r.ph + 0.1, fill_min: s.ml, fill_max: s.ml * 1.02
      });
    }
    const lines = {};
    for (const l of D.LINES) {
      lines[l.id] = db.insert('production_lines', { code: l.id, name: l.name, site_id: pune, rated_per_hour: Math.round(l.rated / 24), conversion_cost: paise(l.conv) });
    }
    db.insert('production_lines', { code: 'N1', name: 'Nashik Line 1 · PET', site_id: nashik, rated_per_hour: 700, conversion_cost: paise(28) });
    const assets = {};
    D.ASSETS.forEach(([code, line, name, health], i) => {
      assets[code] = db.insert('assets', { code, name, site_id: pune, line_id: lines[line] ?? null, health, next_pm_date: addDays(today(), 1 + i * 2) });
    });
    const customers = D.DIST.map(([name, city]) => db.insert('customers', { name, city, state: 'Maharashtra', credit_limit: paise(20000000) }));

    /* opening stock, funded by owner equity */
    let opening = 0;
    for (const [code, v] of Object.entries(D.INV)) {
      const [, cls, stock, , , , lot] = v;
      for (const [site, share] of [[pune, 1], [nashik, 0.9]]) {
        const qty = Math.round(stock * share);
        if (cls !== 'Utility') opening += qty * costs[code];
        domain.createLot(md, { code: lot, itemId: items[code], siteId: site, qty, status: 'available', unitCost: cls === 'Utility' ? 0 : costs[code], reason: 'opening', madeOn: today() });
      }
    }
    domain.post(md, { memo: 'Opening balances', lines: [['1000', paise(25000000), 0], ['1200', Math.round(opening), 0], ['3000', 0, paise(25000000) + Math.round(opening)]] });

    /* two weeks of history, produced by the same workflows and then dated back */
    const HISTORY = ['work_orders', 'lots', 'inspections', 'sales_orders', 'invoices', 'journals', 'stock_moves', 'payments'];
    const marks = () => Object.fromEntries(HISTORY.map(t => [t, db.val(`SELECT COALESCE(MAX(id), 0) FROM ${t}`)]));
    const backdate = (since, day, due) => {
      const set = (table, sql, ...p) => db.run(`UPDATE ${table} SET ${sql} WHERE id > ?`, ...p, since[table]);
      set('work_orders', 'planned_date = ?, completed_on = ?', day, day);
      set('lots', 'made_on = ?', day);
      set('inspections', 'date = ?', day);
      set('sales_orders', 'date = ?, due_date = ?', day, day);
      set('invoices', 'date = ?, due_date = ?', day, due);
      set('journals', 'date = ?', day);
      set('payments', 'date = ?', day);
      set('stock_moves', 'at = ? || substr(at, 11)', day);
    };
    const act = (actor, key, id, name, input) => crud.act(ctx(actor), key, id, name, { version: db.val(`SELECT version FROM ${key} WHERE id = ?`, id), input });
    const plan = [['CL300P', 'L1', 1900], ['LM330C', 'L2', 1600], ['JJ250G', 'L4', 1300], ['SW500P', 'L1', 1500], ['MG200T', 'L3', 650]];
    for (let ago = 13; ago >= 1; ago--) {
      const since = marks();
      const i = 13 - ago;
      const [sku, line, base] = plan[i % plan.length];
      const qty = base + ((i * 7) % 5) * 90;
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
        const ins = crud.create(ctx('quality'), 'inspections', { lot_id: lot, site_id: pune, micro: 'pass', brix: read(spec.brix_min, spec.brix_max), co2: read(spec.co2_min, spec.co2_max), ph: read(spec.ph_min, spec.ph_max), fill_ml: read(spec.fill_min, spec.fill_max) });
        if (sample === 2) act('quality', 'inspections', ins.id, 'release');
      }
      const so = crud.create(ctx('md'), 'sales_orders', { customer_id: customers[(i * 5) % customers.length], site_id: pune, lines: [{ item_id: items[sku], qty: Math.round(qty * 0.06) * 10 }] });
      for (const step of ['confirm', 'allocate', 'dispatch']) act('md', 'sales_orders', so.id, step);
      const invoice = db.get('SELECT * FROM invoices WHERE sales_order_id = ?', so.id);
      if (i % 3 !== 2) domain.pay(ctx('finance'), { direction: 'in', doc: invoice, amount: invoice.total / 100, method: 'bank' });
      backdate(since, addDays(today(), -ago), addDays(today(), 30 - ago));
      for (const e of db.all('SELECT * FROM employees')) {
        const absent = (e.id * 7 + i * 3) % 17 === 0;
        db.insert('attendance', { employee_id: e.id, site_id: e.site_id, department_id: e.department_id, date: addDays(today(), -ago), check_in: absent ? null : '06:02', check_out: absent ? null : '14:05', status: absent ? 'absent' : 'present' });
      }
    }

    /* production today: completed, running, ready and planned */
    const make = (sku, line, qty, { complete = true, release = true } = {}) => {
      const { id } = crud.create(ctx('plant'), 'work_orders', { product_id: items[sku], line_id: lines[line], qty_planned: qty, assignee_id: users.worker });
      const step = (actor, name, input) => act(actor, 'work_orders', id, name, input);
      if (!release) return;
      step('plant', 'release');
      if (!complete) return;
      step('plant', 'start');
      step('plant', 'complete', { qty_good: Math.round(qty * 0.985) });
      const lot = db.val('SELECT lot_id FROM work_orders WHERE id = ?', id);
      const spec = db.get('SELECT s.* FROM specs s JOIN lots l ON l.item_id = s.product_id WHERE l.id = ?', lot);
      const mid = (a, b) => (a == null ? undefined : Math.round(((a + b) / 2) * 100) / 100);
      const ins = crud.create(ctx('quality'), 'inspections', {
        lot_id: lot, site_id: pune, micro: 'pass', brix: mid(spec.brix_min, spec.brix_max), co2: mid(spec.co2_min, spec.co2_max), ph: mid(spec.ph_min, spec.ph_max), fill_ml: mid(spec.fill_min, spec.fill_max)
      });
      crud.act(ctx('quality'), 'inspections', ins.id, 'release', { version: 1 });
    };
    make('CL300P', 'L1', 1400);
    make('LM330C', 'L2', 900);
    make('MG200T', 'L3', 500);
    make('JJ250G', 'L4', 600);
    make('SW500P', 'L1', 3000, { complete: false });
    make('LM330C', 'L2', 2200, { complete: false });
    make('MG200T', 'L3', 900, { complete: false });
    // Two lines are running; the others are ready or stopped.
    for (const code of ['L1', 'L2']) {
      act('plant', 'work_orders', db.val("SELECT id FROM work_orders WHERE status = 'released' AND line_id = ?", lines[code]), 'start');
    }
    make('OR330C', 'L2', 1500, { release: false });

    /* sales through the whole cycle */
    const order = (customer, lineItems, steps) => {
      const { id } = crud.create(ctx('md'), 'sales_orders', { customer_id: customers[customer], site_id: pune, due_date: addDays(today(), 2), lines: lineItems.map(([sku, qty]) => ({ item_id: items[sku], qty })) });
      for (const step of steps) {
        const row = db.get('SELECT version FROM sales_orders WHERE id = ?', id);
        crud.act(ctx('md'), 'sales_orders', id, step, { version: row.version });
      }
    };
    order(0, [['CL300P', 420]], ['confirm', 'allocate', 'dispatch']);
    order(1, [['LM330C', 300], ['CL300P', 180]], ['confirm', 'allocate', 'dispatch']);
    order(2, [['JJ250G', 800]], ['confirm', 'allocate']);
    order(3, [['MG200T', 900]], ['confirm']);
    order(4, [['CL300P', 500]], []);
    const inv = db.get('SELECT * FROM invoices WHERE paid = 0 ORDER BY id DESC LIMIT 1');
    domain.pay(ctx('finance'), { direction: 'in', doc: inv, amount: inv.total / 100, method: 'bank', reference: 'NEFT sample' });

    /* purchasing, maintenance, people */
    const po = crud.create(ctx('md'), 'purchase_orders', { supplier_id: supplier('Citrus Pure'), site_id: pune, expected_date: addDays(today(), 3), lines: [{ item_id: items.ORC, qty: 400 }] });
    crud.act(ctx('md'), 'purchase_orders', po.id, 'submit', { version: 1 });
    const { id: claim } = crud.create(ctx('plant'), 'expenses', { account_id: db.val("SELECT id FROM accounts WHERE code = '5200'"), amount: 68000, description: 'Compressor overhaul parts', site_id: pune });
    crud.act(ctx('plant'), 'expenses', claim, 'submit', { version: 1 });
    crud.create(ctx('plant'), 'tickets', { asset_id: assets['A-402'], site_id: pune, type: 'breakdown', issue: 'Crowner jam at filler outfeed', assignee_id: users.technician });
    for (const [title, who, instructions] of [
      ['Changeover to Sparkling 500 on Line 1', 'worker', 'Stage labels and closures, set the date coder, get first-off sample approved.'],
      ['Record CO₂ readings every hour', 'worker', 'Use the line gauge and enter readings in the quality log.'],
      ['Verify CIP records for Line 2', 'supervisor', 'Check caustic concentration and temperature were signed.']
    ]) crud.create(ctx('plant'), 'tasks', { title, instructions, assignee_id: users[who], site_id: pune, department_id: dept.PRD, due_date: today() });
    const employees = db.all('SELECT * FROM employees');
    for (const e of employees) {
      if (e.user_id === users.worker) continue;
      db.insert('attendance', { employee_id: e.id, site_id: e.site_id, department_id: e.department_id, date: today(), check_in: '06:05' });
    }
    const leave = crud.create(ctx('worker'), 'leave', { employee_id: db.val('SELECT id FROM employees WHERE user_id = ?', users.worker), from_date: addDays(today(), 10), to_date: addDays(today(), 11), type: 'casual', reason: 'Family function' });
    crud.act(ctx('worker'), 'leave', leave.id, 'submit', { version: 1 });
    moreSamples({ ctx, act: (actor, key, id, name, input) => crud.act(ctx(actor), key, id, name, { version: db.val(`SELECT version FROM ${key} WHERE id = ?`, id), input }), items, lines, assets, customers, supplier, users, dept, pune, nashik, paise });
    sampleRequests({ ctx, items, supplier, pune, nashik, paise });
    sampleHistory({ ctx, items, supplier, pune, nashik });
    db.run('INSERT INTO audit_log(at, action, entity) VALUES(?, ?, ?)', nowIso(), 'seed', 'database');
  });
  return pass;
}

module.exports = { seed, moreSamples };

if (require.main === module) {
  const pass = seed();
  console.log('Sample data created. Sign in with any of these accounts:');
  console.log(db.all('SELECT u.email, r.name role FROM users u JOIN user_roles x ON x.user_id = u.id JOIN roles r ON r.id = x.role_id ORDER BY r.level').map(u => `  ${u.email.padEnd(24)} ${u.role}`).join('\n'));
  console.log(process.env.ERP_SEED_PASSWORD ? 'Password: the value of ERP_SEED_PASSWORD' : `Password for all of them (shown once): ${pass}`);
}
