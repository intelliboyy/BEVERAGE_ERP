# Database architecture

SQLite through Node's built-in `node:sqlite`, in WAL mode with foreign keys on. The schema is in `server/db.js`. Data lives in `var/` (override with `ERP_DATA_DIR`).

## Why SQLite
No server to install and no third-party dependency, matching the zero-build style of the existing code. It suits one plant group on one application server. It allows a single writer at a time; move to PostgreSQL if you need several application servers or heavy concurrent writing. SQL is confined to the server modules.

## Conventions
* Money is an integer number of **paise**. The API speaks rupees and converts at the boundary.
* Quantities are REAL, rounded to 3 decimals.
* Dates are `YYYY-MM-DD`; timestamps are ISO 8601 UTC.
* Editable records carry `version` for optimistic concurrency.
* Every multi-row change runs in a transaction.

## Entities

| Area | Tables |
|---|---|
| Organisation and access | `sites`, `departments`, `users`, `roles`, `role_permissions`, `user_roles`, `user_overrides`, `sessions`, `audit_log`, `notifications`, `approvals`, `sequences` |
| Master data | `items`, `suppliers`, `customers`, `bom_lines`, `specs`, `production_lines`, `assets`, `accounts`, `employees` |
| Inventory | `lots`, `stock_moves` |
| Procurement | `purchase_orders`, `po_lines` |
| Sales | `quotations`, `quotation_lines`, `sales_orders`, `so_lines`, `allocations`, `invoices` |
| Production and quality | `work_orders`, `inspections`, `deviations`, `tickets` |
| People | `attendance`, `leave_requests`, `tasks`, `payroll_runs`, `payslips` |
| Finance | `journals`, `journal_lines`, `payments`, `expenses` |
| Documents and integration | `documents`, `integrations`, `integration_logs`, `inbound_events`, `jobs` |

## Key relationships
```
supplier ─< purchase_order ─< po_line >─ item ─< bom_line >─ item (product)
item ─< lot ─< stock_move >─ (ref_type, ref_id) → purchase_order | work_order | sales_order | lot
work_order >─ production_line >─ site          work_order ─ lot (output)
lot ─< inspection      lot ─< deviation        lot ─< allocation >─ sales_order
quotation ─ sales_order ─< so_line             sales_order ─ invoice ─< payment
journal ─< journal_line >─ account
user ─ employee ─< attendance / leave_request / payslip >─ payroll_run
(entity, entity_id) → documents                asset ─< ticket
```

## Integrity rules
* **Stock** exists only as lots. Every change is a `stock_moves` row written together with the lot quantity; `CHECK(qty >= 0)` prevents negative stock. A test verifies that lot quantities equal the sum of movements.
* **Ledger** entries are posted only through `post()`, which refuses unbalanced journals. There is no edit or delete for journals.
* **Genealogy** comes from consumption movements, so traceability shows the lots actually used.
* A sales order has at most one invoice; a quotation converts at most once; one payroll run per site per month.
* Invoice lines are the dispatched sales order's lines, which are frozen once the order leaves draft.

## Accounting events

| Event | Debit | Credit |
|---|---|---|
| Goods receipt | Material, GST input | Accounts payable |
| Production complete | Finished goods | Material, Conversion absorbed |
| Dispatch | Receivable; Cost of goods sold | Sales, GST payable; Finished goods |
| Customer receipt | Bank | Receivable |
| Supplier payment | Accounts payable | Bank |
| Expense approved / paid | Expense account / Claims payable | Claims payable / Bank |
| Payroll approved / paid | Salaries / Salaries payable | Salaries payable / Bank |
| Procurement freight approved by the plant | Freight inward; Input VAT | Claims payable |
| Procurement freight deducted by Finance | Claims payable (difference on Freight inward) | Bank |
| Service invoice issued / paid | Receivable / Bank | Service income, VAT / Receivable |
| Employee bonus issued / paid | Employee bonuses / Salaries payable | Salaries payable / Bank |
| Other income | Bank | Other income |
| Stock count | Loss or material | Material or gain |

## Backup
Back up the whole `var/` folder (database, `files/`, and `secret.key`) with the server stopped, or use `VACUUM INTO` for a live database copy. Without the key (or `ERP_SECRET_KEY`), stored integration credentials cannot be decrypted. Schema changes to an existing database need a migration; the server only creates missing tables.
