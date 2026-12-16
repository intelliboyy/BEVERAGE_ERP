# Implementation status

As of 2026-12-16. **Done** means implemented and exercised by the automated tests or the scripted browser check described below.

## Verification
* `npm test`: 26 API-level tests: authentication, permission and scope enforcement, escalation attempts, procure / make / sell / payroll flows, ledger and stock reconciliation, all report formats, file handling, integrations.
* Browser check (headless Edge, not committed to the repository): signed in as 13 roles, opened every menu entry, created and confirmed a sales order, opened the admin dialogs, checked phone width. No console errors or horizontal overflow.
* **Not verified:** other browsers, physical devices, opening exports in Excel or a PDF reader (their structure is tested), accessibility audit, load or penetration testing. The UI for file upload, approvals decisions and most workflow buttons was not clicked; their APIs are tested.

## Done
| Area | Content |
|---|---|
| Access | Sign-in, lockout, forced password change, roles, overrides, five data scopes, field-level secrets, escalation guards, audit trail |
| Sales | Customers, quotations, orders, credit limit, earliest-expiry allocation, dispatch, GST invoice, receipts |
| Procurement | Suppliers, purchase orders, approval by amount, full receipt with quality gate, payments, material plan to draft orders |
| Inventory | Items, lots, movements, stock count adjustment, block, reorder notifications |
| Production and quality | Lines, BOM, work orders with material check, lot consumption, quarantine, specifications, inspections, release, deviations, traceability |
| Maintenance | Assets, tickets, preventive tickets raised automatically |
| People | Employees, clock in and out, leave with approval, tasks, payroll run and payslips |
| Finance | Chart of accounts, automatic double-entry, manual journals, expenses, profit and loss, balance sheet, trial balance |
| Platform | Role-aware dashboard, 15 reports, CSV / XLSX / PDF, printable documents, attachments with revisions, integration hub |

## Partial
| Item | Gap |
|---|---|
| Department manager view | Tasks, attendance, leave and expense approvals. **No targets or department performance measures** (no business definition exists) |
| Goods receipt | The API accepts partial quantities; the screen receives everything outstanding |
| Payroll | Gross salary less unpaid days. **No PF, ESI, professional tax, TDS or overtime**: these need your statutory rules |
| Custom reports | Filtered, sorted export of any list; no report builder |
| Recall | A lot can be blocked and traced; no notice workflow |
| Plant monitoring | Line map, schedule board, shop floor, control charts and equipment health run on ERP records and refresh every 15 seconds. There is no machine telemetry, so speed and OEE are not shown. Forecast remains in the demo only |
| Background processing | Integrations and maintenance run as jobs; exports are generated in the request (capped at 10,000 rows) |

## Not built
* Corrections after posting: sales returns, credit and debit notes, invoice cancellation, journal reversal shortcut, supplier returns. Today, correct the books with a manual journal and stock with a count adjustment.
* Stock transfer between sites.
* Financial year close, multi-currency, bank reconciliation, budgets, fixed assets.
* Multi-factor sign-in, single sign-on, emailed password reset, email or SMS notifications.
* Vendor-specific integrations, GST e-invoicing.
* Database migrations for future schema changes.

## Before production
1. Serve over HTTPS behind a reverse proxy and set `ERP_SECURE_COOKIE=1`. The login throttle uses the connecting address, so behind a proxy all users share it.
2. Set `ERP_SECRET_KEY`, and set up backups of `var/`.
3. Run `npm run setup`, not `npm run seed`.
4. Have your accountant review the chart of accounts, posting rules and GST treatment. Rates come from the original demo and have not been independently checked.
5. Confirm approval limits, the ₹50,000 automatic approval threshold (`server/domain.js`) and the role matrix.
6. Commission an independent security review.

## Suggested next steps
Returns and credit notes; site transfers; statutory payroll; machine data for speed and OEE; demand forecast; partial-receipt screen; MFA.
