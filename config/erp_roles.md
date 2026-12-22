# ERP roles and permissions

A guide for administrators. **This document grants nothing.** Access is decided by the database, which is first filled from `config/roles.json` and then edited in **System → Roles**. The server checks every request.

## 1. Roles and responsibilities

| Level | Role (key) | Data scope | Responsibilities | Approves up to |
|---|---|---|---|---|
| 1 | Managing Director (`managing_director`) | Organisation | Everything, including users, sales, and raising, approving and allocating purchase orders. First approval of plant expenses | ₹1,000 crore |
| 3 | Finance Head (`finance_head`) | Organisation | Review of expenses, estimates, payments, ledger, payroll preparation | ₹1,000 crore |
| 4 | Procurement Manager (`procurement_manager`) | Organisation | Suppliers and delivery follow-up. Cannot raise or approve orders | – |
| 4 | Quality Manager (`quality_manager`) | Organisation | Specifications, inspections, release, deviations, recall | – |
| 5 | Plant Manager (`site_manager`), one per plant | Own plant | Releases work orders, raises plant expenses, accepts allocations, receives goods, maintenance, people | – |
| 6 | Shift Supervisor (`supervisor`) | Own plant, team, self | Accepts and starts work orders, stops and starts lines, approves operator leave | – |
| 7 | Maintenance Technician (`maintenance_technician`) | Own plant, self | Maintenance tickets | – |
| 7 | Line Operator (`worker`) | Self | Own tasks, clock in and out, leave, payslips, report a fault | – |

Every role can also clock in, request leave and see its own payslips.

## 2. Who requests, approves and accepts

| Flow | Steps |
|---|---|
| Purchase order (production materials) | Managing Director creates, approves and raises it → may allocate it to a plant → that Plant Manager accepts, or rejects with a reason → Plant Manager receives it with a quality result → Finance pays the supplier |
| Expense | Anyone adds it, at any step of an order, without approval → Finance Head reviews it → Finance pays. An expense Finance adds is reviewed by the Managing Director |
| Procurement freight | The Plant Manager estimates and approves it for their plant → Finance deducts the real amount later |
| Employee bonus | Finance prepares it → Managing Director issues it → Finance pays |
| Work order | Plant Manager plans and releases → Shift Supervisor accepts and starts → Quality releases the finished lot |
| Leave | Decided by the person's own manager (**Reports to**) or the Managing Director |
| Payroll | Finance prepares → Managing Director approves |

Nobody can approve their own request. While an allocation is unanswered or rejected, the goods cannot be received. A rejected order stays with that plant until the Managing Director allocates it again.

## 3. Permission types

A permission is `module.feature.action`, for example `sales.invoices.export`. `*` matches one whole segment (`sales.*.view`, `*.*.*`).

| Action | Meaning |
|---|---|
| `view` | Open lists and records |
| `create` | Add records |
| `edit` | Change records and run ordinary workflow steps |
| `delete` | Delete drafts and unused records; cancel work orders |
| `approve` | Approve requests, dispatch orders, release or block lots |
| `export` | Download CSV, Excel and PDF, including printable documents |
| `manage` | Configure a module (roles, integration connectors) |
| `raise` | Approve and raise a purchase order |
| `endorse` | First approval of a plant expense, before Finance |
| `allocate` | Choose which plant receives a purchase order |
| `accept` | Accept or reject an allocation (own plant only) |
| `release` | Release a work order to the floor |
| `control` | Stop or start a line |
| `clock` | Self check-in and check-out (`hr.attendance.clock`) |
| `progress` | Start or finish a task without editing it (`operations.tasks.progress`) |

**Sensitive permissions**, granted separately: `hr.salary.view` (salary, bank account), `inventory.cost.view` (standard cost and stock value), `finance.statements.view`, `admin.audit.view`, `quality.traceability.view`.

## 4. Create a role

