'use strict';
// HTTP layer: routing, sessions, CSRF, security headers and static files.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const rbac = require('./rbac');
const auth = require('./auth');
const crud = require('./crud');
const domain = require('./domain');
const rules = require('./rules');
const reports = require('./reports');
const { homeCharts } = require('./home-charts');
const visio = require('./visio');
const accounting = require('./accounting');
const finance = require('./finance');
const inbound = require('./inbound-freight');
const accountingLists = require('./accounting-lists');
const moneyFlow = require('./money-flow');
const lines = require('./lines');
const documents = require('./documents');
const integrations = require('./integrations');
const admin = require('./admin');
const recipes = require('./recipes');
const lifecycle = require('./lifecycle');
const costs = require('./costs');
const plantOptions = require('./plant-options');
const forecast = require('./forecast');
const planning = require('./planning');
const budget = require('./budget');
const signoffs = require('./signoff');
const names = require('./names');
const fx = require('./fx');
const { FORMATS } = require('./exports');
const { ApiError, bad, forbidden, notFound, conflict, today, nowIso, audit } = require('./core');

const destinations = require('./destinations');
const freight = require('./freight');
const WEB = path.join(db.ROOT, 'web');
const SECURE_COOKIE = process.env.ERP_SECURE_COOKIE === '1';
const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', woff2: 'font/woff2', png: 'image/png', jpg: 'image/jpeg' };
// The original plant demo, served unchanged to signed-in users. Only these paths are exposed.
const DEMO = /^\/demo\/(index\.html|app\.js|client-stories\.js|(core|data|modules|simulation)\/[\w-]+\.js|styles\/([\w-]+\/)?[\w-]+\.css)?$/;

