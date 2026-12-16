# ERP System Audit

Audit date: 2026-12-16. Scope: the repository as of commit `a1d7164`.

## 1. Existing architecture

| Aspect | Finding |
|---|---|
| Frontend | Vanilla JavaScript, HTML and CSS. Global `window.BW` namespace, `defer` script tags, no build step. |
| Backend | None. |
| Database | None. All state is in memory (`core/plant-state.js`) and lost on reload. |
| APIs | None. |
| Authentication / authorization | None. Every screen and action is available to anyone who opens the page. |
| Integrations | None. Google Fonts is the only external request. "Distributor app" is a text label. |
| Tests | None. |
| Persistence | One `localStorage` key that remembers whether the guided tour auto-starts. |

The application is a **simulation-driven product demo** of a beverage bottling plant (Brimworks / Monsoon Springs Beverages, fictional).

## 2. Module assessment

"UI" means the screen works against in-memory data. No module had a backend.

| Module (file) | What works in the browser | Hardcoded or simulated | Missing for real use |
|---|---|---|---|
| Plant live (`modules/plant-live.js`) | Line map, live feed, alerts, line stop and restart | On-time-in-full 96.4% | Persisted events, real line data |
| Executive (`modules/executive-overview.js`) | Revenue, margin, variance table | Month-to-date volumes, variances, 13 days of OEE, stock cover, debtor days | Accounting ledger, real statements |
| Planning and MRP (`modules/planning-and-mrp.js`) | Gantt, new work order, shortage check, suggested POs | Two-day master plan, forecast, line load | Persisted work orders, demand from orders |
| Recipes and BOM (`modules/recipes-and-bom.js`) | Scaled batch, cost and nutrition | Versions are static text | Editable BOM |
| Inventory (`modules/inventory-control.js`) | Tanks, stock table, raise PO | Treated-water level is a sine wave | Lot-level ledger, movements |
| Procurement (`modules/procurement-grn.js`) | PO list, goods receipt with quality checks | Supplier scorecard | Approvals, payables |
| Quality (`modules/quality-lab.js`) | Spec checks gate lot release, deviations, control chart | Samples are random | Persisted results, sign-off identity |
| Maintenance (`modules/maintenance.js`) | Auto tickets, assign and close | MTBF base, preventive on-time 94% | Asset history, scheduling |
| Traceability (`modules/lot-traceability.js`) | Backward and forward trace, mock recall | Input lots are the *latest* lot, not the lot actually consumed | True genealogy from stock movements |
| Sales and dispatch (`modules/sales-and-dispatch.js`) | Oldest-first allocation, GST invoice view | Customer list | Customers, quotations, payments, receivables |
| Shop-floor tablet (`modules/shop-floor-tablet.js`) | Stop reasons, QC sample, checklist | Notes are not kept | Operator identity, tasks |
| Client stories (`client-stories.js`) | Guided walkthroughs | Demo only | n/a |

Modules requested by the brief that did not exist at all: HR, attendance, payroll, accounting, expenses, payments, quotations, document management, reporting and export, user administration, integrations, notifications, approvals.

## 3. Database schema
There was none. The implied entities (from `data/`) are products (SKU), recipes, packaging BOMs, materials, suppliers, distributors, assets and spares. These are the basis of the new schema in `ERP_DATABASE_ARCHITECTURE.md`.

## 4. Issues found
1. No persistence, authentication or authorization.
2. Several headline KPIs are constants presented as live data.
3. Traceability reports the newest material lot instead of the lot consumed, which would mislead a real recall.
4. Some stored strings are placed into `innerHTML` without escaping (for example feed and ticket text). Harmless with seeded data, an XSS risk once data comes from users.
5. No automated tests.

## 5. What was preserved
The demo is valuable for presentations and its interaction design is good. It is **not rewritten**: the original files are untouched and served at `/demo` to signed-in users. Its catalog seeds the new database, and its business rules (oldest-first allocation, quality gate before sale, goods-receipt checks, shortage-driven purchasing, breakdown tickets) are re-implemented server-side.

## 6. Reference review: Akaunting
Akaunting was consulted only for structure: one document concept with line items, totals and history; a company-wide media and attachment store; reports as first-class objects; dashboard widgets; roles with permissions. No code was copied. Our design differs: it is manufacturing-centred (lots, BOM, quality gate, genealogy), permissions carry a data scope (organisation, site, department, team, self), and the accounting ledger is posted by operational events.

## 7. Recommended improvements and roadmap

| Stage | Content |
|---|---|
| 1 | Node + SQLite server, authentication, RBAC with data scopes, audit log |
| 2 | Resource engine: CRUD, validation, search, pagination, optimistic concurrency |
| 3 | Workflows: purchase, sales, production, quality, inventory, maintenance, HR, ledger, approvals |
| 4 | Role-aware dashboards and responsive UI |
| 5 | Documents, reports, PDF / XLSX / CSV export |
| 6 | Integration hub: outbound and signed inbound webhooks, pull sync, retries, logs |
| 7 | Tests and documentation |

Current progress is tracked in `ERP_IMPLEMENTATION_STATUS.md`.
