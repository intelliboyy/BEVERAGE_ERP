'use strict';
// User and role administration, with guards against privilege escalation.
const db = require('./db');
const rbac = require('./rbac');
const auth = require('./auth');
const R = require('./resources');
const { bad, forbidden, notFound, conflict, audit } = require('./core');

const levelOf = userId => db.val('SELECT COALESCE(MIN(r.level), 99) FROM roles r JOIN user_roles u ON u.role_id = r.id WHERE u.user_id = ?', userId);

function userList(ctx) {
  rbac.require(ctx.user, 'admin.users.view');
  const roles = db.all('SELECT u.user_id, r.key FROM user_roles u JOIN roles r ON r.id = u.role_id');
  return db.all(`SELECT u.id, u.name, u.email, u.active, u.site_id, u.department_id, u.manager_id, s.name site, d.name department FROM users u
      LEFT JOIN sites s ON s.id = u.site_id LEFT JOIN departments d ON d.id = u.department_id ORDER BY u.name`)
    .map(u => ({
      ...u,
      roles: roles.filter(r => r.user_id === u.id).map(r => r.key),
      overrides: db.all('SELECT permission, effect, scope FROM user_overrides WHERE user_id = ?', u.id)
    }));
}

/** Nobody may hand out more authority than their own rank, or change their own access. */
function assertCanGrant(ctx, roleKeys) {
  return roleKeys.map(key => {
    const role = db.get('SELECT * FROM roles WHERE key = ?', key);
    if (!role) throw bad(`Unknown role ${key}`);
    if (role.level < ctx.user.level) throw forbidden(`You cannot assign the role "${role.name}", which outranks yours`);
    return role;
  });
}

function saveUser(ctx, id, body) {
  rbac.require(ctx.user, id ? 'admin.users.edit' : 'admin.users.create');
  const current = id ? db.get('SELECT * FROM users WHERE id = ?', Number(id)) : null;
  if (id && !current) throw notFound();
  const self = current?.id === ctx.user.id;
  if (current && !self && levelOf(current.id) < ctx.user.level) throw forbidden('You cannot change a user who outranks you');

  const name = String(body.name ?? current?.name ?? '').trim();
  const email = String(body.email ?? current?.email ?? '').trim().toLowerCase();
  if (!name || name.length > 120) throw bad('Name is required');
  if (!/^\S+@\S+\.\S+$/.test(email)) throw bad('A valid email is required');
  const row = { name, email };
  for (const k of ['site_id', 'department_id', 'manager_id']) if (body[k] !== undefined) row[k] = body[k] ? Number(body[k]) : null;
  if (body.active !== undefined) row.active = body.active === true || body.active === 1 || body.active === '1' ? 1 : 0;
  if (body.password) {
    auth.checkStrength(body.password);
    row.password_hash = auth.hashPassword(body.password);
    row.must_change_password = 1;
    row.locked_until = 0;
    row.failed_attempts = 0;
  } else if (!current) throw bad('Set a temporary password');

  const roles = body.roles === undefined ? null : [].concat(body.roles);
  if (self) {
    const mine = db.all('SELECT r.key FROM roles r JOIN user_roles u ON u.role_id = r.id WHERE u.user_id = ?', current.id).map(r => r.key);
    const changesAccess = (roles && [...roles].sort().join() !== mine.sort().join()) || body.overrides !== undefined && body.overrides.length ||
      ['site_id', 'department_id'].some(k => k in row && row[k] !== current[k]) || row.active === 0 || body.password;
    if (changesAccess) throw forbidden('You cannot change your own access. Ask another administrator.');
  }

  return db.tx(() => {
    let userId = current?.id;
    try {
      if (current) db.update('users', userId, row);
      else userId = db.insert('users', row);
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw conflict('A user with that email already exists');
      if (/FOREIGN KEY/.test(e.message)) throw bad('Unknown site, department or manager');
      throw e;
    }
    if (roles && !self) {
      const granted = assertCanGrant(ctx, roles);
      db.run('DELETE FROM user_roles WHERE user_id = ?', userId);
      for (const r of granted) db.run('INSERT INTO user_roles VALUES(?, ?)', userId, r.id);
    }
    if (body.overrides !== undefined && !self) {
      rbac.require(ctx.user, 'admin.roles.manage');
      db.run('DELETE FROM user_overrides WHERE user_id = ?', userId);
      for (const o of body.overrides) {
        checkPermission(o.permission);
        if (!['allow', 'deny'].includes(o.effect) || !rbac.SCOPES.includes(o.scope || 'org')) throw bad('Override needs effect allow or deny and a valid scope');
        if (o.effect === 'allow' && !holds(ctx.user, o.permission)) throw forbidden(`You cannot grant "${o.permission}" because you do not hold it`);
        db.run('INSERT INTO user_overrides VALUES(?, ?, ?, ?)', userId, o.permission, o.effect, o.scope || 'org');
      }
    }
    // Sessions end when access changes, so the new rules apply immediately.
    if (current && !self && (roles || body.password || row.active === 0 || body.overrides)) db.run('DELETE FROM sessions WHERE user_id = ?', userId);
    audit(ctx, current ? 'edit_user' : 'create_user', 'users', userId, { roles, overrides: body.overrides, active: row.active });
    return { id: userId };
  });
}

