# brimworks beverage

for a beverage bottler. Node 24 or later; no packages to install.

## Start with company records
```
npm run seed     # prints the accounts and a one-time password
npm start        # http://127.0.0.1:3000
```
Sign in as `md@visio.internal`, `plant@visio.internal`, `worker@visio.internal` or `lubumbashi@visio.internal`. The company records cover both plants and 18 months of sales in CDF.

## Start an empty system
Set `ERP_ADMIN_EMAIL`, then `npm run setup` and `npm start`. Add sites, departments, items and users from the screens. To start over, stop the server and delete `var/`.

## Settings (environment variables)
| Name | Default | |
|---|---|---|
| `PORT`, `HOST` | `3000`, `127.0.0.1` | |
| `ERP_DATA_DIR` | `./var` | Database, files, key |
| `ERP_SECRET_KEY` | generated file | Encrypts integration credentials |
| `ERP_SECURE_COOKIE` | off | Set to `1` behind HTTPS |
| `ERP_COMPANY_NAME` | Monsoon Springs Beverages | Set to Brimworks Beverages SARL for these records |
| `ERP_ALLOW_PRIVATE_INTEGRATIONS` | off | Allow connectors to private addresses |

## Layout
`server/` API and business rules · `web/` interface · `config/` roles · `tests/` (`npm test`) · `docs/`

The original plant simulation (`index.html`, `app.js`, `core/`, `data/`, `modules/`, `simulation/`, `styles/`) is unchanged. It is no longer linked from the ERP menu; a signed-in user can still open it at `/demo/`.

The ERP has its own visual screens built on ERP records: Plant live (line map and material levels), Schedule board, Shop floor, Control charts, Equipment health, dashboard charts and a chart summary above each list.

## Money
Finance and the Managing Director have a Finance dashboard and an Accounting menu (estimates, invoices, income, expenses, recurring items, payments, billable hours, procurement freight). Everyone can add an expense at any step of an order without approval; Finance reviews it afterwards. Each step of an order shows its own money, taxes and charges.

The Managing Director's home is the business on one page: money figures, decisions, orders, plants, sales and who owes whom. The orders themselves are under Orders, in three tabs: Order progress, All orders and Order charts, each with its own charts. Money by order adds profit by plant and by customer.

`node server/finance-sample.js --yes` adds example finance records to the current database once. Back up `var/` first: it adds records and there is no command to take them out.

## Documentation
[Audit](docs/ERP_SYSTEM_AUDIT.md) · [Status and limits](docs/ERP_IMPLEMENTATION_STATUS.md) · [Roles](config/erp_roles.md) · [API](docs/ERP_API_DOCUMENTATION.md) · [Database](docs/ERP_DATABASE_ARCHITECTURE.md) · [Integrations](docs/ERP_INTEGRATION_ARCHITECTURE.md)
