# ERP Transformation & Full-Stack Implementation — Master Development Instructions

## Project Context

Hey, I need you to thoroughly inspect the cloned ERP repository and transform it into a **modern, industry-grade, visually intuitive, modular, and fully functional ERP platform**.

This is not just a UI redesign. I want you to understand the purpose, business logic, relationships, and intended workflows of every major software component and develop the missing frontend and backend capabilities wherever required.

You have access to the existing codebase. Your first responsibility is to understand what has already been built before making architectural or implementation decisions.

### Reference ERP

I have also cloned Akaunting:

https://github.com/akaunting/akaunting

Its local directory is:

`/beverageERP/akaunting_reference_only_erp`

**IMPORTANT:** This repository is strictly for reference and inspiration. Do not copy, paste, or replicate its implementation.

You may study its:
- Database architecture and entity relationships.
- UI simplicity and information presentation.
- Financial management workflows.
- Feature organization and navigation.
- Document attachments and file management.
- Reporting and dashboard design.
- General ERP usability principles.

However, our ERP must have its own identity, workflows, architecture, and differentiating capabilities.

---

# PHASE 1: REPOSITORY AUDIT & SYSTEM UNDERSTANDING

Before writing or modifying code:

1. Explore the complete project directory and understand its structure.
2. Identify the frontend framework, backend framework, database, APIs, authentication mechanisms, and existing integrations.
3. Identify all existing ERP modules, their purpose, dependencies, and current implementation status.
4. Understand the business logic and intended workflows behind each module.
5. Identify incomplete features, dummy data, placeholder screens, broken functionality, missing APIs, and architectural inconsistencies.
6. Examine the Akaunting reference repository separately and identify relevant design and architectural inspiration.

Create a technical assessment document:

`docs/ERP_SYSTEM_AUDIT.md`

It must include:
- Existing architecture.
- Module-wise functionality assessment.
- Frontend and backend implementation status.
- Database schema and relationships.
- Existing authentication and authorization mechanisms.
- Identified issues and missing capabilities.
- Recommended improvements.
- Proposed implementation roadmap.

**Do not unnecessarily rewrite working components. Preserve existing functionality wherever possible.**

# PHASE 2: INDUSTRY-GRADE UI/UX TRANSFORMATION

Redesign the ERP interface to look and feel like a professional enterprise software product.

### Design principles

- Professional, clean, modern, and consistent visual language.
- Minimal text clutter and unnecessary technical jargon.
- Visual-first information presentation.
- Consistent spacing, typography, colors, icons, and component styles.
- Intuitive navigation with minimal learning requirements.
- Responsive layouts for desktop, tablet, and mobile.
- Clear visual distinction between critical, informational, and operational data.

### Prefer visual representations wherever suitable:

- KPI cards.
- Interactive charts and graphs.
- Trend comparisons.
- Financial summaries.
- Workflow diagrams.
- Progress indicators.
- Status indicators.
- Tables with meaningful visual hierarchy.
- Inventory and resource utilization visualizations.
- Operational performance dashboards.

For example, instead of presenting inventory information through multiple text-heavy sections, use visual stock indicators, consumption trends, reorder alerts, and inventory comparisons.

### Dashboard requirements

The dashboard must be role-aware.

Different users should see information relevant to their responsibilities rather than receiving an identical dashboard.

For example:
- MD: Overall business health, revenue, profitability, operational performance, financial summaries, and organizational KPIs.
- Department Managers: Department performance, targets, pending approvals, resource utilization, and operational bottlenecks.
- Site Managers: Site-specific production, inventory, workforce, operational tasks, and exceptions.
- Workers: Assigned tasks, attendance-related workflows, work instructions, and relevant operational updates.

Avoid unnecessary information overload.

# PHASE 3: ROLE-BASED ACCESS CONTROL (RBAC)

This is one of the most important requirements.

Understand the purpose of every ERP component and implement a proper role-based access control system.

Access must be determined by both the user's role and the permissions assigned to that role.

### Suggested organizational hierarchy

Design a flexible hierarchy that can accommodate:

1. Managing Director / CEO
2. Senior Management
3. Department Heads
4. Department Managers
5. Site / Plant Managers
6. Supervisors / Team Leaders
7. Operational Staff / Workers

This hierarchy is a starting point, not a hardcoded limitation.

### Access control requirements

Implement granular permissions at the module, feature, action, and data levels.

