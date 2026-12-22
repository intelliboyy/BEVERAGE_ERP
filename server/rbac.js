'use strict';
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const { forbidden } = require('./core');

const SCOPES = ['org', 'site', 'department', 'team', 'self'];
const ACTIONS = ['view', 'create', 'edit', 'delete', 'approve', 'export', 'manage'];

/** Loads built-in roles from config/roles.json. With overwrite=false, existing roles are left as edited. */
function syncRoles({ overwrite = false } = {}) {
  const file = path.join(db.ROOT, 'config', 'roles.json');
  const { roles } = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.tx(() => {
    for (const r of roles) {
      const existing = db.get('SELECT id FROM roles WHERE key = ?', r.key);
      if (existing && !overwrite) continue;
      const row = { key: r.key, name: r.name, level: r.level, description: r.description, inherits: r.inherits || null, approval_limit: r.approvalLimit * 100, is_system: 1 };
      const id = existing ? existing.id : db.insert('roles', row);
      if (existing) db.update('roles', id, row);
      db.run('DELETE FROM role_permissions WHERE role_id = ?', id);
      for (const g of r.grants) {
        for (const p of g.permissions) db.run('INSERT OR IGNORE INTO role_permissions VALUES(?, ?, ?)', id, p, g.scope);
      }
    }
    // Merge the Visio defaults into databases created before the permission
    // existed. The marker makes this a one-time migration: later restarts
    // must preserve an administrator's deliberate revocation.
    const migration = 'migration:visio_default_grant';
    if (!db.get('SELECT 1 FROM sequences WHERE key = ?', migration)) {
      for (const key of ['managing_director', 'finance_head']) {
        const role = db.get('SELECT id FROM roles WHERE key = ?', key);
        if (role) db.run('INSERT OR IGNORE INTO role_permissions VALUES(?, ?, ?)', role.id, 'insights.visio.ask', 'org');
      }
      db.run('INSERT INTO sequences(key, value) VALUES(?, 1)', migration);
    }
    const lifecycle = 'migration:order_role_grants';
    if (!db.get('SELECT 1 FROM sequences WHERE key = ?', lifecycle)) {
      for (const r of roles) {
        for (const grant of r.grants) {
          for (const permission of grant.permissions.filter(p => p.startsWith('production.recipes.') || p.startsWith('finance.bills.'))) {
            db.run('INSERT OR IGNORE INTO role_permissions SELECT id, ?, ? FROM roles WHERE key = ?', permission, grant.scope, r.key);
          }
        }
      }
      db.run('INSERT INTO sequences VALUES(?, 1)', lifecycle);
    }
    // Estimates are part of Finance's Accounting pages: merged once, so a later revocation stays.
    const estimates = 'migration:finance_estimates';
    if (!db.get('SELECT 1 FROM sequences WHERE key = ?', estimates)) {
      for (const action of ['view', 'create', 'edit', 'export']) db.run("INSERT OR IGNORE INTO role_permissions SELECT id, ?, 'org' FROM roles WHERE key = 'finance_head'", `sales.quotations.${action}`);
      db.run('INSERT INTO sequences VALUES(?, 1)', estimates);
    }
    // Plant ordering, quoting, bills and fulfilment: merged once, so a later revocation stays.
    const v2 = 'migration:v2_role_grants';
    if (!db.get('SELECT 1 FROM sequences WHERE key = ?', v2)) {
      const added = ['procurement.purchase_orders.order', 'sales.sales_orders.fulfil', 'operations.requests.quote', 'finance.bills.view', 'finance.bills.create', 'operations.requests.view'];
      for (const r of roles) {
        for (const grant of r.grants) {
          for (const permission of grant.permissions.filter(p => added.includes(p))) {
            db.run('INSERT OR IGNORE INTO role_permissions SELECT id, ?, ? FROM roles WHERE key = ?', permission, grant.scope, r.key);
          }
        }
      }
      db.run('INSERT INTO sequences VALUES(?, 1)', v2);
    }
    // Quality writes the recipe an order asked for, and reads the orders it must sign.
    const v3 = 'migration:v3_role_grants';
    if (!db.get('SELECT 1 FROM sequences WHERE key = ?', v3)) {
      const added = ['production.recipes.create', 'production.recipes.edit', 'quality.orders.view'];
      for (const r of roles) {
        for (const grant of r.grants) {
          for (const permission of grant.permissions.filter(p => added.includes(p))) {
            db.run('INSERT OR IGNORE INTO role_permissions SELECT id, ?, ? FROM roles WHERE key = ?', permission, grant.scope, r.key);
          }
        }
      }
      db.run('INSERT INTO sequences VALUES(?, 1)', v3);
    }
  });
}