/* ---------- roles ---------- */

function catalog() {
  const modules = {};
  for (const r of Object.values(R)) (modules[r.module] ||= new Set()).add(r.perm.split('.')[1]);
  const extra = { finance: ['statements'], hr: ['salary'], procurement: ['goods_receipts'], inventory: ['cost'], quality: ['traceability'], admin: ['users', 'roles', 'audit', 'approvals'], integrations: ['connectors'], documents: ['files'], insights: ['visio'] };
  for (const [m, list] of Object.entries(extra)) for (const x of list) (modules[m] ||= new Set()).add(x);
  return Object.fromEntries(Object.entries(modules).map(([m, s]) => [m, [...s].sort()]));
}

const SPECIAL = ['clock', 'progress', 'control', 'release', 'raise', 'allocate', 'accept', 'endorse', 'material', 'spare', 'lab', 'quote', 'fulfil'];

function checkPermission(p) {
  const [m, r, a, extra] = String(p).split('.');
  const modules = catalog();
  const ok = !extra && a && (m === '*' || modules[m]) && (r === '*' || m === '*' || modules[m].includes(r)) && (a === '*' || rbac.ACTIONS.includes(a) || SPECIAL.includes(a));
  if (!ok) throw bad(`Unknown permission "${p}"`);
}

/** Does this user hold everything the pattern expands to? */
function holds(user, pattern) {
  if (!rbac.EXPLICIT.includes(pattern) && user.grants.some(g => g.permission === '*.*.*' && g.scope === 'org')) return true;
  return rbac.can(user, pattern);
}

function roleList(ctx) {
  rbac.require(ctx.user, 'admin.roles.view');
  return {
    modules: catalog(),
    actions: [...rbac.ACTIONS, ...SPECIAL],
    scopes: rbac.SCOPES,
    roles: db.all('SELECT * FROM roles ORDER BY level, name').map(r => ({
      ...r,
      approval_limit: r.approval_limit / 100,
      grants: db.all('SELECT permission, scope FROM role_permissions WHERE role_id = ? ORDER BY scope, permission', r.id)
    }))
  };
}