Examples:

| Permission | Description |
|---|---|
| View | Access information |
| Create | Create new records |
| Edit | Modify existing records |
| Delete | Delete permitted records |
| Approve | Approve requests and transactions |
| Export | Download reports and data |
| Manage | Configure module-specific settings |

Examples of role-specific access:

- MD: Organization-wide visibility and strategic control.
- Department Manager: Access to their department's data and workflows.
- Site Manager: Access to their assigned site's operations.
- Supervisor: Access to assigned teams and operational activities.
- Worker: Access to assigned tasks and permitted self-service features.

### Important RBAC considerations

- Users must not be able to access unauthorized modules.
- Unauthorized actions must be blocked on the backend, not just hidden in the frontend.
- Users must only access data within their assigned organizational scope.
- Sensitive financial and employee information must have additional access restrictions.
- Support custom roles and permission overrides.
- Implement role inheritance only where appropriate.
- Maintain an audit trail of sensitive actions and permission changes.

### Role configuration file

Create a separate, human-readable configuration file:

`config/erp_roles.md`

This document must explain:

1. All available roles.
2. Each role's responsibilities.
3. Module-wise permissions.
4. Available permission types.
5. How to create a new role.
6. How to modify an existing role.
7. How to assign permissions.
8. How organizational hierarchy affects access.
9. How to assign users to roles.
10. How to configure site and department restrictions.

Also provide an actual machine-readable configuration mechanism, such as database-backed RBAC with appropriate seeders or configuration files.

**The Markdown document is for human configuration guidance; it must not be the sole source of authorization logic.**

# PHASE 4: COMPLETE BACKEND IMPLEMENTATION

Inspect the existing backend and implement all missing functionality required to make the ERP operational.

The objective is to move beyond static UI screens and dummy data.

### Backend requirements

- Proper database schema and relationships.
- Complete CRUD operations for relevant modules.
- REST APIs or the existing project's established API architecture.
- Authentication and authorization.
- Input validation and error handling.
- Secure file uploads and downloads.
- Database transactions where necessary.
- Logging and audit trails.
- Search, filtering, sorting, and pagination.
- Notifications and approval workflows.
- Background processing for resource-intensive operations.
- Consistent API response structures.
- Proper handling of concurrent updates and data integrity.

### Functional integrity

Every visible action must have a meaningful implementation.

Examples:
- Dashboard metrics must come from actual database records.
- Reports must be generated from real transactional data.
- Approvals must update the relevant business records.
- Inventory updates must maintain accurate stock quantities.
- Financial transactions must maintain consistent accounting records.
- User permissions must be enforced by the backend.

Do not use hardcoded numbers or mock responses in production functionality.

If a feature depends on an external service or unavailable credentials, implement the integration architecture and clearly document the remaining configuration requirements.

# PHASE 5: THIRD-PARTY SOFTWARE INTEGRATION

The ERP must be designed to integrate with other enterprise software systems.

Potential integrations include:

- CRM platforms.
- HRMS platforms.
- Accounting and financial software.
- Payroll systems.
- Inventory and supply-chain platforms.
- Payment gateways.
- Banking systems.
- External reporting and analytics tools.

### Integration architecture

Implement a modular integration layer that supports:

1. REST API integrations.
2. Webhooks for real-time event exchange.
3. Secure API authentication.
4. Configurable API credentials.
5. Data synchronization.
6. Field mapping and transformation.
7. Retry mechanisms and failure handling.
8. Integration logs.
9. Duplicate prevention and idempotency.
10. Synchronization status monitoring.

Create a centralized integration management section in the ERP where authorized administrators can configure and monitor connected systems.

Do not tightly couple external integrations with individual ERP modules.

Prefer modular adapters or connectors so that additional third-party systems can be integrated without rewriting the core application.

Document the integration architecture in:

`docs/ERP_INTEGRATION_ARCHITECTURE.md`

# PHASE 6: DOWNLOADABLE DOCUMENTS & REPORTING

Everything generated or managed by the ERP that is intended to be exported must be downloadable.

This includes, wherever applicable:

- Financial statements.
- Revenue and expenditure reports.
- Invoices.
- Quotations.
- Purchase orders.
- Sales orders.
- Inventory reports.
- Stock movement reports.
- Employee reports.
- Attendance reports.
- Payroll reports.
- Operational reports.
- Management reports.
- Audit reports.
- Custom reports.

