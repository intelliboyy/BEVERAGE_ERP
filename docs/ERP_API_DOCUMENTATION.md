# API

JSON over HTTP under `/api`. Success: `{"data": …}`. Failure: `{"error": {"code", "message", "details"}}`.

| Status | Meaning |
|---|---|
| 400 | Invalid input |
| 401 | Not signed in, or bad webhook signature |
| 403 | Permission, scope or CSRF refused |
| 404 | Not found, or outside your view scope |
| 409 | Conflict: stale version, wrong state, short stock, duplicate |
| 413 / 415 / 429 | Too large / wrong content type / too many failed sign-ins |

## Authentication
`POST /api/auth/login` `{email, password}` sets an `HttpOnly`, `SameSite=Strict` session cookie and returns `csrf`. Send `x-csrf-token` on every other non-GET request, and `content-type: application/json` with JSON bodies. Sessions end after 2 idle hours or 12 hours. Five wrong passwords lock an account for 15 minutes.

| Endpoint | |
|---|---|
| `POST /api/auth/logout` | |
| `GET /api/me` | User, CSRF token, and the record types, reports and screens permitted |
| `POST /api/auth/password` | `{current, next}` |

## Records
Types: `customers quotations sales_orders invoices suppliers purchase_orders items lots stock_moves production_lines bom_lines work_orders specs inspections deviations assets tickets employees attendance leave tasks payroll_runs payslips expenses payments accounts journals sites departments`.

| Endpoint | |
|---|---|
| `GET /api/r/:type` | `page`, `size` (≤100), `sort`, `dir`, `q`, `from`, `to`, `f_<field>` |
| `POST /api/r/:type` | Create (201) |
| `GET /api/r/:type/:id` | `{record, actions, can}` |
| `PATCH /api/r/:type/:id` | Partial update; include `version` |
| `DELETE /api/r/:type/:id` | |
| `POST /api/r/:type/:id/actions/:action` | `{version, input}` |
| `GET /api/lookup/:type?q=` | `[{id, label}]` for pickers (`people` for users) |

Money is in rupees. Documents with lines take `lines: [{item_id, qty, unit_price?, gst_rate?}]`; journals take `lines: [{account_id, debit, credit}]`.

```
POST /api/r/sales_orders
{"customer_id": 1, "site_id": 1, "lines": [{"item_id": 40, "qty": 100}]}
POST /api/r/sales_orders/7/actions/confirm
{"version": 1}
```

### Workflow actions

| Type | Actions |
|---|---|
| quotations | `send`, `accept`, `decline`, `convert` |
| sales_orders | `confirm`, `allocate`, `dispatch`, `cancel` |
| invoices | `receipt` (`amount`, `method`, `reference`) |
| purchase_orders | `submit`, `receive` (`quality`, `lot_code`, optional `quantities: {lineId: qty}`), `pay`, `cancel` |
| lots | `adjust` (`counted`, `reason`), `block`, `unblock` |
| work_orders | `release`, `start`, `complete` (`qty_good`), `cancel` |
| inspections | `release`, `reject` |
| deviations | `close` |
| tickets | `start`, `close` (`resolution`) |
| leave, expenses | `submit`; expenses also `pay` |
| tasks | `start`, `done` |
| payroll_runs | `build`, `submit`, `pay` |

## Other endpoints

| Endpoint | |
|---|---|
| `GET /api/dashboard` | Widgets for the signed-in user |
| `POST /api/clock` | Check in, then check out |
| `GET /api/approvals`, `POST /api/approvals/:id` | `{decision: "approved"\|"rejected", note}` |
| `GET /api/notifications`, `POST /api/notifications/read` | |
| `GET /api/reports/:key` | `from`, `to`, `site_id`; add `format=csv\|xlsx\|pdf` to download |
| `GET /api/export/:type?format=` | Any list, with the same filters (≤10,000 rows) |
| `GET /api/print/:type/:id` | PDF for quotations, sales orders, invoices, purchase orders, payslips (`inline=1` to view) |
| `GET /api/documents/:type/:id` | Attachments and revisions |
| `POST /api/documents/:type/:id?name=` | Raw file body, ≤10 MB: pdf, png, jpg, xlsx, docx, csv, txt |
| `GET /api/files/:id`, `DELETE /api/files/:id` | Download (`inline=1` to preview); soft delete |
| `POST /api/mrp/orders` | `{site_id}` creates draft purchase orders |
| `GET /api/trace/:lotId` | Inputs and shipments |
| `GET/POST /api/admin/users`, `PATCH /api/admin/users/:id` | |
| `GET/POST /api/admin/roles`, `PATCH/DELETE /api/admin/roles/:id` | |
| `GET/POST /api/integrations`, `PATCH /api/integrations/:id` | |
| `POST /api/integrations/:id/{test,sync,retry,delete}` | |
| `POST /api/hooks/:id` | Inbound webhook (see integration document) |

Report keys: `profit_and_loss balance_sheet trial_balance revenue_by_product receivables purchases stock_on_hand stock_movements production material_plan maintenance employees attendance payroll audit_trail`.

## Visual screens

- `GET /api/plant`: lines, work orders, assets, material levels and lab readings, within the caller's site scope. Needs site or organisation view of work orders.
- `GET /api/insights/{resource}`: every record of a resource the caller may view (same scope and hidden fields as the list), used for the charts above lists. It is not paged, so large tables would need server-side totals.
- `POST /api/lines/{id}/stop` `{reason}` and `POST /api/lines/{id}/start` `{resolution}`: needs `production.lines.control` for that site. `resolution` is required when a breakdown ticket is open.
- `POST /api/r/purchase_orders/{id}/actions/allocate` `{version, input: {site_id}}`: needs `procurement.purchase_orders.allocate`. Not available after goods have been received.
- `GET /api/pulse`: `{rev, unread}`. Screens poll it and reload when `rev` changes.
