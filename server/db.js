'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.resolve(process.env.ERP_DATA_DIR || path.join(ROOT, 'var'));

// Money is stored as integer paise. Quantities are REAL rounded to 3 decimals.
const FREIGHT_TABLE = `CREATE TABLE IF NOT EXISTS freight_estimates(id INTEGER PRIMARY KEY,number TEXT NOT NULL UNIQUE,sales_order_id INTEGER NOT NULL REFERENCES sales_orders(id),site_id INTEGER NOT NULL REFERENCES sites(id),location_id INTEGER REFERENCES locations(id),vehicle_id INTEGER REFERENCES vehicles(id),qty REAL NOT NULL,distance_km REAL NOT NULL,amount INTEGER NOT NULL,breakdown TEXT NOT NULL,route TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN('draft','pending_approval','approved','rejected','used','superseded')),dispatch_id INTEGER UNIQUE REFERENCES dispatches(id),created_by INTEGER REFERENCES users(id),forwarded_by INTEGER REFERENCES users(id),decided_by INTEGER REFERENCES users(id),note TEXT,version INTEGER NOT NULL DEFAULT 1);`;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS sites(id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, city TEXT, state TEXT NOT NULL DEFAULT 'Maharashtra', version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS departments(id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1);

CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, password_hash TEXT NOT NULL,
  site_id INTEGER REFERENCES sites(id), department_id INTEGER REFERENCES departments(id), manager_id INTEGER REFERENCES users(id),
  active INTEGER NOT NULL DEFAULT 1, must_change_password INTEGER NOT NULL DEFAULT 0, failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS roles(id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, name TEXT NOT NULL, level INTEGER NOT NULL, description TEXT, inherits TEXT, approval_limit INTEGER NOT NULL DEFAULT 0, is_system INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS role_permissions(role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE, permission TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY(role_id, permission, scope));
CREATE TABLE IF NOT EXISTS user_roles(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, role_id INTEGER NOT NULL REFERENCES roles(id), PRIMARY KEY(user_id, role_id));
CREATE TABLE IF NOT EXISTS user_overrides(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, permission TEXT NOT NULL, effect TEXT NOT NULL CHECK(effect IN('allow','deny')), scope TEXT NOT NULL DEFAULT 'org', PRIMARY KEY(user_id, permission));
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, csrf TEXT NOT NULL, expires_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY, at TEXT NOT NULL, user_id INTEGER, action TEXT NOT NULL, entity TEXT, entity_id INTEGER, detail TEXT, ip TEXT);
CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, link TEXT, at TEXT NOT NULL, read_at TEXT);
CREATE TABLE IF NOT EXISTS approvals(id INTEGER PRIMARY KEY, entity TEXT NOT NULL, entity_id INTEGER NOT NULL, title TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0, permission TEXT NOT NULL,
  requested_by INTEGER NOT NULL REFERENCES users(id), status TEXT NOT NULL DEFAULT 'pending', decided_by INTEGER REFERENCES users(id), decided_at TEXT, note TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approval_rules(key TEXT PRIMARY KEY, first_role TEXT NOT NULL, second_role TEXT, skip_below INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS requests(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, type TEXT NOT NULL, site_id INTEGER NOT NULL, item_id INTEGER, qty REAL, description TEXT NOT NULL, needed_by TEXT, amount INTEGER NOT NULL DEFAULT 0,
  ticket_id INTEGER, po_id INTEGER, expense_id INTEGER, status TEXT NOT NULL DEFAULT 'draft', created_by INTEGER, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS request_quotes(id INTEGER PRIMARY KEY, request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE, supplier_id INTEGER NOT NULL REFERENCES suppliers(id), unit_price INTEGER NOT NULL, lead_days INTEGER, note TEXT, created_by INTEGER, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sequences(key TEXT PRIMARY KEY, value INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS suppliers(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, email TEXT, phone TEXT, gstin TEXT, city TEXT, state TEXT DEFAULT 'Maharashtra', external_ref TEXT, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT, phone TEXT, gstin TEXT, city TEXT, state TEXT NOT NULL DEFAULT 'Maharashtra', credit_limit INTEGER NOT NULL DEFAULT 0, external_ref TEXT UNIQUE, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN('raw','pack','utility','finished','spare')), uom TEXT NOT NULL,
  reorder_point REAL NOT NULL DEFAULT 0, moq REAL NOT NULL DEFAULT 1, lead_days INTEGER NOT NULL DEFAULT 0, std_cost INTEGER NOT NULL DEFAULT 0, price INTEGER NOT NULL DEFAULT 0,
  hsn TEXT, gst_rate REAL NOT NULL DEFAULT 18, shelf_life_days INTEGER, supplier_id INTEGER REFERENCES suppliers(id), version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS bom_lines(id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, component_id INTEGER NOT NULL REFERENCES items(id), qty_per_unit REAL NOT NULL CHECK(qty_per_unit > 0), version INTEGER NOT NULL DEFAULT 1, UNIQUE(product_id, component_id));
CREATE TABLE IF NOT EXISTS lots(id INTEGER PRIMARY KEY, code TEXT NOT NULL, item_id INTEGER NOT NULL REFERENCES items(id), site_id INTEGER NOT NULL REFERENCES sites(id), qty REAL NOT NULL CHECK(qty >= 0),
  status TEXT NOT NULL DEFAULT 'available' CHECK(status IN('available','quarantine','blocked')), made_on TEXT NOT NULL, expires_on TEXT, unit_cost INTEGER NOT NULL DEFAULT 0, UNIQUE(code, item_id, site_id));
CREATE TABLE IF NOT EXISTS stock_moves(id INTEGER PRIMARY KEY, at TEXT NOT NULL, lot_id INTEGER NOT NULL REFERENCES lots(id), item_id INTEGER NOT NULL REFERENCES items(id), site_id INTEGER NOT NULL REFERENCES sites(id), qty REAL NOT NULL, reason TEXT NOT NULL, ref_type TEXT, ref_id INTEGER, user_id INTEGER);

CREATE TABLE IF NOT EXISTS purchase_orders(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, supplier_id INTEGER NOT NULL REFERENCES suppliers(id), site_id INTEGER NOT NULL REFERENCES sites(id), date TEXT NOT NULL, expected_date TEXT,
  status TEXT NOT NULL DEFAULT 'draft', subtotal INTEGER NOT NULL DEFAULT 0, tax INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, received_value INTEGER NOT NULL DEFAULT 0, notes TEXT, created_by INTEGER, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS po_lines(id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE, item_id INTEGER NOT NULL REFERENCES items(id), qty REAL NOT NULL CHECK(qty > 0), unit_price INTEGER NOT NULL, gst_rate REAL NOT NULL DEFAULT 18, amount INTEGER NOT NULL, tax INTEGER NOT NULL, received_qty REAL NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS quotations(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, customer_id INTEGER NOT NULL REFERENCES customers(id), site_id INTEGER NOT NULL REFERENCES sites(id), date TEXT NOT NULL, valid_until TEXT,
  status TEXT NOT NULL DEFAULT 'draft', subtotal INTEGER NOT NULL DEFAULT 0, tax INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, notes TEXT, created_by INTEGER, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS quotation_lines(id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE, item_id INTEGER NOT NULL REFERENCES items(id), qty REAL NOT NULL CHECK(qty > 0), unit_price INTEGER NOT NULL, gst_rate REAL NOT NULL, amount INTEGER NOT NULL, tax INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sales_orders(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, customer_id INTEGER NOT NULL REFERENCES customers(id), site_id INTEGER NOT NULL REFERENCES sites(id), date TEXT NOT NULL, due_date TEXT,
  status TEXT NOT NULL DEFAULT 'draft', subtotal INTEGER NOT NULL DEFAULT 0, tax INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'manual', external_ref TEXT, quotation_id INTEGER UNIQUE REFERENCES quotations(id), notes TEXT, created_by INTEGER, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS so_lines(id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE, item_id INTEGER NOT NULL REFERENCES items(id), qty REAL NOT NULL CHECK(qty > 0), unit_price INTEGER NOT NULL, gst_rate REAL NOT NULL, amount INTEGER NOT NULL, tax INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS allocations(id INTEGER PRIMARY KEY, sales_order_id INTEGER NOT NULL REFERENCES sales_orders(id), lot_id INTEGER NOT NULL REFERENCES lots(id), qty REAL NOT NULL CHECK(qty > 0));
CREATE TABLE IF NOT EXISTS invoices(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, sales_order_id INTEGER NOT NULL UNIQUE REFERENCES sales_orders(id), customer_id INTEGER NOT NULL REFERENCES customers(id), site_id INTEGER NOT NULL REFERENCES sites(id), date TEXT NOT NULL, due_date TEXT NOT NULL,
  subtotal INTEGER NOT NULL, cgst INTEGER NOT NULL, sgst INTEGER NOT NULL, igst INTEGER NOT NULL, total INTEGER NOT NULL, paid INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open', version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS line_stops(id INTEGER PRIMARY KEY, line_id INTEGER NOT NULL REFERENCES production_lines(id) ON DELETE CASCADE, reason TEXT NOT NULL, stopped_by INTEGER, stopped_at TEXT NOT NULL, resumed_by INTEGER, resumed_at TEXT);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, direction TEXT NOT NULL CHECK(direction IN('in','out')), invoice_id INTEGER REFERENCES invoices(id), purchase_order_id INTEGER REFERENCES purchase_orders(id), site_id INTEGER NOT NULL REFERENCES sites(id), date TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount > 0), method TEXT, reference TEXT, created_by INTEGER);

CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN('asset','liability','equity','income','expense')), version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS journals(id INTEGER PRIMARY KEY, date TEXT NOT NULL, memo TEXT NOT NULL, ref_type TEXT, ref_id INTEGER, site_id INTEGER REFERENCES sites(id), created_by INTEGER);
CREATE TABLE IF NOT EXISTS journal_lines(id INTEGER PRIMARY KEY, journal_id INTEGER NOT NULL REFERENCES journals(id), account_id INTEGER NOT NULL REFERENCES accounts(id), debit INTEGER NOT NULL DEFAULT 0, credit INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS expenses(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, date TEXT NOT NULL, account_id INTEGER NOT NULL REFERENCES accounts(id), amount INTEGER NOT NULL CHECK(amount > 0), description TEXT NOT NULL,
  site_id INTEGER NOT NULL REFERENCES sites(id), department_id INTEGER REFERENCES departments(id), status TEXT NOT NULL DEFAULT 'draft', created_by INTEGER, version INTEGER NOT NULL DEFAULT 1);

CREATE TABLE IF NOT EXISTS production_lines(id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, site_id INTEGER NOT NULL REFERENCES sites(id), rated_per_hour INTEGER NOT NULL DEFAULT 0, conversion_cost INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS work_orders(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, product_id INTEGER NOT NULL REFERENCES items(id), line_id INTEGER NOT NULL REFERENCES production_lines(id), site_id INTEGER NOT NULL REFERENCES sites(id), planned_date TEXT NOT NULL,
  qty_planned REAL NOT NULL CHECK(qty_planned > 0), qty_good REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'planned', assignee_id INTEGER REFERENCES users(id), lot_id INTEGER REFERENCES lots(id), completed_on TEXT, created_by INTEGER, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS inspections(id INTEGER PRIMARY KEY, lot_id INTEGER NOT NULL REFERENCES lots(id), site_id INTEGER NOT NULL REFERENCES sites(id), date TEXT NOT NULL, brix REAL, co2 REAL, ph REAL, fill_ml REAL, micro TEXT NOT NULL DEFAULT 'pending', result TEXT NOT NULL DEFAULT 'pending', note TEXT, inspector_id INTEGER, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS specs(id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL UNIQUE REFERENCES items(id), brix_min REAL, brix_max REAL, co2_min REAL, co2_max REAL, ph_min REAL, ph_max REAL, fill_min REAL, fill_max REAL, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS deviations(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, lot_id INTEGER REFERENCES lots(id), site_id INTEGER NOT NULL REFERENCES sites(id), title TEXT NOT NULL, root_cause TEXT, capa TEXT, status TEXT NOT NULL DEFAULT 'open', due_date TEXT, owner_id INTEGER REFERENCES users(id), version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS assets(id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, line_id INTEGER REFERENCES production_lines(id), site_id INTEGER NOT NULL REFERENCES sites(id), health INTEGER NOT NULL DEFAULT 100, pm_interval_days INTEGER NOT NULL DEFAULT 30, next_pm_date TEXT, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS tickets(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, asset_id INTEGER NOT NULL REFERENCES assets(id), site_id INTEGER NOT NULL REFERENCES sites(id), type TEXT NOT NULL, issue TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', assignee_id INTEGER REFERENCES users(id), opened_at TEXT NOT NULL, closed_at TEXT, resolution TEXT, version INTEGER NOT NULL DEFAULT 1);

CREATE TABLE IF NOT EXISTS employees(id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, user_id INTEGER UNIQUE REFERENCES users(id), site_id INTEGER NOT NULL REFERENCES sites(id), department_id INTEGER NOT NULL REFERENCES departments(id), designation TEXT, join_date TEXT, monthly_salary INTEGER NOT NULL DEFAULT 0, bank_account TEXT, active INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS attendance(id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), site_id INTEGER NOT NULL, department_id INTEGER NOT NULL, date TEXT NOT NULL, check_in TEXT, check_out TEXT, status TEXT NOT NULL DEFAULT 'present', version INTEGER NOT NULL DEFAULT 1, UNIQUE(employee_id, date));
CREATE TABLE IF NOT EXISTS leave_requests(id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employees(id), site_id INTEGER NOT NULL, department_id INTEGER NOT NULL, from_date TEXT NOT NULL, to_date TEXT NOT NULL, type TEXT NOT NULL, reason TEXT, status TEXT NOT NULL DEFAULT 'draft', created_by INTEGER, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY, title TEXT NOT NULL, instructions TEXT, site_id INTEGER NOT NULL REFERENCES sites(id), department_id INTEGER REFERENCES departments(id), assignee_id INTEGER REFERENCES users(id), due_date TEXT, status TEXT NOT NULL DEFAULT 'open', created_by INTEGER, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS payroll_runs(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, period TEXT NOT NULL, site_id INTEGER NOT NULL REFERENCES sites(id), status TEXT NOT NULL DEFAULT 'draft', total INTEGER NOT NULL DEFAULT 0, created_by INTEGER, version INTEGER NOT NULL DEFAULT 1, UNIQUE(period, site_id));
CREATE TABLE IF NOT EXISTS payslips(id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE, employee_id INTEGER NOT NULL REFERENCES employees(id), site_id INTEGER NOT NULL, department_id INTEGER NOT NULL, gross INTEGER NOT NULL, unpaid_days REAL NOT NULL DEFAULT 0, deductions INTEGER NOT NULL DEFAULT 0, net INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1);

CREATE TABLE IF NOT EXISTS documents(id INTEGER PRIMARY KEY, entity TEXT NOT NULL, entity_id INTEGER NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, revision INTEGER NOT NULL, uploaded_by INTEGER, at TEXT NOT NULL, deleted_at TEXT, UNIQUE(entity, entity_id, name, revision));
CREATE TABLE IF NOT EXISTS visio_docs(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS integrations(id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, base_url TEXT, auth_type TEXT NOT NULL DEFAULT 'none', auth_header TEXT, secret_enc TEXT, signing_secret_enc TEXT, events TEXT NOT NULL DEFAULT '', mapping TEXT NOT NULL DEFAULT '{}', pull_path TEXT, active INTEGER NOT NULL DEFAULT 0, last_sync_at TEXT, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS integration_logs(id INTEGER PRIMARY KEY, integration_id INTEGER NOT NULL REFERENCES integrations(id) ON DELETE CASCADE, at TEXT NOT NULL, direction TEXT NOT NULL, event TEXT, status TEXT NOT NULL, http_status INTEGER, message TEXT);
CREATE TABLE IF NOT EXISTS inbound_events(integration_id INTEGER NOT NULL REFERENCES integrations(id) ON DELETE CASCADE, key TEXT NOT NULL, at TEXT NOT NULL, result TEXT, PRIMARY KEY(integration_id, key));
CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 5, run_at INTEGER NOT NULL, last_error TEXT);

CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS order_links(id INTEGER PRIMARY KEY, sales_order_id INTEGER NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  entity TEXT NOT NULL CHECK(entity IN('requests','purchase_orders','work_orders')), entity_id INTEGER NOT NULL, qty REAL, created_at TEXT NOT NULL,
  UNIQUE(sales_order_id, entity, entity_id));
CREATE TABLE IF NOT EXISTS recipe_versions(id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES items(id), version_no INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'standard' CHECK(kind IN('standard','custom')), status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN('draft','pending','approved','superseded','rejected')),
  yield_pct REAL NOT NULL DEFAULT 100, effective_from TEXT, note TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL,
  submitted_at TEXT, decided_by INTEGER REFERENCES users(id), decided_at TEXT, decision_note TEXT, version INTEGER NOT NULL DEFAULT 1, UNIQUE(product_id,version_no));
CREATE TABLE IF NOT EXISTS recipe_version_lines(id INTEGER PRIMARY KEY, recipe_version_id INTEGER NOT NULL REFERENCES recipe_versions(id),
  component_id INTEGER NOT NULL REFERENCES items(id), qty_per_unit REAL NOT NULL CHECK(qty_per_unit > 0), waste_pct REAL NOT NULL DEFAULT 0, stage TEXT, note TEXT,
  UNIQUE(recipe_version_id,component_id));
CREATE TABLE IF NOT EXISTS dispatches(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, sales_order_id INTEGER NOT NULL REFERENCES sales_orders(id),
  site_id INTEGER NOT NULL REFERENCES sites(id), date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'dispatched' CHECK(status IN('dispatched','delivered')),
  transporter TEXT, vehicle TEXT, driver TEXT, expected_on TEXT, delivered_on TEXT, received_by TEXT, freight_expense_id INTEGER REFERENCES expenses(id),
  invoice_id INTEGER REFERENCES invoices(id), client_key TEXT UNIQUE, created_by INTEGER REFERENCES users(id), version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS dispatch_lines(id INTEGER PRIMARY KEY, dispatch_id INTEGER NOT NULL REFERENCES dispatches(id), so_line_id INTEGER NOT NULL REFERENCES so_lines(id),
  lot_id INTEGER NOT NULL REFERENCES lots(id), qty REAL NOT NULL CHECK(qty > 0), unit_cost INTEGER NOT NULL, cost INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS invoice_lines(id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id), so_line_id INTEGER NOT NULL REFERENCES so_lines(id),
  item_id INTEGER NOT NULL REFERENCES items(id), qty REAL NOT NULL, unit_price INTEGER NOT NULL, gst_rate REAL NOT NULL, amount INTEGER NOT NULL,
  excise_rate REAL NOT NULL DEFAULT 0, excise INTEGER NOT NULL DEFAULT 0, tax INTEGER NOT NULL, UNIQUE(invoice_id,so_line_id));
CREATE TABLE IF NOT EXISTS supplier_bills(id INTEGER PRIMARY KEY, number TEXT UNIQUE NOT NULL, bill_no TEXT NOT NULL, purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id),
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id), site_id INTEGER NOT NULL REFERENCES sites(id), date TEXT NOT NULL, due_date TEXT, amount INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN('matched','mismatch')), note TEXT, created_by INTEGER, version INTEGER NOT NULL DEFAULT 1, UNIQUE(supplier_id,bill_no));
CREATE TABLE IF NOT EXISTS production_actuals(id INTEGER PRIMARY KEY, work_order_id INTEGER NOT NULL REFERENCES work_orders(id), component_id INTEGER NOT NULL REFERENCES items(id),
  qty_planned REAL NOT NULL, qty_used REAL NOT NULL, UNIQUE(work_order_id,component_id));

CREATE TABLE IF NOT EXISTS stock_checks(id INTEGER PRIMARY KEY, sales_order_id INTEGER NOT NULL REFERENCES sales_orders(id), item_id INTEGER NOT NULL REFERENCES items(id),
  system_qty REAL NOT NULL, counted_qty REAL NOT NULL, note TEXT, by INTEGER REFERENCES users(id), at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS order_signoffs(id INTEGER PRIMARY KEY, sales_order_id INTEGER NOT NULL REFERENCES sales_orders(id), stage TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id), result TEXT NOT NULL CHECK(result IN('pass','fail')), note TEXT, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_signoffs_order ON order_signoffs(sales_order_id, stage);

CREATE TABLE IF NOT EXISTS locations(id INTEGER PRIMARY KEY,customer_id INTEGER REFERENCES customers(id),name TEXT NOT NULL,address TEXT,city TEXT,state TEXT,lat REAL,lon REAL,uses INTEGER NOT NULL DEFAULT 0,last_used_at TEXT,created_by INTEGER REFERENCES users(id),version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS order_locations(id INTEGER PRIMARY KEY,sales_order_id INTEGER NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,location_id INTEGER NOT NULL REFERENCES locations(id),qty REAL CHECK(qty>0),seq INTEGER NOT NULL, UNIQUE(sales_order_id,location_id));
CREATE TABLE IF NOT EXISTS vehicles(id INTEGER PRIMARY KEY,plate TEXT NOT NULL UNIQUE,name TEXT NOT NULL,type TEXT NOT NULL,photo TEXT,capacity_kg REAL NOT NULL CHECK(capacity_kg>0),fuel_l_per_100km REAL NOT NULL CHECK(fuel_l_per_100km>0),condition_pct REAL NOT NULL CHECK(condition_pct BETWEEN 0 AND 100),fixed_cost INTEGER NOT NULL DEFAULT 0,driver TEXT,status TEXT NOT NULL DEFAULT 'available' CHECK(status IN('available','reserved','in_transit','maintenance')),home_site_id INTEGER NOT NULL REFERENCES sites(id),summary TEXT,version INTEGER NOT NULL DEFAULT 1);
${FREIGHT_TABLE}
-- Money outside the order flow: other income, invoices for hours, bonuses and recharges, recurring items and budgets.
CREATE TABLE IF NOT EXISTS incomes(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, date TEXT NOT NULL, source TEXT NOT NULL, customer_id INTEGER REFERENCES customers(id), sales_order_id INTEGER REFERENCES sales_orders(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id), amount INTEGER NOT NULL CHECK(amount > 0), method TEXT, reference TEXT, notes TEXT, site_id INTEGER NOT NULL REFERENCES sites(id), created_by INTEGER, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS service_invoices(id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, type TEXT NOT NULL CHECK(type IN('hourly','bonus','expense','other')), customer_id INTEGER REFERENCES customers(id), employee_id INTEGER REFERENCES employees(id),
  sales_order_id INTEGER REFERENCES sales_orders(id), site_id INTEGER NOT NULL REFERENCES sites(id), date TEXT NOT NULL, due_date TEXT, status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN('draft','sent','partial','paid','void')),
  subtotal INTEGER NOT NULL DEFAULT 0, discount_pct REAL NOT NULL DEFAULT 0, tax_rate REAL NOT NULL DEFAULT 0, tax INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, notes TEXT, created_by INTEGER, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS service_invoice_lines(id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES service_invoices(id) ON DELETE CASCADE, description TEXT NOT NULL, qty REAL NOT NULL CHECK(qty > 0), unit_price INTEGER NOT NULL, amount INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS time_entries(id INTEGER PRIMARY KEY, date TEXT NOT NULL, employee_id INTEGER NOT NULL REFERENCES employees(id), customer_id INTEGER NOT NULL REFERENCES customers(id), sales_order_id INTEGER REFERENCES sales_orders(id),
  hours REAL NOT NULL CHECK(hours > 0), rate INTEGER NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN('open','billed')), invoice_id INTEGER REFERENCES service_invoices(id) ON DELETE SET NULL,
  site_id INTEGER NOT NULL REFERENCES sites(id), created_by INTEGER, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS recurring_items(id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN('expense','invoice')), account_id INTEGER REFERENCES accounts(id), supplier_id INTEGER REFERENCES suppliers(id), customer_id INTEGER REFERENCES customers(id),
  amount INTEGER NOT NULL CHECK(amount > 0), frequency TEXT NOT NULL CHECK(frequency IN('weekly','monthly','quarterly')), next_date TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, last_created TEXT, site_id INTEGER NOT NULL REFERENCES sites(id), created_by INTEGER, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS budgets(id INTEGER PRIMARY KEY, period TEXT NOT NULL, account_id INTEGER NOT NULL REFERENCES accounts(id), amount INTEGER NOT NULL CHECK(amount > 0), note TEXT, version INTEGER NOT NULL DEFAULT 1, UNIQUE(period, account_id));
CREATE TABLE IF NOT EXISTS tags(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, color TEXT NOT NULL DEFAULT 'blue', version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS record_tags(id INTEGER PRIMARY KEY, tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE, entity TEXT NOT NULL, entity_id INTEGER NOT NULL, UNIQUE(entity, entity_id, tag_id));
CREATE INDEX IF NOT EXISTS ix_estimate_order ON freight_estimates(sales_order_id,status);
CREATE INDEX IF NOT EXISTS ix_lots_item ON lots(item_id, site_id, status);
CREATE INDEX IF NOT EXISTS ix_checks_order ON stock_checks(sales_order_id);
CREATE INDEX IF NOT EXISTS ix_moves_ref ON stock_moves(ref_type, ref_id);
CREATE INDEX IF NOT EXISTS ix_jl_account ON journal_lines(account_id);
CREATE INDEX IF NOT EXISTS ix_docs_entity ON documents(entity, entity_id);
CREATE INDEX IF NOT EXISTS ix_audit_entity ON audit_log(entity, entity_id);
`;

/* Columns added after the first release, so existing databases gain them on start. */
const excise = { excise_rate: 'REAL NOT NULL DEFAULT 0', excise: 'INTEGER NOT NULL DEFAULT 0' };
const ADDED = {
  dispatches: { location_id: 'INTEGER REFERENCES locations(id)', vehicle_id: 'INTEGER REFERENCES vehicles(id)', freight_estimate_id: 'INTEGER REFERENCES freight_estimates(id)', started_at: 'TEXT' },
  expenses: { sales_order_id: 'INTEGER REFERENCES sales_orders(id)', stage: 'TEXT', supplier_id: 'INTEGER REFERENCES suppliers(id)', purchase_order_id: 'INTEGER REFERENCES purchase_orders(id)',
    paid_from: "TEXT NOT NULL DEFAULT 'company'", customer_id: 'INTEGER REFERENCES customers(id)', service_invoice_id: 'INTEGER REFERENCES service_invoices(id)',
    tax_type: "TEXT NOT NULL DEFAULT 'deductible'", employee_id: 'INTEGER REFERENCES employees(id)', notes: 'TEXT',
    kind: 'TEXT', tax: 'INTEGER NOT NULL DEFAULT 0', estimate: 'INTEGER', breakdown: 'TEXT' },
  payments: { service_invoice_id: 'INTEGER REFERENCES service_invoices(id)', note: 'TEXT' },
  quotations: { discount_pct: 'REAL NOT NULL DEFAULT 0' },
  users: { photo: 'TEXT', all_sites: 'INTEGER NOT NULL DEFAULT 0' },
  so_lines: { ...excise, shipped_qty: 'REAL NOT NULL DEFAULT 0', recipe_version_id: 'INTEGER REFERENCES recipe_versions(id)' },
  po_lines: excise, quotation_lines: excise,
  items: { category: 'TEXT', excise_rate: 'REAL NOT NULL DEFAULT 0' },
  work_orders: { recipe_version_id: 'INTEGER REFERENCES recipe_versions(id)', recipe_basis: "TEXT CHECK(recipe_basis IN('backfilled','recorded'))",
    shift: 'TEXT', supervisor_id: 'INTEGER REFERENCES users(id)', planned_end: 'TEXT', qty_rejected: 'REAL DEFAULT 0', qty_rework: 'REAL DEFAULT 0', downtime_min: 'INTEGER DEFAULT 0', deviation_note: 'TEXT' },
  inspections: { released_by: 'INTEGER REFERENCES users(id)', release_note: 'TEXT', kind: "TEXT NOT NULL DEFAULT 'batch'", appearance: 'TEXT', quantity_ok: 'TEXT', certificate_ok: 'TEXT' },
  requests: { sales_order_id: 'INTEGER REFERENCES sales_orders(id)', supplier_id: 'INTEGER REFERENCES suppliers(id)', quote_id: 'INTEGER REFERENCES request_quotes(id)' },
  sales_orders: { settled_at: 'TEXT', settled_by: 'INTEGER REFERENCES users(id)' },
  recipe_versions: { sales_order_id: 'INTEGER REFERENCES sales_orders(id)', customer_id: 'INTEGER REFERENCES customers(id)' },
  sites: { lat: 'REAL', lon: 'REAL', rccm: 'TEXT', address: 'TEXT', country: "TEXT NOT NULL DEFAULT 'IN'", tax_id: 'TEXT', currency: "TEXT NOT NULL DEFAULT 'INR'" },
  customers: { address: 'TEXT', country: "TEXT NOT NULL DEFAULT 'IN'" },
  suppliers: { country: "TEXT NOT NULL DEFAULT 'IN'" },
  invoices: { excise: 'INTEGER NOT NULL DEFAULT 0', usd_rate: 'REAL', fiscal_status: "TEXT NOT NULL DEFAULT 'pending'", fiscal_device: 'TEXT', fiscal_code: 'TEXT', currency: "TEXT NOT NULL DEFAULT 'INR'", fx_rate: 'REAL NOT NULL DEFAULT 1', tax_breakdown: "TEXT NOT NULL DEFAULT '[]'" },
  purchase_orders: { allocation: 'TEXT', allocation_note: 'TEXT', allocated_by: 'INTEGER' },
  approvals: { submitted_by: 'INTEGER REFERENCES users(id)', sales_order_id: 'INTEGER REFERENCES sales_orders(id)', role: 'TEXT', next_role: 'TEXT', kind: 'TEXT' },
  bom_lines: { waste_pct: 'REAL NOT NULL DEFAULT 0', stage: 'TEXT', note: 'TEXT' }
};

function migrate() {
  const recoverSubmitters = !get("SELECT 1 FROM pragma_table_info('approvals') WHERE name='submitted_by'");
  for (const [table, columns] of Object.entries(ADDED)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    for (const [name, type] of Object.entries(columns)) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  // Search sorts by name. Databases from before a column existed go without its index.
  for (const [table, column] of [['locations','name'],['customers','name'],['suppliers','name'],['items','name'],['sites','name'],['vehicles','name'],['sales_orders','number']]) {
    if (get(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`, column)) db.exec(`CREATE INDEX IF NOT EXISTS ix_${table}_${column} ON ${table}(${column} COLLATE NOCASE)`);
  }
  // Indexes for the money pages; an older database without one of these columns starts without that index.
  for (const [name, table, columns] of [['ix_expenses_order', 'expenses', ['sales_order_id']], ['ix_journals_ref', 'journals', ['ref_type', 'ref_id']], ['ix_journals_date', 'journals', ['date']]]) {
    if (columns.every(column => get(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`, column))) db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${table}(${columns.join(', ')})`);
  }
  if (recoverSubmitters) db.exec(`
    UPDATE approvals AS a SET submitted_by=COALESCE((
      SELECT user_id FROM audit_log WHERE action='submit' AND entity=a.entity AND entity_id=a.entity_id ORDER BY id DESC LIMIT 1
    ),requested_by) WHERE status='pending';
    UPDATE approvals SET role=CASE WHEN role='managing_director' THEN COALESCE(NULLIF(next_role,'managing_director'),'finance_head') ELSE role END,
      next_role=NULL WHERE status='pending' AND (role='managing_director' OR next_role='managing_director') AND EXISTS (
        SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE r.key='managing_director' AND ur.user_id IN(requested_by,submitted_by));
    UPDATE expenses SET status='pending_finance' WHERE status='pending_approval' AND id IN (
      SELECT entity_id FROM approvals WHERE entity='expenses' AND status='pending' AND role='finance_head');`);
}

// Also used when a fresh installation imports a legacy BOM after schema creation.
function importRecipes() {
  for (const { product_id } of all('SELECT DISTINCT product_id FROM bom_lines b WHERE NOT EXISTS (SELECT 1 FROM recipe_versions v WHERE v.product_id=b.product_id)')) {
    const id = insert('recipe_versions', { product_id, version_no: 1, status: 'approved', created_at: new Date().toISOString() });
    run(`INSERT INTO recipe_version_lines(recipe_version_id,component_id,qty_per_unit,waste_pct,stage,note)
      SELECT ?,component_id,qty_per_unit,waste_pct,stage,note FROM bom_lines WHERE product_id=?`, id, product_id);
  }
}

function backfill() {
  if (get("SELECT 1 FROM sequences WHERE key='migration:order_lifecycle'")) return;
  importRecipes();
  db.exec(`UPDATE work_orders SET recipe_version_id=v.id, recipe_basis='backfilled' FROM recipe_versions v
      WHERE v.product_id=work_orders.product_id AND v.status='approved';
    INSERT INTO invoice_lines(invoice_id,so_line_id,item_id,qty,unit_price,gst_rate,amount,tax)
      SELECT i.id,l.id,l.item_id,l.qty,l.unit_price,l.gst_rate,l.amount,l.tax FROM invoices i JOIN so_lines l ON l.parent_id=i.sales_order_id;
    UPDATE so_lines SET shipped_qty=qty WHERE parent_id IN (SELECT id FROM sales_orders WHERE status='dispatched');
    INSERT OR IGNORE INTO settings SELECT 'base_currency','INR' WHERE EXISTS(SELECT 1 FROM journals);
    INSERT INTO sequences VALUES('migration:order_lifecycle',1);`);
}

/** Orders that had already shipped when sign-offs became required keep their stages: one carried-over pass for each stage that needs a person. */
function carrySignoffs() {
  if (get("SELECT 1 FROM sequences WHERE key='migration:v3_signoffs'")) return;
  const at = new Date().toISOString();
  const by = get('SELECT id FROM users ORDER BY id LIMIT 1')?.id;
  if (by) {
    for (const { id } of all("SELECT id FROM sales_orders WHERE status IN ('dispatched','part_dispatched') OR EXISTS (SELECT 1 FROM dispatches d WHERE d.sales_order_id = sales_orders.id)")) {
      for (const stage of ['materials', 'budget', 'purchasing', 'incoming', 'production', 'laboratory']) {
        run("INSERT INTO order_signoffs(sales_order_id, stage, user_id, result, note, at) VALUES(?,?,?,?,?,?)", id, stage, by, 'pass', 'Carried over: shipped before sign-offs were required', at);
      }
    }
  }
  run("INSERT INTO sequences(key, value) VALUES('migration:v3_signoffs', 1)");
}

let db = null;
let depth = 0;

function open(file) {
  if (db) return db;
  const target = file || process.env.ERP_DB || path.join(DATA_DIR, 'erp.db');
  if (target !== ':memory:') fs.mkdirSync(path.dirname(target), { recursive: true });
  db = new DatabaseSync(target);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 4000;');
  // SQLite needs a table rebuild to widen a CHECK. Dispatches and estimates
  // reference each other, so suspend enforcement only for this migration.
  const freight = val("SELECT sql FROM sqlite_master WHERE type='table' AND name='freight_estimates'");
  const rebuild = freight && !freight.includes("'superseded'");
  if (rebuild) db.exec('PRAGMA foreign_keys = OFF');
  try {
    tx(() => {
      if (rebuild) db.exec(`
        ${FREIGHT_TABLE.replace('freight_estimates', 'freight_estimates_new')}
        INSERT INTO freight_estimates_new SELECT * FROM freight_estimates;
        DROP TABLE freight_estimates;
        ALTER TABLE freight_estimates_new RENAME TO freight_estimates;`);
      db.exec(SCHEMA);
      migrate();
      backfill();
      carrySignoffs();
      if (rebuild && get('PRAGMA foreign_key_check')) throw new Error('Foreign key violation after freight migration');
    });
  } finally {
    if (rebuild) db.exec('PRAGMA foreign_keys = ON');
  }
  return db;
}

function close() {
  if (db) db.close();
  db = null;
}

const clean = v => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v);
const all = (sql, ...p) => open().prepare(sql).all(...p.map(clean));
const get = (sql, ...p) => open().prepare(sql).get(...p.map(clean));
const run = (sql, ...p) => open().prepare(sql).run(...p.map(clean));
const val = (sql, ...p) => Object.values(get(sql, ...p) || { v: null })[0];

/** Runs fn atomically. Nested calls join the outer transaction through savepoints. */
function tx(fn) {
  const name = `sp${depth}`;
  open().exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`);
  depth++;
  try {
    const out = fn();
    depth--;
    db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${name}`);
    return out;
  } catch (e) {
    depth--;
    db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
    throw e;
  }
}

function insert(table, data) {
  const cols = Object.keys(data);
  const r = run(`INSERT INTO ${table}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`, ...cols.map(c => data[c]));
  return Number(r.lastInsertRowid);
}

function update(table, id, data) {
  const cols = Object.keys(data);
  if (cols.length) run(`UPDATE ${table} SET ${cols.map(c => c + ' = ?').join(', ')} WHERE id = ?`, ...cols.map(c => data[c]), id);
}

/** 32-byte key for encrypting integration credentials. Set ERP_SECRET_KEY in production. */
function secretKey() {
  if (process.env.ERP_SECRET_KEY) return crypto.createHash('sha256').update(process.env.ERP_SECRET_KEY).digest();
  const file = path.join(DATA_DIR, 'secret.key');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, crypto.randomBytes(32), { mode: 0o600 });
  }
  return fs.readFileSync(file);
}

module.exports = { ROOT, DATA_DIR, open, close, importRecipes, all, get, run, val, tx, insert, update, secretKey };