function saveRole(ctx, id, body) {
  rbac.require(ctx.user, 'admin.roles.manage');
  const current = id ? db.get('SELECT * FROM roles WHERE id = ?', Number(id)) : null;
  if (id && !current) throw notFound();
  if (current && (current.level < ctx.user.level || db.get('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ?', ctx.user.id, current.id))) {
    throw forbidden('You cannot change a role that you hold or that outranks you');
  }
  const key = current?.key ?? String(body.key || '').trim();
  if (!/^[a-z][a-z0-9_]{2,40}$/.test(key)) throw bad('Role key: lower-case letters, digits and underscores');
  const name = String(body.name || '').trim();
  const level = Number(body.level);
  if (!name) throw bad('Name is required');
  if (!Number.isInteger(level) || level < ctx.user.level || level > 9) throw bad(`Level must be between ${ctx.user.level} and 9`);
  const limit = Math.round(Number(body.approval_limit || 0) * 100);
  if (!(limit >= 0)) throw bad('Approval limit cannot be negative');
  if (limit > rbac.approvalLimit(ctx.user, 'procurement.purchase_orders.approve') && limit > (current?.approval_limit ?? 0)) throw forbidden('You cannot set an approval limit above your own');
  if (body.inherits) {
    const parent = db.get('SELECT * FROM roles WHERE key = ?', body.inherits);
    if (!parent || parent.key === key || parent.level < ctx.user.level) throw bad('That role cannot be inherited');
    // Inheriting a role hands out its permissions, so the same rule applies as for granting them.
    const seen = new Set([key]);
    for (let r = parent; r && !seen.has(r.key); r = r.inherits && db.get('SELECT * FROM roles WHERE key = ?', r.inherits)) {
      seen.add(r.key);
      const missing = db.all('SELECT permission FROM role_permissions WHERE role_id = ?', r.id).find(g => !holds(ctx.user, g.permission));
      if (missing) throw forbidden(`You cannot inherit "${r.name}" because you do not hold "${missing.permission}"`);
    }
  }
  // Grants the role already has may stay, even ones the editor does not hold (hiring belongs to HR alone).
  const had = new Set(current ? db.all('SELECT permission FROM role_permissions WHERE role_id = ?', current.id).map(g => g.permission) : []);
  const grants = body.grants || [];
  if (!Array.isArray(grants) || grants.length > 300) throw bad('Too many permissions');
  for (const g of grants) {
    checkPermission(g.permission);
    if (!rbac.SCOPES.includes(g.scope)) throw bad('Unknown scope');
    if (!had.has(g.permission) && !holds(ctx.user, g.permission)) throw forbidden(`You cannot grant "${g.permission}" because you do not hold it`);
  }
  return db.tx(() => {
    const row = { key, name, level, description: String(body.description || '').slice(0, 500), inherits: body.inherits || null, approval_limit: limit };
    let roleId = current?.id;
    try {
      if (current) db.update('roles', roleId, row);
      else roleId = db.insert('roles', row);
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw conflict('That role key already exists');
      throw e;
    }
    db.run('DELETE FROM role_permissions WHERE role_id = ?', roleId);
    for (const g of grants) db.run('INSERT OR IGNORE INTO role_permissions VALUES(?, ?, ?)', roleId, g.permission, g.scope);
    audit(ctx, current ? 'edit_role' : 'create_role', 'roles', roleId, { grants, level, limit: limit / 100 });
    return { id: roleId };
  });
}

function deleteRole(ctx, id) {
  rbac.require(ctx.user, 'admin.roles.manage');
  const role = db.get('SELECT * FROM roles WHERE id = ?', Number(id));
  if (!role) throw notFound();
  if (role.is_system) throw conflict('Built-in roles cannot be deleted');
  if (role.level < ctx.user.level) throw forbidden();
  if (db.get('SELECT 1 FROM user_roles WHERE role_id = ?', role.id)) throw conflict('Users still hold this role');
  if (db.get('SELECT 1 FROM roles WHERE inherits = ?', role.key)) throw conflict('Another role inherits from this one');
  db.run('DELETE FROM roles WHERE id = ?', role.id);
  audit(ctx, 'delete_role', 'roles', role.id, { key: role.key });
  return { id: role.id };
}

module.exports = { userList, saveUser, roleList, saveRole, deleteRole };