### Supported formats

- PDF
- Excel (.xlsx)
- CSV
- Other formats where business requirements justify them.

### Requirements

- Professional document formatting.
- Appropriate company branding.
- Accurate data and calculations.
- Configurable date ranges.
- Filters and selection criteria.
- Proper filenames.
- Download permissions based on RBAC.
- Secure document generation and storage.
- Consistent formatting across modules.

Where appropriate, provide print-friendly versions as well.

# PHASE 7: DATABASE & DOCUMENT MANAGEMENT

Take inspiration from Akaunting's simplicity in handling financial records and associated documents.

Implement a centralized and secure document management mechanism.

Requirements:
- Attach documents to relevant ERP records.
- Support multiple file formats.
- Maintain document metadata.
- Associate files with invoices, transactions, employees, purchase orders, etc.
- Provide secure file access based on user permissions.
- Support document previews where feasible.
- Maintain document history and audit information.
- Avoid unnecessary duplication of uploaded files.

Design database relationships carefully so that documents remain associated with their relevant business entities.

# PHASE 8: TESTING, SECURITY & QUALITY ASSURANCE

Before considering the implementation complete, verify the entire application.

### Testing requirements

- Frontend functionality.
- Backend API functionality.
- Database integrity.
- Authentication.
- Role and permission enforcement.
- Cross-role access restrictions.
- CRUD operations.
- Reporting and export functionality.
- File upload/download functionality.
- Integration error handling.
- Responsive UI.
- Critical business workflows.

### Security requirements

- Secure authentication and session management.
- Server-side authorization.
- Input validation and sanitization.
- Protection against common web vulnerabilities.
- Secure handling of credentials and API keys.
- File upload validation.
- Audit logging.
- Protection against unauthorized data exposure.

Do not claim a feature is complete merely because its UI exists. Verify the actual workflow.

# PHASE 9: FINAL DOCUMENTATION

Maintain the following documentation:

1. `docs/ERP_SYSTEM_AUDIT.md` — Existing system assessment.
2. `config/erp_roles.md` — Human-readable role and permission configuration guide.
3. `docs/ERP_INTEGRATION_ARCHITECTURE.md` — Third-party integration architecture.
4. `docs/ERP_DATABASE_ARCHITECTURE.md` — Database entities and relationships.
5. `docs/ERP_API_DOCUMENTATION.md` — API endpoints, authentication, and usage.
6. `docs/ERP_IMPLEMENTATION_STATUS.md` — Completed, pending, and partially implemented features.

Update documentation whenever the corresponding implementation changes.

---

# EXECUTION STRATEGY & DEVELOPMENT RULES

Follow these rules throughout development:

1. First understand the existing codebase. Do not immediately start rewriting files.
2. Create the system audit and implementation roadmap.
3. Prioritize preserving working functionality.
4. Implement features incrementally, module by module.
5. Maintain consistency with the existing technology stack unless a change is technically justified.
6. Do not introduce unnecessary dependencies.
7. Never use Akaunting's code as a substitute for original implementation.
8. Do not leave dummy buttons, non-functional forms, placeholder APIs, or fake production data.
9. Do not expose sensitive information through frontend-only access restrictions.
10. Maintain clean, modular, maintainable code.
11. Run relevant tests after every significant implementation stage.
12. Keep the implementation status document updated.
13. If architectural decisions have multiple viable approaches, select the most suitable one and document the reasoning.
14. If external credentials, business rules, or infrastructure are unavailable, clearly identify the dependency rather than fabricating functionality.
15. Do not stop after producing a plan. Continue with implementation wherever the repository and available environment permit.

## DEFINITION OF DONE

The ERP should ultimately become:

- A visually professional enterprise application.
- A fully functional system rather than a static dashboard.
- A role-aware application with granular and secure permissions.
- A modular platform with a maintainable backend.
- An integration-ready system capable of communicating with CRM, HRMS, and other enterprise applications.
- A platform where business documents, reports, and financial records can be generated and downloaded.
- A secure and auditable system with reliable data management.
- A differentiated ERP product with its own identity rather than a clone of an existing ERP.

**Final instruction:** Work as a senior ERP solution architect, UI/UX designer, backend engineer, database architect, and application security engineer. Take ownership of understanding the existing software and progressively transforming it into a production-oriented ERP platform. Prioritize correctness, business logic, security, usability, and maintainability over superficial feature completion.