**On screen:** System → Roles → New role. Set a key, name, level, approval limit, then add permission rows with a data scope. Needs `admin.roles.manage`.

**In configuration:** add an entry to `config/roles.json` and restart. New keys are loaded at start. Existing roles are never overwritten at start, so on-screen edits survive.

```json
{ "key": "dispatch_clerk", "name": "Dispatch Clerk", "level": 7, "approvalLimit": 0,
  "description": "Allocates and ships orders for one site.",
  "grants": [{ "scope": "site", "permissions": ["sales.sales_orders.view", "sales.sales_orders.edit", "sales.sales_orders.approve", "inventory.items.view"] }] }
```

## 5. Modify a role
Edit it on the Roles screen; changes apply from the next request. To force the file back over the database:

```
node -e "require('./server/db').open(); require('./server/rbac').syncRoles({overwrite:true})"
```

This replaces on-screen changes to built-in roles.

## 6. Assign permissions
Prefer roles. For a one-off, use **System → Users → Edit → Personal exceptions**: `allow` adds a permission with a scope; `deny` removes it. Deny always wins. An exception cannot raise an approval limit: approving an amount needs a role with a sufficient limit.

## 7. How hierarchy affects access
* **Level** (1 is highest) is about administration: nobody can assign a role above their own level, edit a user who outranks them, change a role they hold, or change their own roles, scope or password through user administration.
* A higher level does **not** automatically include lower permissions.
* **Inheritance** is opt-in (`inherits`): the role also receives the parent's grants. No built-in role uses it.
* A user with several roles gets the union. For each permission, every scope that grants it applies.

**Know this limit:** whoever can create users can create a new account holding any role at or below their level, including finance roles. This is inherent to user administration. Every such change is in the audit trail; review it, and give `admin.users.*` to few people.

## 8. Assign users to roles
System → Users → New user. Set a temporary password (the user must change it at first sign-in), site, department, manager and roles. Changing roles, password or status ends that user's sessions.

## 9. Site, department and team restrictions

| Scope | The user sees records where |
|---|---|
| `org` | anything |
| `site` | the record's site is the user's site |
| `department` | the record's department is the user's department |
| `team` | the owner is the user or someone who reports to them |
| `self` | the owner is the user |

Set **Site**, **Department** and **Reports to** on the user. A scoped permission with the value missing grants nothing. A record type that has no such attribute (for example invoices have no department) is not visible through that scope. Shared master data (items, customers, suppliers, specifications) is visible to anyone holding the view permission in any scope.

To use self-service (clock, leave, payslips) the login must be linked to an employee record (People → Employees → Login account).

## Plant controls

| Permission | What it allows | Built-in roles that have it |
|---|---|---|
| `production.lines.control` | Stop or start a filling line from the plant screen | Managing Director, Plant Manager (own plant), Shift Supervisor (own plant) |
| `procurement.purchase_orders.allocate` | Choose which plant receives a purchase order | Managing Director |

Restarting a line that has a breakdown also needs permission to edit maintenance tickets.

## Additional roles

| Role | Scope | Does |
|---|---|---|
| HR Manager | All plants | The only role that adds employees (`hr.employees.create` is never implied by a wildcard). Employee records, attendance, leave. |
| Sales Manager | All plants | Customers, quotations, sales orders. |

## Requests and approval rules

The Managing Director sets who decides each kind of request under **Admin > Approval rules**. Defaults:

| Kind | First | Second |
|---|---|---|
| Plant expense | Finance Head | – |
| Material, raised by a supervisor | Plant Manager | Managing Director |
| Material, raised by a plant manager | Procurement Manager (with a supplier quote) | Managing Director |
| Spare part | Plant Manager | |
| Lab spend (becomes a plant expense when approved) | Plant Manager | |
| Leave | The requester's manager | |
| Payroll run | Managing Director | |

Approval is decided by these rules (role and plant). Nobody approves their own request, two steps need two people, and purchase orders are raised only by the Managing Director.