function matches(pattern, permission) {
  const a = pattern.split('.');
  const b = permission.split('.');
  return a.length === 3 && b.length === 3 && a.every((seg, i) => seg === '*' || seg === b[i]);
}

/** Collects a user's grants (own roles plus inherited ones) and per-user overrides. */
function load(user) {
  const roles = db.all('SELECT r.* FROM roles r JOIN user_roles u ON u.role_id = r.id WHERE u.user_id = ?', user.id);
  const seen = new Set(roles.map(r => r.key));
  for (let i = 0; i < roles.length; i++) {
    const parent = roles[i].inherits;
    if (parent && !seen.has(parent)) {
      seen.add(parent);
      const p = db.get('SELECT * FROM roles WHERE key = ?', parent);
      if (p) roles.push(p);
    }
  }
  const grants = roles.flatMap(r =>
    db.all('SELECT permission, scope FROM role_permissions WHERE role_id = ?', r.id).map(g => ({ ...g, limit: r.approval_limit }))
  );
  const overrides = db.all('SELECT permission, effect, scope FROM user_overrides WHERE user_id = ?', user.id);
  // One manager for every plant: what the role allows at its own plant, this user may do at all of them.
  const all_sites = Boolean(db.val('SELECT all_sites FROM users WHERE id = ?', user.id));
  if (all_sites) grants.push(...grants.filter(g => g.scope === 'site').map(g => ({ ...g, scope: 'org' })));
  return {
    ...user,
    all_sites,
    roles: roles.map(r => ({ key: r.key, name: r.name, level: r.level })),
    level: Math.min(99, ...roles.map(r => r.level)),
    grants,
    overrides
  };
}

/* Held only when named exactly: a wildcard such as the Managing Director's *.*.* does not include it. */
const EXPLICIT = ['hr.employees.create', 'insights.visio.ask', 'production.recipes.approve'];
const covered = (pattern, permission) => (EXPLICIT.includes(permission) ? pattern === permission : matches(pattern, permission));

/** Set of data scopes in which the user holds a permission. Empty means not allowed. Deny always wins. */
function scopes(user, permission) {
  if (user.overrides.some(o => o.effect === 'deny' && matches(o.permission, permission))) return new Set();
  const out = new Set(user.grants.filter(g => covered(g.permission, permission)).map(g => g.scope));
  for (const o of user.overrides) if (o.effect === 'allow' && covered(o.permission, permission)) out.add(o.scope);
  return out;
}

/** Whether a plant is one this user looks after. */
const atSite = (user, siteId) => user.all_sites || siteId === user.site_id;

const can = (user, permission) => scopes(user, permission).size > 0;

function require_(user, permission) {
  if (!can(user, permission)) throw forbidden();
}

/** For figures of the whole company: a permission limited to one plant is not enough. */
const canOrg = (user, permission) => scopes(user, permission).has('org');
function requireOrg(user, permission) {
  if (!canOrg(user, permission)) throw forbidden();
}

/** Largest amount (paise) the user may approve for a permission. */
function approvalLimit(user, permission) {
  return Math.max(0, ...user.grants.filter(g => matches(g.permission, permission)).map(g => g.limit));
}

/**
 * SQL condition restricting alias `t` to the records the user may act on.
 * `shape` says how a resource maps to scopes; a scope the resource cannot express grants nothing.
 */
function scopeWhere(user, permission, shape = {}) {
  const have = scopes(user, permission);
  if (!have.size) return { sql: '0', params: [] };
  if (have.has('org') || shape.shared) return { sql: '1', params: [] };
  const parts = [];
  const params = [];
  if (have.has('site') && shape.site && user.site_id) {
    parts.push(`${shape.site} = ?`);
    params.push(user.site_id);
  }
  if (have.has('department') && shape.department && user.department_id) {
    parts.push(`${shape.department} = ?`);
    params.push(user.department_id);
  }
  if (have.has('team') && shape.owner) {
    parts.push(`(${shape.owner} = ? OR ${shape.owner} IN (SELECT id FROM users WHERE manager_id = ?))`);
    params.push(user.id, user.id);
  }
  if (have.has('self') && shape.owner) {
    parts.push(`${shape.owner} = ?`);
    params.push(user.id);
  }
  return parts.length ? { sql: `(${parts.join(' OR ')})`, params } : { sql: '0', params: [] };
}

module.exports = { SCOPES, ACTIONS, EXPLICIT, syncRoles, load, matches, scopes, can, atSite, require: require_, approvalLimit, scopeWhere, canOrg, requireOrg };
