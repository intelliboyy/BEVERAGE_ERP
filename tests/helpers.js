'use strict';
// Boots a seeded server on a random port with a throwaway database.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PASSWORD = 'Test-Password-123';

async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-test-'));
  process.env.ERP_DATA_DIR = dir;
  const db = require('../server/db');
  require('../server/seed').seed({ password: PASSWORD });
  const server = require('../server/app').createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function signIn(name, password = PASSWORD) {
    const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: name.includes('@') ? name : `${name}@visio.internal`, password }) });
    const json = await res.json();
    if (!res.ok) return { status: res.status };
    const headers = { cookie: res.headers.get('set-cookie').split(';')[0], 'x-csrf-token': json.data.csrf };
    const call = async (method, url, body, extra = {}) => {
      const raw = Buffer.isBuffer(body);
      const r = await fetch(base + url, { method, redirect: 'manual', headers: { ...headers, ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...extra }, body: body ? (raw ? body : JSON.stringify(body)) : undefined });
      const buffer = Buffer.from(await r.arrayBuffer());
      let parsed = null;
      if (r.headers.get('content-type')?.startsWith('application/json')) parsed = JSON.parse(buffer);
      return { status: r.status, data: parsed?.data, error: parsed?.error, buffer, headers: r.headers };
    };
    return {
      status: res.status,
      headers,
      get: (url, extra) => call('GET', url, null, extra),
      post: (url, body = {}, extra) => call('POST', url, body, extra),
      patch: (url, body) => call('PATCH', url, body),
      del: url => call('DELETE', url),
      /** Runs a workflow action using the record's current version. */
      async act(key, id, action, input = {}) {
        const current = await call('GET', `/api/r/${key}/${id}`);
        return call('POST', `/api/r/${key}/${id}/actions/${action}`, { version: current.data?.record.version, input });
      }
    };
  }

  const stop = () => {
    server.close();
    server.closeAllConnections();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { base, db, signIn, stop };
}

/** Takes an order through the steps that need a person: the plant counts and each owner signs where there is no real work. */
function clearOrder(id) {
  const db = require('../server/db');
  const rbac = require('../server/rbac');
  const as = (stage, so) => {
    const login = stage === 'budget' ? 'finance' : ['incoming', 'laboratory'].includes(stage) ? 'quality' : 'plant';
    const row = db.get('SELECT * FROM users WHERE email = ?', `${login}@visio.internal`);
    // The plant manager of whichever plant the order is at.
    return { user: rbac.load(login === 'plant' ? { ...row, site_id: so.site_id } : row), ip: 'test' };
  };
  require('../server/signoff').clear(id, as);
}

/** Takes freight for an order through the screens' routes: one person estimates and forwards, Finance approves. Returns the estimate. */
async function approveFreight(planner, finance, orderId, input = {}) {
  const ok = r => { if (r.status >= 300) throw new Error('freight: ' + r.error?.message); return r.data; };
  const { id } = ok(await planner.post(`/api/orders/${orderId}/freight/estimate`, input));
  ok(await planner.post(`/api/freight/${id}/forward`, { note: 'Load checked' }));
  return ok(await finance.post(`/api/freight/${id}/decide`, { decision: 'approved', note: 'Cost agrees with the distance' }));
}

module.exports = { start, clearOrder, approveFreight, PASSWORD };
