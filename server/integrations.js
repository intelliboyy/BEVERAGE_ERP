'use strict';
// Integration hub: outbound events, scheduled pulls and signed inbound webhooks, with retries and logs.
// It talks to the rest of the ERP only through domain events and the records it maps into.
const crypto = require('node:crypto');
const dns = require('node:dns/promises');
const net = require('node:net');
const db = require('./db');
const rbac = require('./rbac');
const events = require('./events');
const taxEngine = require('./tax');
const { bad, notFound, conflict, ApiError, nowIso, today, addDays, audit, nextNumber } = require('./core');

const CATEGORIES = ['crm', 'hrms', 'accounting', 'payroll', 'inventory', 'payments', 'banking', 'analytics', 'other'];

/* ---------- credentials ---------- */

function seal(plain) {
  if (!plain) return null;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', db.secretKey(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map(b => b.toString('base64')).join('.');
}

function unseal(sealed) {
  if (!sealed) return null;
  const [iv, tag, data] = sealed.split('.').map(s => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', db.secretKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

/* ---------- mapping and transport ---------- */

const pick = (obj, path) => String(path).split('.').reduce((o, k) => (o != null && Object.hasOwn(o, k) ? o[k] : undefined), obj);

/** mapping is {targetField: "source.path"}. Without a mapping the data passes through. */
function transform(data, mapping) {
  const entries = Object.entries(mapping || {});
  if (!entries.length) return data;
  return Object.fromEntries(entries.map(([to, from]) => [to, pick(data, from) ?? null]));
}

const privateAddress = ip => {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || a >= 224;
  }
  const s = ip.toLowerCase();
  return s === '::1' || s === '::' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb') || s.startsWith('::ffff:');
};

/** Refuses URLs that would let the server be used to reach its own network. */
async function checkUrl(url) {
  const u = new URL(url);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http and https addresses are allowed');
  if (process.env.ERP_ALLOW_PRIVATE_INTEGRATIONS === '1') return u;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (addresses.some(a => privateAddress(a.address))) throw new Error('Private network addresses are blocked (set ERP_ALLOW_PRIVATE_INTEGRATIONS=1 to permit)');
  return u;
}

function headers(integration, body) {
  const h = { 'user-agent': 'erp-integration-hub/1.0', accept: 'application/json' };
  const secret = unseal(integration.secret_enc);
  if (integration.auth_type === 'bearer' && secret) h.authorization = `Bearer ${secret}`;
  if (integration.auth_type === 'api_key' && secret) h[(integration.auth_header || 'x-api-key').toLowerCase()] = secret;
  if (integration.auth_type === 'basic' && secret) h.authorization = `Basic ${Buffer.from(secret).toString('base64')}`;
  if (body) {
    h['content-type'] = 'application/json';
    const key = unseal(integration.signing_secret_enc);
    if (key) {
      const ts = String(Math.floor(Date.now() / 1000));
      h['x-erp-timestamp'] = ts;
      h['x-erp-signature'] = sign(key, ts, body);
    }
  }
  return h;
}

const sign = (secret, timestamp, body) => 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');

async function call(integration, url, { method = 'GET', body, idempotencyKey } = {}) {
  await checkUrl(url);
  const h = headers(integration, body);
  if (idempotencyKey) h['idempotency-key'] = idempotencyKey;
  const res = await fetch(url, { method, headers: h, body, redirect: 'manual', signal: AbortSignal.timeout(10000) });
  const text = (await res.text()).slice(0, 1_000_000);
  return { status: res.status, ok: res.ok, text };
}

function log(integrationId, direction, event, status, httpStatus, message) {
  db.insert('integration_logs', { integration_id: integrationId, at: nowIso(), direction, event, status, http_status: httpStatus, message: message ? String(message).slice(0, 500) : null });
}

/* ---------- background jobs ---------- */

function enqueue(type, payload, maxAttempts = 5) {
  return db.insert('jobs', { type, payload: JSON.stringify(payload), run_at: Date.now(), max_attempts: maxAttempts });
}

/** Payload for an event is snapshotted when it happens, then delivered asynchronously. */
function snapshot(event, data) {
  const table = event.split('.')[0];
  if (data.id && /^[a-z_]+$/.test(table)) {
    const row = db.get(`SELECT * FROM ${table} WHERE id = ?`, data.id);
    if (row) {
      const out = { ...row };
      for (const k of ['subtotal', 'tax', 'total', 'paid', 'cgst', 'sgst', 'igst', 'credit_limit', 'received_value', 'unit_cost', 'amount']) if (k in out) out[k] /= 100;
      return out;
    }
  }
  return data;
}

events.on((event, data) => {
  for (const i of db.all('SELECT * FROM integrations WHERE active = 1')) {
    if (!i.base_url || !i.events.split(',').map(s => s.trim()).includes(event)) continue;
    const id = crypto.randomUUID();
    enqueue('deliver', { integration: i.id, event, id, data: snapshot(event, data) });
  }
});

const HANDLERS = {
  async deliver({ integration, event, id, data }) {
    const i = db.get('SELECT * FROM integrations WHERE id = ?', integration);
    if (!i || !i.active) return;
    const body = JSON.stringify({ id, event, data: transform(data, JSON.parse(i.mapping)[event]) });
    let res;
    try {
      res = await call(i, i.base_url, { method: 'POST', body, idempotencyKey: id });
    } catch (e) {
      log(i.id, 'outbound', event, 'failed', null, e.message);
      throw e;
    }
    log(i.id, 'outbound', event, res.ok ? 'ok' : 'failed', res.status, res.ok ? null : res.text);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  },

  /** Pulls a JSON array of customers (CRM sync). Records are matched on their external id. */
  async pull({ integration }) {
    const i = db.get('SELECT * FROM integrations WHERE id = ?', integration);
    if (!i || !i.active) return;
    let res;
    try {
      const url = new URL(i.pull_path || '', i.base_url);
      // The stored credential belongs to the configured host and is never sent elsewhere.
      if (url.origin !== new URL(i.base_url).origin) throw new Error('The pull path must stay on the endpoint host');
      res = await call(i, url.href);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = JSON.parse(res.text);
      const items = Array.isArray(body) ? body : body.data;
      if (!Array.isArray(items)) throw new Error('Expected a JSON array, or {data: [...]}');
      const map = JSON.parse(i.mapping).customer;
      let added = 0;
      let changed = 0;
      let skipped = 0;
      db.tx(() => {
        for (const raw of items.slice(0, 5000)) {
          const c = transform(raw, map);
          if (!c?.external_id || !c.name) { skipped++; continue; }
          const ref = `${i.id}:${c.external_id}`;
          const row = {};
          for (const k of ['name', 'city', 'state', 'country', 'email', 'phone', 'gstin']) if (c[k] != null) row[k] = String(c[k]).slice(0, 250);
          const existing = db.get('SELECT id, version FROM customers WHERE external_ref = ?', ref);
          if (existing) { db.update('customers', existing.id, { ...row, version: existing.version + 1 }); changed++; }
          else { db.insert('customers', { ...row, external_ref: ref }); added++; }
        }
      });
      db.update('integrations', i.id, { last_sync_at: nowIso() });
      log(i.id, 'pull', 'customers', 'ok', res.status, `${added} added, ${changed} updated, ${skipped} skipped`);
    } catch (e) {
      log(i.id, 'pull', 'customers', 'failed', res?.status, e.message);
      throw e;
    }
  }
};

let working = false;
/** Runs due jobs. Failures retry with exponential backoff, then stay as 'failed' for manual retry. */
async function work(limit = 20) {
  if (working) return 0;
  working = true;
  try {
    const due = db.all("SELECT * FROM jobs WHERE status = 'queued' AND run_at <= ? ORDER BY id LIMIT ?", Date.now(), limit);
    for (const job of due) {
      db.update('jobs', job.id, { status: 'running', attempts: job.attempts + 1 });
      try {
        await HANDLERS[job.type](JSON.parse(job.payload));
        db.update('jobs', job.id, { status: 'done', last_error: null });
      } catch (e) {
        const attempts = job.attempts + 1;
        db.update('jobs', job.id, attempts >= job.max_attempts
          ? { status: 'failed', last_error: e.message }
          : { status: 'queued', last_error: e.message, run_at: Date.now() + 2 ** attempts * 15000 });
      }
    }
    return due.length;
  } finally {
    working = false;
  }
}

/** Jobs interrupted by a restart are put back in the queue. */
const recover = () => db.run("UPDATE jobs SET status = 'queued' WHERE status = 'running'");

/* ---------- inbound ---------- */

/**
 * Signed webhook from an external system. Headers: x-erp-timestamp, x-erp-signature, idempotency-key.
 * Body: {event: 'customer.upsert' | 'sales_order.create', data: {...}}
 */
function receive(integrationId, headersIn, raw) {
  const i = db.get('SELECT * FROM integrations WHERE id = ? AND active = 1', Number(integrationId));
  const secret = i && unseal(i.signing_secret_enc);
  const ts = String(headersIn['x-erp-timestamp'] || '');
  const given = Buffer.from(String(headersIn['x-erp-signature'] || ''));
  const expected = Buffer.from(secret ? sign(secret, ts, raw) : '');
  if (!secret || Math.abs(Date.now() / 1000 - Number(ts)) > 300 || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new ApiError(401, 'bad_signature', 'Signature check failed');
  }
  const key = String(headersIn['idempotency-key'] || '').slice(0, 200);
  if (!key) throw bad('An idempotency-key header is required');
  const prior = db.get('SELECT result FROM inbound_events WHERE integration_id = ? AND key = ?', i.id, key);
  if (prior) return { ...JSON.parse(prior.result), duplicate: true };

  let payload;
  try { payload = JSON.parse(raw); } catch { throw bad('Body must be JSON'); }
  const mapping = JSON.parse(i.mapping);
  try {
    const result = db.tx(() => {
      const out = apply(i, payload.event, transform(payload.data || {}, mapping[payload.event]));
      db.insert('inbound_events', { integration_id: i.id, key, at: nowIso(), result: JSON.stringify(out) });
      return out;
    });
    log(i.id, 'inbound', payload.event, 'ok', 200, JSON.stringify(result));
    return result;
  } catch (e) {
    log(i.id, 'inbound', payload.event, 'failed', e.status || 500, e.message);
    throw e;
  }
}

function apply(i, event, d) {
  if (event === 'customer.upsert') {
    if (!d.external_id || !d.name) throw bad('external_id and name are required');
    const ref = `${i.id}:${d.external_id}`;
    const row = {};
    for (const k of ['name', 'city', 'state', 'country', 'email', 'phone', 'gstin']) if (d[k] != null) row[k] = String(d[k]).slice(0, 250);
    const existing = db.get('SELECT id, version FROM customers WHERE external_ref = ?', ref);
    if (existing) db.update('customers', existing.id, { ...row, version: existing.version + 1 });
    const id = existing?.id ?? db.insert('customers', { ...row, external_ref: ref });
    return { type: 'customer', id };
  }
  if (event === 'sales_order.create') {
    const customer = db.get('SELECT id FROM customers WHERE external_ref = ?', `${i.id}:${d.customer_external_id}`);
    const site = db.get('SELECT id FROM sites WHERE code = ?', d.site_code);
    if (!customer || !site || !Array.isArray(d.lines) || !d.lines.length || d.lines.length > 200) throw bad('Known customer_external_id, site_code and lines are required');
    if (d.external_ref && db.get('SELECT 1 FROM sales_orders WHERE external_ref = ?', `${i.id}:${d.external_ref}`)) throw conflict('That order was already received');
    const lines = d.lines.map(l => {
      const item = db.get("SELECT * FROM items WHERE code = ? AND kind = 'finished'", l.item_code);
      if (!item || !(Number(l.qty) > 0)) throw bad(`Bad order line: ${l.item_code}`);
      const amount = Math.round(Number(l.qty) * item.price);
      return { item_id: item.id, qty: Number(l.qty), unit_price: item.price, gst_rate: item.gst_rate, excise_rate: item.excise_rate, kind: item.kind, category: item.category, amount };
    });
    const seller = db.get('SELECT * FROM sites WHERE id = ?', site.id);
    const buyer = db.get('SELECT * FROM customers WHERE id = ?', customer.id);
    const result = taxEngine.compute({ seller, buyer, lines, date: today() });
    const subtotal = result.subtotal;
    const tax = result.tax;
    const number = nextNumber('SO');
    // Arrives as a draft: a person confirms it, so credit checks still apply.
    const id = db.insert('sales_orders', {
      number, customer_id: customer.id, site_id: site.id, date: today(), due_date: addDays(today(), 3), subtotal, tax, total: result.total,
      source: i.name, external_ref: d.external_ref ? `${i.id}:${d.external_ref}` : null
    });
    const columns = new Set(db.all("PRAGMA table_info(so_lines)").map(c => c.name));
    for (const line of result.lines) {
      const row = Object.fromEntries(Object.entries(line).filter(([key]) => columns.has(key)));
      db.insert('so_lines', { ...row, parent_id: id });
    }
    return { type: 'sales_order', id, number };
  }
  throw bad('Unsupported event');
}

/* ---------- administration ---------- */

const publicView = i => {
  const { secret_enc, signing_secret_enc, ...rest } = i;
  return { ...rest, mapping: JSON.parse(i.mapping), has_secret: !!secret_enc, has_signing_secret: !!signing_secret_enc };
};

function overview(user) {
  rbac.require(user, 'integrations.connectors.view');
  return {
    categories: CATEGORIES,
    events: events.EVENTS,
    items: db.all('SELECT * FROM integrations ORDER BY name').map(i => ({
      ...publicView(i),
      health: db.get("SELECT SUM(status='ok') ok, SUM(status='failed') failed FROM (SELECT status FROM integration_logs WHERE integration_id = ? ORDER BY id DESC LIMIT 50)", i.id),
      queued: db.val("SELECT COUNT(*) FROM jobs WHERE status IN('queued','running') AND json_extract(payload, '$.integration') = ?", i.id),
      failed_jobs: db.val("SELECT COUNT(*) FROM jobs WHERE status = 'failed' AND json_extract(payload, '$.integration') = ?", i.id)
    })),
    logs: db.all('SELECT l.*, i.name integration FROM integration_logs l JOIN integrations i ON i.id = l.integration_id ORDER BY l.id DESC LIMIT 100')
  };
}

function save(ctx, id, body) {
  rbac.require(ctx.user, 'integrations.connectors.manage');
  const current = id ? db.get('SELECT * FROM integrations WHERE id = ?', Number(id)) : null;
  if (id && !current) throw notFound();
  if (current && Number(body.version) !== current.version) throw conflict('Someone else changed this connector');
  const name = String(body.name || '').trim();
  if (!name || name.length > 100) throw bad('Name is required');
  if (!CATEGORIES.includes(body.category)) throw bad('Choose a category');
  if (!['none', 'bearer', 'api_key', 'basic'].includes(body.auth_type || 'none')) throw bad('Unknown authentication type');
  if (body.base_url) {
    try { if (!['http:', 'https:'].includes(new URL(body.base_url).protocol)) throw 0; } catch { throw bad('Base URL must be a full http or https address'); }
  }
  if (body.auth_header && !/^[A-Za-z0-9-]{1,60}$/.test(body.auth_header)) throw bad('Header name has invalid characters');
  const wanted = [].concat(body.events || []).flatMap(e => String(e).split(',')).map(s => s.trim()).filter(Boolean);
  if (wanted.some(e => !events.EVENTS.includes(e))) throw bad('Unknown event');
  let mapping = body.mapping || {};
  if (typeof mapping === 'string') try { mapping = JSON.parse(mapping || '{}'); } catch { throw bad('Field mapping must be valid JSON'); }
  if (typeof mapping !== 'object' || Array.isArray(mapping)) throw bad('Field mapping must be a JSON object');

  const row = {
    name, category: body.category, base_url: body.base_url || null, auth_type: body.auth_type || 'none', auth_header: body.auth_header || null,
    events: wanted.join(','), mapping: JSON.stringify(mapping), pull_path: body.pull_path || null, active: body.active ? 1 : 0
  };
  // A blank secret keeps the stored one. Changing the destination requires entering it again.
  if (current && current.secret_enc && !body.secret && row.base_url !== current.base_url) row.secret_enc = null;
  if (body.secret) row.secret_enc = seal(String(body.secret));
  if (body.signing_secret) {
    if (String(body.signing_secret).length < 16) throw bad('Signing secret needs at least 16 characters');
    row.signing_secret_enc = seal(String(body.signing_secret));
  }
  return db.tx(() => {
    const saved = current ? current.id : db.insert('integrations', row);
    if (current) db.update('integrations', saved, { ...row, version: current.version + 1 });
    audit(ctx, current ? 'edit' : 'create', 'integrations', saved);
    return { id: saved };
  });
}

function command(ctx, id, cmd) {
  rbac.require(ctx.user, 'integrations.connectors.manage');
  const i = db.get('SELECT * FROM integrations WHERE id = ?', Number(id));
  if (!i) throw notFound();
  if (cmd === 'retry') {
    db.run("UPDATE jobs SET status = 'queued', attempts = 0, run_at = ? WHERE status = 'failed' AND json_extract(payload, '$.integration') = ?", Date.now(), i.id);
  } else if (cmd === 'sync') {
    if (!i.active || !i.base_url) throw conflict('Activate the connector and set its base URL first');
    enqueue('pull', { integration: i.id }, 3);
  } else if (cmd === 'test') {
    if (!i.active || !i.base_url) throw conflict('Activate the connector and set its base URL first');
    enqueue('deliver', { integration: i.id, event: 'connector.test', id: crypto.randomUUID(), data: { message: 'Test from the ERP' } }, 1);
  } else if (cmd === 'delete') {
    db.run('DELETE FROM integrations WHERE id = ?', i.id);
  } else throw bad('Unknown command');
  audit(ctx, cmd, 'integrations', i.id);
  setImmediate(() => work().catch(() => {}));
  return { ok: true };
}

module.exports = { overview, save, command, receive, work, recover, enqueue, sign, seal, unseal, transform, checkUrl };