const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://tile.openstreetmap.org; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'";
const DEMO_CSP = CSP.replace(' https://tile.openstreetmap.org', '').replace("style-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com");

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
    'referrer-policy': 'no-referrer',
    'content-security-policy': CSP,
    'cache-control': 'no-store',
    ...headers
  });
  res.end(body);
}
const json = (res, status, data, headers) => send(res, status, JSON.stringify(data), { 'content-type': 'application/json; charset=utf-8', ...headers });
const fileName = s => s.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'export';
const attachment = (res, name, mime, body, inline = false) =>
  send(res, 200, body, {
    'content-type': mime,
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`
  });

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) {
        reject(new ApiError(413, 'too_large', 'The upload is too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p.length === 2));
const cookie = (value, maxAge, name = 'erp_session') => `${name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${SECURE_COOKIE ? '; Secure' : ''}`;

/* Cookies are shared by every tab of a browser, so each tab names its own session cookie.
   Without this, signing in as someone else in one tab silently changes who the other tabs are.
   Downloads are plain links that cannot set headers, so they pass the tab in the address. */
function tabCookie(req, url) {
  const tab = req.headers['x-erp-tab'] || url.searchParams.get('tab');
  return /^[a-z0-9]{8,32}$/.test(tab || '') ? `erp_session_${tab}` : null;
}

/* Failed sign-ins per address, to slow password guessing across many accounts.
   Successful sign-ins are not counted, so a whole office behind one address is unaffected. */
const failures = new Map();
function signInFrom(ip, attempt) {
  const now = Date.now();
  if (failures.size > 10000) failures.clear();
  const f = failures.get(ip)?.until > now ? failures.get(ip) : { n: 0, until: now + 60e3 };
  if (f.n >= 20) throw new ApiError(429, 'slow_down', 'Too many attempts. Wait a minute.');
  try {
    return attempt();
  } catch (e) {
    f.n++;
    failures.set(ip, f);
    throw e;
  }
}

/* ---------- routes ---------- */

const routes = [];
const route = (method, pattern, handler, opts = {}) =>
  routes.push({ method, regex: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[\\w-]+)') + '$'), handler, ...opts });

const me = ctx => ({
  user: { photo: ctx.user.photo || null, employee: db.get(`SELECT e.code,e.designation,s.name site,d.name department,e.join_date FROM employees e JOIN sites s ON s.id=e.site_id JOIN departments d ON d.id=e.department_id WHERE e.user_id=?`, ctx.user.id) || null, id: ctx.user.id, name: ctx.user.name, email: ctx.user.email, roles: ctx.user.roles, level: ctx.user.level, site_id: ctx.user.site_id, department_id: ctx.user.department_id, org_access: ctx.user.grants.some(g => g.scope === 'org'), must_change_password: ctx.user.must_change_password },
  base_currency: fx.base?.() || db.val("SELECT value FROM settings WHERE key='base_currency'") || 'INR',
  csrf: ctx.csrf,
  resources: crud.meta(ctx.user),
  reports: reports.catalog(ctx.user),
  can: {
    users: rbac.can(ctx.user, 'admin.users.view'),
    createUsers: rbac.can(ctx.user, 'admin.users.create'),
    roles: rbac.can(ctx.user, 'admin.roles.view'),
    manageRoles: rbac.can(ctx.user, 'admin.roles.manage'),
    integrations: rbac.can(ctx.user, 'integrations.connectors.view'),
    manageIntegrations: rbac.can(ctx.user, 'integrations.connectors.manage'),
    plant: reports.seesPlant(ctx.user),
    shift: rbac.can(ctx.user, 'production.lines.control'),
    equipment: reports.seesPlant(ctx.user) && rbac.can(ctx.user, 'maintenance.assets.view'),
    quality: reports.seesPlant(ctx.user) && rbac.can(ctx.user, 'quality.inspections.view'),
    qualityWrite: rbac.can(ctx.user, 'quality.inspections.create') || rbac.can(ctx.user, 'quality.inspections.edit'),
    mrp: rbac.can(ctx.user, 'procurement.purchase_orders.create') && rbac.can(ctx.user, 'production.work_orders.view'),
    traceability: rbac.can(ctx.user, 'quality.traceability.view'),
    recipesWrite: rbac.can(ctx.user, 'production.recipes.create'),
    finance: rbac.canOrg(ctx.user, 'finance.statements.view'),
    visio: visio.enabled() && rbac.can(ctx.user, visio.PERMISSION),
    rules: ctx.user.level === 1 && rbac.can(ctx.user, 'admin.approvals.manage')
  }
});

route('POST', '/api/auth/login', (ctx, p, body, req, res) => {
  const s = signInFrom(ctx.ip, () => auth.login(body.email, body.password, ctx.ip));
  // The plain cookie remembers the latest sign-in, for newly opened tabs.
  const names = ['erp_session', ctx.tabCookie].filter(Boolean);
  json(res, 200, { data: { csrf: s.csrf } }, { 'set-cookie': names.map(n => cookie(s.token, s.maxAge, n)) });
}, { open: true });
route('POST', '/api/auth/logout', (ctx, p, body, req, res) => {
  const all = cookies(req);
  const names = [ctx.tabCookie, all.erp_session === ctx.token ? 'erp_session' : null].filter(Boolean);
  auth.logout(ctx.token);
  json(res, 200, { data: {} }, { 'set-cookie': names.map(n => cookie('', 0, n)) });
}, { evenIfPasswordStale: true });
route('GET', '/api/me', ctx => me(ctx), { evenIfPasswordStale: true });
route('POST', '/api/auth/password', (ctx, p, body) => { auth.changePassword(ctx, body.current, body.next); return {}; }, { evenIfPasswordStale: true });

route('GET', '/api/dashboard', ctx => reports.dashboard(ctx.user));
route('GET', '/api/home/charts', ctx => homeCharts(ctx.user));
route('GET', '/api/plant', ctx => reports.plant(ctx.user));
route('POST', '/api/visio/ask', (ctx, p, body) => visio.ask(ctx, body));
route('GET', '/api/visio/docs', ctx => visio.listDocs(ctx));
route('POST', '/api/visio/docs', (ctx, p, body, req, res, query) => visio.uploadDoc(ctx, query.name, body), { raw: 1024 * 1024 + 1024 });
route('DELETE', '/api/visio/docs/:id', (ctx, p) => visio.deleteDoc(ctx, p.id));
// Every record the user may view, for the charts above each list. Same scope and field rules as the list.
route('GET', '/api/insights/:key', (ctx, p) => crud.list(ctx, p.key, {}, { all: true }));
route('POST', '/api/lines/:id/stop', (ctx, p, body) => lines.stop(ctx, p.id, body));
route('POST', '/api/lines/:id/start', (ctx, p, body) => lines.start(ctx, p.id, body));
// Cheap change counter that open screens poll, so one person's action shows up for everyone else.
route('GET', '/api/pulse', ctx => ({
  rev: db.val("SELECT COALESCE(MAX(id), 0) FROM audit_log WHERE action NOT IN('login','login_failed','export','print','download','password_changed')"),
  unread: db.val('SELECT COUNT(*) FROM notifications WHERE user_id = ? AND read_at IS NULL', ctx.user.id)
}));
route('POST', '/api/clock', ctx => {
  rbac.require(ctx.user, 'hr.attendance.clock');
  const e = db.get('SELECT * FROM employees WHERE user_id = ? AND active = 1', ctx.user.id);
  if (!e) throw conflict('Your login is not linked to an employee record');
  return db.tx(() => {
    const row = db.get('SELECT * FROM attendance WHERE employee_id = ? AND date = ?', e.id, today());
    const time = new Date().toTimeString().slice(0, 5);
    if (!row) db.insert('attendance', { employee_id: e.id, site_id: e.site_id, department_id: e.department_id, date: today(), check_in: time });
    else if (!row.check_in) throw conflict('Today is already recorded as ' + row.status.replace('_', ' '));
    else if (!row.check_out) db.update('attendance', row.id, { check_out: time, version: row.version + 1 });
    else throw conflict('You have already checked in and out today');
    audit(ctx, 'clock', 'attendance', row?.id);
    return { time };
  });
});

route('GET', '/api/lookup/:key', (ctx, p, body, req, res, query) => crud.lookup(ctx.user, p.key, query.q, query));
route('GET', '/api/r/:key', (ctx, p, body, req, res, query) => crud.list(ctx, p.key, query));
route('POST', '/api/r/:key', (ctx, p, body) => crud.create(ctx, p.key, body));
route('GET', '/api/r/:key/:id', (ctx, p) => crud.detail(ctx, p.key, p.id));
route('PATCH', '/api/r/:key/:id', (ctx, p, body) => crud.edit(ctx, p.key, p.id, body));
route('DELETE', '/api/r/:key/:id', (ctx, p) => crud.remove(ctx, p.key, p.id));
route('POST', '/api/r/:key/:id/actions/:action', (ctx, p, body) => crud.act(ctx, p.key, p.id, p.action, body));

/** Reading language and currency of a download, from the address or a header. Anything else is ignored. */
const view = (req, query) => {
  const pick = (name, allowed) => [query[name], req.headers[name]].find(v => allowed.includes(v));
  return { lang: pick('lang', ['en', 'fr']), cur: pick('cur', ['USD', 'INR', 'CDF']) };
};
route('GET', '/api/export/:key', (ctx, p, body, req, res, query) => {
  const format = Object.hasOwn(FORMATS, query.format) ? query.format : 'csv';
  const table = reports.listTable(ctx, p.key, query);
  audit(ctx, 'export', p.key, null, { format });
  attachment(res, fileName(`${p.key}-${today()}`) + '.' + format, FORMATS[format].mime, FORMATS[format].make({ ...table, ...view(req, query), by: ctx.user.name }));
});
route('GET', '/api/print/:key/:id', (ctx, p, body, req, res, query) => {
  const table = reports.documentTable(ctx, p.key, p.id);
  audit(ctx, 'print', p.key, Number(p.id));
  const shown = view(req, query);
  // A customer invoice keeps its legal currency: CDF with the USD value beside it.
  if (p.key === 'invoices') delete shown.cur;
  attachment(res, fileName(table.name) + '.pdf', 'application/pdf', FORMATS.pdf.make({ ...table, ...shown, by: ctx.user.name }), query.inline === '1');
});
route('GET', '/api/reports/:key', (ctx, p, body, req, res, query) => {
  const report = reports.runReport(ctx.user, p.key, query);
  if (!query.format) return report;
  if (!Object.hasOwn(FORMATS, query.format)) throw bad('Format must be csv, xlsx or pdf');
  rbac.require(ctx.user, `${report.permission}.export`);
  audit(ctx, 'export', 'report:' + p.key, null, { format: query.format });
  attachment(res, fileName(`${p.key}-${today()}`) + '.' + query.format, FORMATS[query.format].mime, FORMATS[query.format].make({ ...report, ...view(req, query), by: ctx.user.name }));
});

route('GET', '/api/documents/:key/:id', (ctx, p) => documents.list(ctx, p.key, p.id));
route('POST', '/api/documents/:key/:id', (ctx, p, body, req, res, query) => documents.upload(ctx, p.key, p.id, query.name, body), { raw: documents.MAX_BYTES + 1024 });
route('GET', '/api/files/:id', (ctx, p, body, req, res, query) => {
  const d = documents.download(ctx, p.id);
  attachment(res, d.name, d.mime, d.content, query.inline === '1' && d.previewable);
});
route('DELETE', '/api/files/:id', (ctx, p) => documents.remove(ctx, p.id));

route('GET', '/api/approvals', ctx => {
  const all = db.all(`SELECT a.*, u.name requester, d.name decider FROM approvals a JOIN users u ON u.id = a.requested_by LEFT JOIN users d ON d.id = a.decided_by ORDER BY a.status = 'pending' DESC, a.id DESC LIMIT 300`);
  const view = a => ({ ...a, amount: a.amount / 100, entity: a.entity === 'leave_requests' ? 'leave' : a.entity });
  return {
    toDecide: all.filter(a => !domain.whyNotDecide(ctx.user, a)).map(view),
    freight: freight.pending(ctx.user),
    mine: all.filter(a => a.requested_by === ctx.user.id || a.submitted_by === ctx.user.id || a.decided_by === ctx.user.id).map(view)
  };
});
route('POST', '/api/approvals/:id', (ctx, p, body) => db.tx(() => { domain.decide(ctx, Number(p.id), body.decision, String(body.note || '').slice(0, 500)); return {}; }));

route('GET', '/api/approval-rules', ctx => rules.list(ctx));
route('POST', '/api/approval-rules/:key', (ctx, p, body) => rules.save(ctx, p.key, body));

route('GET', '/api/notifications', ctx => ({
  unread: db.val('SELECT COUNT(*) FROM notifications WHERE user_id = ? AND read_at IS NULL', ctx.user.id),
  items: db.all('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 30', ctx.user.id)
}));
route('POST', '/api/notifications/read', ctx => { db.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', nowIso(), ctx.user.id); return {}; });

route('POST', '/api/mrp/orders', (ctx, p, body) => {
  rbac.require(ctx.user, 'procurement.purchase_orders.create');
  rbac.require(ctx.user, 'production.work_orders.view');
  const siteId = Number(body.site_id) || ctx.user.site_id || db.val('SELECT MIN(id) FROM sites');
  if (!domain.covers(ctx.user, 'procurement.purchase_orders.create', { site_id: siteId })) throw forbidden();
  return db.tx(() => ({ created: domain.createSuggestedOrders(ctx, siteId) }));
});
function visibleOrder(ctx, id) {
  // Quality reads the orders it must sign, without the money.
  if (!rbac.can(ctx.user, 'sales.sales_orders.view') && rbac.can(ctx.user, 'quality.orders.view')) {
    const row = db.get('SELECT * FROM sales_orders WHERE id = ?', Number(id));
    if (!row || !domain.covers(ctx.user,'quality.orders.view',row)) throw notFound();
    return row;
  }
  rbac.require(ctx.user, 'sales.sales_orders.view');
  try { return crud.find(ctx, crud.resource('sales_orders'), id); } catch (e) { throw e.status === 404 && lifecycle.otherPlant(ctx, id) || e; }
}

route('GET', '/api/orders/network', (ctx, p, body, req, res, query) => {
  if (!rbac.can(ctx.user, 'sales.sales_orders.view') && rbac.can(ctx.user, 'quality.orders.view')) return lifecycle.network(ctx, query);
  rbac.require(ctx.user, 'sales.sales_orders.view');
  const scopes = rbac.scopes(ctx.user, 'sales.sales_orders.view');
  if (!scopes.has('org') && query.site && Number(query.site) !== ctx.user.site_id) throw notFound();
  return lifecycle.network(ctx, query);
});
const salesOrder = (ctx,id) => crud.find(ctx,crud.resource('sales_orders'),destinations.id(id));
route('GET', '/api/search/:kind', (ctx,p,b,req,res,q) => destinations.search(ctx,p.kind,q));
route('GET', '/api/locations/suggest', (ctx,p,b,req,res,q) => destinations.suggest(ctx,q));
route('POST', '/api/locations', (ctx,p,b) => destinations.create(ctx,b));
route('GET', '/api/nearest-plant', (ctx,p,b,req,res,q) => destinations.nearest(ctx,q));
route('GET', '/api/orders/:id/locations', (ctx,p) => destinations.deliveryLocations(salesOrder(ctx,p.id)));
route('GET', '/api/orders/:id/locations/suggest', (ctx,p,b,req,res,q) => destinations.suggest(ctx,q,p.id));
route('POST', '/api/orders/:id/locations', (ctx,p,b) => db.tx(() => destinations.create(ctx,b,p.id)));
route('PUT', '/api/orders/:id/locations', (ctx,p,b) => db.tx(() => destinations.replace(ctx,p.id,b)));
route('GET', '/api/orders/:id/freight', (ctx,p) => freight.list(ctx,salesOrder(ctx,p.id)));
route('POST', '/api/orders/:id/freight/estimate', (ctx,p,b) => db.tx(() => freight.quote(ctx,salesOrder(ctx,p.id),b)));
route('POST', '/api/freight/:id/forward', (ctx,p,b) => db.tx(() => freight.review(ctx,p.id,b,true)));
route('POST', '/api/freight/:id/decide', (ctx,p,b) => db.tx(() => freight.review(ctx,p.id,b,false)));
route('GET', '/api/freight/overview', ctx => freight.overview(ctx));
route('GET', '/api/orders/:id/report', (ctx,p,b,req,res,q) => {
  const order = visibleOrder(ctx,p.id);
  if (!fs.existsSync(path.join(__dirname,'stage-report.js'))) throw notFound('Stage report is unavailable');
  return require('./stage-report').report(ctx,order.id,q.stage);
});
route('GET', '/api/reasons', () => {
  if (!fs.existsSync(path.join(db.ROOT,'config','reasons.json'))) throw notFound('Decision reasons are unavailable');
  return require('../config/reasons.json');
});
route('GET', '/api/orders/:id/lifecycle', (ctx, p) => lifecycle.order(ctx, visibleOrder(ctx, p.id).id));
route('GET', '/api/orders/:id/costs', (ctx, p) => {
  const order = visibleOrder(ctx, p.id);
  if (!domain.covers(ctx.user, 'inventory.cost.view', order)) throw forbidden();
  return costs.order(ctx, order.id);
});
route('GET', '/api/orders/:id/money', (ctx, p) => moneyFlow.order(ctx, visibleOrder(ctx, p.id)));

/* Freight for goods on their way to the plant: approved by the plant, deducted by Finance. */
route('GET', '/api/orders/:id/inbound-freight', (ctx, p, body, req, res, query) => inbound.suggest(ctx, visibleOrder(ctx, p.id), query));
route('POST', '/api/orders/:id/inbound-freight', (ctx, p, body) => inbound.approve(ctx, visibleOrder(ctx, p.id), body));
route('POST', '/api/finance/freight/:id/deduct', (ctx, p, body) => inbound.deduct(ctx, p.id, body));
route('POST', '/api/finance/freight/:id/cancel', (ctx, p) => inbound.cancel(ctx, p.id));

/* Finance: money on its own pages, away from the order steps. */
route('GET', '/api/finance/overview', (ctx, p, body, req, res, query) => finance.overview(ctx, query));
route('GET', '/api/finance/orders', (ctx, p, body, req, res, query) => ({ currency: fx.base(), rows: moneyFlow.list(ctx, query) }));
route('GET', '/api/finance/money', (ctx, p, body, req, res, query) => finance.money(ctx, query));
route('GET', '/api/finance/accounting', ctx => finance.accountingSummary(ctx));
route('GET', '/api/finance/accounting/:kind', (ctx, p, body, req, res, query) => accountingLists.list(ctx, p.kind, query));
route('GET', '/api/finance/accounting/:kind/history', (ctx, p) => accountingLists.history(ctx, p.kind));
route('GET', '/api/finance/payment-options', ctx => accountingLists.options(ctx));
route('POST', '/api/finance/payments', (ctx, p, body) => accounting.recordPayment(ctx, body));
route('PUT', '/api/finance/tags/:entity/:id', (ctx, p, body) => accountingLists.setTags(ctx, p.entity, p.id, body));
route('GET', '/api/finance/supplier-quotes', ctx => finance.supplierQuotes(ctx));
route('GET', '/api/finance/expense-options', ctx => accounting.expenseOptions(ctx));
route('GET', '/api/finance/expenses', (ctx, p, body, req, res, query) => accounting.expenses(ctx, query));
route('POST', '/api/finance/expenses', (ctx, p, body) => accounting.addExpense(ctx, body, visibleOrder));
route('POST', '/api/finance/expenses/:id/review', (ctx, p, body) => accounting.reviewExpense(ctx, p.id, body));
route('POST', '/api/finance/expenses/:id/receipt', (ctx, p, body, req, res, query) => documents.receipt(ctx, p.id, query.name, body), { raw: documents.MAX_BYTES + 1024 });
route('POST', '/api/finance/bill-hours', (ctx, p, body) => accounting.billHours(ctx, body));
route('GET', '/api/orders/:id/plant-options', (ctx, p) => plantOptions.forOrder(ctx, visibleOrder(ctx, p.id).id));
route('GET', '/api/orders/:id/requirements', (ctx, p) => planning.requirements(ctx, p.id));
route('POST', '/api/orders/:id/requisitions', (ctx, p, body) => planning.requisitions(ctx, p.id, body));
route('POST', '/api/orders/:id/stock-check', (ctx, p, body) => planning.stockCheck(ctx, p.id, body));
route('POST', '/api/orders/:id/budget/submit', (ctx, p, body) => budget.submit(ctx, p.id, body));
route('POST', '/api/orders/:id/budget/decide', (ctx, p, body) => budget.decide(ctx, p.id, body));
route('POST', '/api/orders/:id/signoff', (ctx, p, body) => signoffs.signoff(ctx, p.id, body));
route('POST', '/api/orders/:id/recipe-request/withdraw', (ctx, p, body) => domain.withdrawRecipeRequest(ctx, p.id, body));
route('POST', '/api/find-or-create/customer', (ctx, p, body) => names.findOrCreateCustomer(ctx, body));
route('POST', '/api/find-or-create/ingredient', (ctx, p, body) => recipes.findOrCreateIngredient(ctx, body));
route('POST', '/api/orders/:id/purchase-orders', (ctx, p, body) => budget.purchaseOrders(ctx, p.id, body));
route('GET', '/api/forecast/demand', (ctx, p, body, req, res, query) => {
  const production = rbac.scopes(ctx.user, 'production.work_orders.view');
  const org = rbac.scopes(ctx.user, 'finance.statements.view').has('org') || rbac.scopes(ctx.user, 'sales.sales_orders.view').has('org') || production.has('org');
  if (!org && !production.has('site') && !rbac.can(ctx.user, 'finance.statements.view')) throw forbidden();
  if (!org && query.site && Number(query.site) !== ctx.user.site_id) throw notFound();
  return forecast.demand(ctx, query);
});
route('GET', '/api/settings/currency', ctx => {
  if (!fx.settingsView) throw new ApiError(501, 'not_ready', 'Not available yet');
  return fx.settingsView(ctx);
});
route('POST', '/api/settings/currency', (ctx, p, body) => {
  rbac.require(ctx.user, 'finance.accounts.edit');
  if (!fx.saveSettings) throw new ApiError(501, 'not_ready', 'Not available yet');
  return db.tx(() => fx.saveSettings(ctx, body));
});
route('POST', '/api/recipes/versions/:id/:action', (ctx, p, body) => recipes.transition(ctx, p.id, p.action, body));
route('GET', '/api/recipes', ctx => recipes.view(ctx));
route('GET', '/api/recipes/customers', (ctx, p, body, req, res, query) => recipes.customers(ctx, query));
route('POST', '/api/recipes', (ctx, p, body) => recipes.save(ctx, body));
route('GET', '/api/trace/:id', (ctx, p) => {
  rbac.require(ctx.user, 'quality.traceability.view');
  const lot = db.get('SELECT site_id FROM lots WHERE id = ?', Number(p.id));
  if (!lot || !domain.covers(ctx.user, 'quality.traceability.view', lot)) throw notFound();
  return domain.trace(Number(p.id));
});

route('GET', '/api/admin/users', ctx => admin.userList(ctx));
route('POST', '/api/admin/users', (ctx, p, body) => admin.saveUser(ctx, null, body));
route('PATCH', '/api/admin/users/:id', (ctx, p, body) => admin.saveUser(ctx, p.id, body));
route('GET', '/api/admin/roles', ctx => admin.roleList(ctx));
route('POST', '/api/admin/roles', (ctx, p, body) => admin.saveRole(ctx, null, body));
route('PATCH', '/api/admin/roles/:id', (ctx, p, body) => admin.saveRole(ctx, p.id, body));
route('DELETE', '/api/admin/roles/:id', (ctx, p) => admin.deleteRole(ctx, p.id));

route('GET', '/api/integrations', ctx => integrations.overview(ctx.user));
route('POST', '/api/integrations', (ctx, p, body) => integrations.save(ctx, null, body));
route('PATCH', '/api/integrations/:id', (ctx, p, body) => integrations.save(ctx, p.id, body));
route('POST', '/api/integrations/:id/:command', (ctx, p) => integrations.command(ctx, p.id, p.command));
// Authenticated by HMAC signature instead of a session.
route('POST', '/api/hooks/:id', (ctx, p, body, req) => integrations.receive(p.id, req.headers, body), { open: true, raw: 1024 * 1024 });

/* ---------- request handling ---------- */

function serveStatic(req, res, url, session) {
  let file;
  let csp = CSP;
  if ((url.pathname === '/demo' || url.pathname.startsWith('/demo/')) && process.env.ERP_LEGACY_VIEW !== '1') throw notFound();
  if (url.pathname === '/demo') return send(res, 302, '', { location: '/demo/' });
  if (url.pathname.startsWith('/demo/')) {
    if (!session) return send(res, 302, '', { location: '/' });
    if (!DEMO.test(url.pathname)) throw notFound();
    file = path.join(db.ROOT, url.pathname.slice(6) || 'index.html');
    csp = DEMO_CSP;
  } else {
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!/^(index\.html|(js|css)\/[\w-]+\.(js|css)|img\/(people\/|vehicles\/)?[\w-]+\.(png|svg|jpg)|fonts\/[\w-]+\.woff2|vendor\/leaflet\/(leaflet\.(js|css)|images\/[\w-]+\.png))$/.test(rel)) throw notFound();
    file = path.join(WEB, rel);
  }
  if (!fs.existsSync(file)) throw notFound();
  send(res, 200, fs.readFileSync(file), { 'content-type': MIME[path.extname(file).slice(1)], 'content-security-policy': csp, 'cache-control': 'no-cache' });
}

async function handle(req, res) {
  const ctx = { ip: req.socket.remoteAddress };
  try {
    const url = new URL(req.url, 'http://localhost');
    const all = cookies(req);
    ctx.tabCookie = tabCookie(req, url);
    // A tab never falls back to another sign-in. Only a newly opened one may take over the latest, once.
    const adopt = ctx.tabCookie && !all[ctx.tabCookie] && req.headers['x-erp-new-tab'] === '1';
    ctx.token = all[ctx.tabCookie && !adopt ? ctx.tabCookie : 'erp_session'];
    const session = auth.sessionFor(ctx.token);
    if (adopt && session) res.setHeader('set-cookie', cookie(ctx.token, auth.SESSION_MAX / 1000, ctx.tabCookie));
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new ApiError(405, 'method', 'Method not allowed');
      return serveStatic(req, res, url, session);
    }

    const match = routes.find(r => r.method === req.method && r.regex.test(url.pathname));
    if (!match) throw notFound('Unknown endpoint');
    if (!match.open) {
      if (!session) throw new ApiError(401, 'signed_out', 'Please sign in');
      Object.assign(ctx, { user: session.user, csrf: session.csrf, sessionHash: session.hash });
      if (req.method !== 'GET' && req.headers['x-csrf-token'] !== session.csrf) throw new ApiError(403, 'csrf', 'Your session token is missing or stale. Reload the page.');
      if (session.user.must_change_password && !match.evenIfPasswordStale) throw new ApiError(403, 'password_change_required', 'Change your temporary password first');
    }

    let body = {};
    if (match.raw) body = await readBody(req, match.raw);
    else if (req.method !== 'GET' && req.method !== 'DELETE') {
      // Requiring JSON also blocks cross-site form posts to the sign-in endpoint.
      if (!String(req.headers['content-type']).startsWith('application/json')) throw new ApiError(415, 'content_type', 'Send application/json');
      const text = (await readBody(req, 512 * 1024)).toString('utf8');
      try { body = text ? JSON.parse(text) : {}; } catch { throw bad('Body is not valid JSON'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Body must be a JSON object');
    }

    const out = await match.handler(ctx, match.regex.exec(url.pathname).groups || {}, body, req, res, Object.fromEntries(url.searchParams));
    if (!res.writableEnded) json(res, req.method === 'POST' && url.pathname.startsWith('/api/r/') && !url.pathname.includes('/actions/') ? 201 : 200, { data: out });
  } catch (e) {
    if (res.writableEnded || res.destroyed) return;
    if (e instanceof ApiError) return json(res, e.status, { error: { code: e.code, message: e.message, details: e.details } });
    console.error(`[${nowIso()}] ${req.method} ${req.url}`, e);
    json(res, 500, { error: { code: 'server_error', message: 'Something went wrong on the server' } });
  }
}

const createServer = () => http.createServer((req, res) => { handle(req, res); });

module.exports = { createServer };
