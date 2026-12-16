# Integration architecture

All integration code is in `server/integrations.js`. Business modules only emit named events (`server/events.js`); they know nothing about external systems.

```
business workflow ──emit──> event ──> jobs table ──worker (every 5 s)──> REST POST to each subscribed system
external system  ──signed webhook──> /api/hooks/:id ──map──> customer or draft sales order
external CRM     <──scheduled by an admin: "Sync now"── pull customers
```

## Connectors
Configured in **System → Integrations** (`integrations.connectors.view` / `.manage`): category, endpoint URL, authentication (none, bearer, API-key header, basic), signing secret, subscribed events, field mapping. Credentials are encrypted with AES-256-GCM and never returned by the API. Changing the endpoint URL clears the stored credential.

## Outbound events
`customers.created, sales_orders.confirmed, invoices.created, payments.recorded, purchase_orders.approved, purchase_orders.received, work_orders.completed, lots.released, leave_requests.approved, payroll_runs.approved`

```
POST <endpoint>
idempotency-key: <uuid, identical on every retry>
x-erp-timestamp: <unix seconds>
x-erp-signature: sha256=HMAC_SHA256(signing_secret, timestamp + "." + body)

{"id": "<uuid>", "event": "invoices.created", "data": { …record, money in rupees… }}
```

A non-2xx answer or network error is retried up to 5 times with exponential backoff (30 s, 1 min, 2 min, 4 min), then marked failed for manual **Retry**. The receiver should de-duplicate on `idempotency-key`, since delivery is at least once.

## Field mapping
JSON keyed by event, then `{"their field": "path.in.source"}`. With no mapping, data passes unchanged.

```json
{ "invoices.created":   { "DocNo": "number", "Amount": "total" },
  "customer.upsert":    { "external_id": "AccountId", "name": "AccountName", "city": "Address.City" },
  "customer":           { "external_id": "id", "name": "company" } }
```
Outbound keys are event names; `customer.upsert` and `sales_order.create` map inbound webhooks; `customer` maps the pull.

## Inbound webhooks
`POST /api/hooks/<connector id>` with `x-erp-timestamp` (within 5 minutes), `x-erp-signature` (as above, using the connector's signing secret) and `idempotency-key`. A repeated key returns the first result without acting again.

| Event | Required data after mapping | Effect |
|---|---|---|
| `customer.upsert` | `external_id`, `name` | Create or update the customer |
| `sales_order.create` | `customer_external_id`, `site_code`, `lines: [{item_code, qty}]`, optional `external_ref` | **Draft** order at list price, so a person confirms it and credit limits apply |

## Pull synchronisation
`GET <endpoint + pull path>` returning an array (or `{data: […]}`) of customers, up to 5,000. Records are matched on external id. The pull path must stay on the endpoint's host.

## Monitoring
Each connector card shows recent success and failure counts, waiting and failed jobs, and last sync; the activity table records every delivery, pull and webhook.

## Network safety
Addresses on private, loopback and link-local networks are refused unless `ERP_ALLOW_PRIVATE_INTEGRATIONS=1`. Redirects are not followed. The address check happens before the request, so it does not defend against a DNS server that changes its answer in between; use an egress firewall if that matters.

## Adding an adapter
Add a handler to `HANDLERS` (for jobs) or a branch to `apply()` (inbound) and, if needed, a new event name in `events.js`. Core modules do not change.

## Not built: needs your input
No vendor-specific adapter exists. Each needs an account, credentials and its API contract: accounting packages, HRMS and payroll providers, payment gateways, bank statement feeds, GST e-invoice and e-way bill portals, BI tools. Systems that accept or send plain signed JSON can connect today; others (OAuth2, vendor signature schemes, XML) need an adapter. There is no timed automatic pull yet.
