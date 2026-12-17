'use strict';
// Generic record engine: permission and scope checks, validation, search, pagination,
// optimistic concurrency, audit and workflow actions.
const db = require('./db');
const rbac = require('./rbac');
const R = require('./resources');
const events = require('./events');
const domain = require('./domain');
const { bad, forbidden, notFound, conflict, audit, nextNumber } = require('./core');

function resource(key) {
  const res = R[key];
  if (!Object.hasOwn(R, key) || !res) throw notFound('Unknown record type');
  return res;
}

const hidden = (user, f) => f.secret && !rbac.can(user, f.secret);
const visibleFields = (user, res) => res.fields.filter(f => !hidden(user, f));

/** WHERE clause for the rows of a resource the user may act on. */
function scoped(user, res, action) {
  const w = rbac.scopeWhere(user, `${res.perm}.${action}`, res.shape);
  if (res.where) w.sql = `(${w.sql}) AND ${res.where(user)}`;
  return w;
}

/** Whether a record can be picked in a reference field, and under which condition. */
function lookupWhere(user, key) {
  if (key === 'people') {
    // Colleagues for assignment: everyone for org-wide users, otherwise the same site.
    if (user.grants.some(g => g.scope === 'org')) return { sql: '1', params: [] };
    return { sql: '(t.site_id = ? OR t.id = ?)', params: [user.site_id, user.id] };
  }
  const res = resource(key);
  if (res.lookup === true) return { sql: '1', params: [] };
  const own = scoped(user, res, 'view');
  if (own.sql !== '0') return own;
  if (Array.isArray(res.lookup) && res.lookup.some(p => rbac.can(user, p))) return { sql: '1', params: [] };
  // A user who may file their own leave or attendance can pick their own employee record.
  if (key === 'employees') return { sql: 't.user_id = ?', params: [user.id] };
  return { sql: '0', params: [] };
}

const tableOf = key => (key === 'people' ? 'users' : resource(key).table);
const titleOf = key => (key === 'people' ? 'name' : resource(key).title);

function lookup(user, key, q = '') {
  const w = lookupWhere(user, key);
  const title = titleOf(key);
  return db.all(
    `SELECT t.id, t.${title} AS label FROM ${tableOf(key)} t WHERE ${w.sql} AND CAST(t.${title} AS TEXT) LIKE ? ${key === 'people' ? 'AND t.active = 1' : ''} ORDER BY t.${title} LIMIT 500`,
    ...w.params, `%${q}%`
  );
}

function coerce(f, value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') {
    if (f.required) throw bad(`${f.label} is required`, { field: f.name });
    return null;
  }
  const fail = why => { throw bad(`${f.label} ${why}`, { field: f.name }); };
  if (['number', 'money', 'ref'].includes(f.type)) {
    const n = Number(value);
    if (typeof value === 'boolean' || !Number.isFinite(n) || Math.abs(n) > 1e13) fail('must be a number');
    if (f.type === 'ref' && !Number.isInteger(n)) fail('is not a valid choice');
    if (f.integer && !Number.isInteger(n)) fail('must be a whole number');
    if (f.positive && !(n > 0)) fail('must be above zero');
    if (f.min != null && n < f.min) fail(`cannot be below ${f.min}`);
    if (f.max != null && n > f.max) fail(`cannot be above ${f.max}`);
    return f.type === 'money' ? Math.round(n * 100) : n;
  }
  if (f.type === 'bool') return value === true || value === 1 || value === '1' || value === 'true' ? 1 : 0;
  if (typeof value !== 'string') fail('must be text');
  const s = value.trim();
  if (s.length > (f.type === 'textarea' ? 4000 : 250)) fail('is too long');
  if (f.type === 'select' && !f.options.includes(s)) fail('is not a valid choice');
  if (f.type === 'date' && !(/^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s))) fail('must be a date');
  if (f.type === 'month' && !/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) fail('must look like 2026-12');
  if (f.type === 'time' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) fail('must look like 09:30');
  if (f.type === 'email' && !/^\S+@\S+\.\S+$/.test(s)) fail('must be an email address');
  return s;
}

function checkRef(user, f, id) {
  if (id == null) return;
  const w = lookupWhere(user, f.to);
  if (!db.get(`SELECT 1 FROM ${tableOf(f.to)} t WHERE t.id = ? AND ${w.sql}`, id, ...w.params)) {
    throw bad(`${f.label}: that record does not exist or is outside your access`, { field: f.name });
  }
}

function read(user, fields, body, partial) {
  const data = {};
  for (const f of fields) {
    if (f.readonly || hidden(user, f)) continue;
    let v = coerce(f, body[f.name]);
    if (v === undefined && !partial) {
      v = typeof f.default === 'function' ? f.default() : f.default;
      if (v === undefined && f.from) v = user[f.from] ?? undefined;
      if (v === undefined && f.required) throw bad(`${f.label} is required`, { field: f.name });
    }
    if (v === undefined) continue;
    if (f.type === 'ref') checkRef(user, f, v);
    data[f.name] = v;
  }
  return data;
}

function readLines(user, res, body) {
  if (!res.lines || body.lines === undefined) return undefined;
  if (!Array.isArray(body.lines) || body.lines.length > 200) throw bad('Lines must be a list of at most 200 rows');
  return body.lines.map(l => {
    const row = read(user, res.lines.fields, l || {}, false);
    for (const f of res.lines.fields) row[f.name] ??= null;
    return row;
  });
}

/** Converts stored paise to rupees and adds readable labels for references. */
function present(user, fields, row, labels) {
  const out = { id: row.id };
  if (row.version != null) out.version = row.version;
  for (const f of fields) {
    if (hidden(user, f)) continue;
    let v = row[f.name];
    if (f.type === 'money' && v != null) v /= 100;
    out[f.name] = v;
    if (f.type === 'ref' && v != null) {
      const cache = `${f.to}:${v}`;
      if (!labels.has(cache)) labels.set(cache, db.val(`SELECT ${titleOf(f.to)} FROM ${tableOf(f.to)} WHERE id = ?`, v));
      (out._labels ||= {})[f.name] = labels.get(cache);
    }
  }
  return out;
}

function computedColumns(user, res) {
  return Object.entries(res.computed || {}).map(([name, c]) => {
    const lots = rbac.scopes(user, 'inventory.lots.view');
    const lotScope = lots.has('org') ? '1' : lots.has('site') && user.site_id ? `l.site_id = ${Number(user.site_id)}` : '0';
    return { name, label: c.label, type: c.type, sql: c.sql.replace('{lotScope}', lotScope) };
  });
}

function list(ctx, key, query = {}, { action = 'view', all = false } = {}) {
  const res = resource(key);
  rbac.require(ctx.user, `${res.perm}.${action}`);
  const fields = visibleFields(ctx.user, res);
  const computed = computedColumns(ctx.user, res);
  const w = scoped(ctx.user, res, action);
  const where = [w.sql];
  const params = [...w.params];

  if (query.q && res.search.length) {
    where.push(`(${res.search.map(c => `t.${c} LIKE ?`).join(' OR ')})`);
    params.push(...res.search.map(() => `%${String(query.q).slice(0, 100)}%`));
  }
  const names = new Set(fields.map(f => f.name));
  for (const [k, v] of Object.entries(query)) {
    if (!k.startsWith('f_') || v === '') continue;
    if (!names.has(k.slice(2))) throw bad('Unknown filter');
    where.push(`t.${k.slice(2)} = ?`);
    params.push(v);
  }
  const dateField = fields.find(f => ['date', 'datetime'].includes(f.type));
  if (dateField && query.from) { where.push(`substr(t.${dateField.name}, 1, 10) >= ?`); params.push(query.from); }
  if (dateField && query.to) { where.push(`substr(t.${dateField.name}, 1, 10) <= ?`); params.push(query.to); }

  const sortable = new Set(['id', ...names, ...computed.map(c => c.name)]);
  const sort = sortable.has(query.sort) ? query.sort : 'id';
  const dir = query.dir === 'asc' ? 'ASC' : 'DESC';
  const size = all ? 10000 : Math.min(100, Math.max(1, parseInt(query.size, 10) || 25));
  const page = all ? 1 : Math.max(1, parseInt(query.page, 10) || 1);

  const from = `FROM ${res.table} t WHERE ${where.join(' AND ')}`;
  const total = db.val(`SELECT COUNT(*) ${from}`, ...params);
  const select = ['t.*', ...computed.map(c => `${c.sql} AS ${c.name}`)].join(', ');
  const labels = new Map();
  const rows = db.all(`SELECT ${select} ${from} ORDER BY ${sort} ${dir}, t.id ${dir} LIMIT ? OFFSET ?`, ...params, size, (page - 1) * size).map(row => {
    const out = present(ctx.user, fields, row, labels);
    for (const c of computed) out[c.name] = row[c.name];
    return out;
  });
  return { rows, total, page, size };
}

/** Raw row, only if the user may perform `action` on it. */
function find(ctx, res, id, action = 'view') {
  const w = scoped(ctx.user, res, action);
  const row = db.get(`SELECT t.* FROM ${res.table} t WHERE t.id = ? AND ${w.sql}`, Number(id), ...w.params);
  if (row) return row;
  // Do not reveal that a record outside the user's view scope exists.
  const v = scoped(ctx.user, res, 'view');
  if (action !== 'view' && db.get(`SELECT 1 FROM ${res.table} t WHERE t.id = ? AND ${v.sql}`, Number(id), ...v.params)) throw forbidden();
  throw notFound();
}

const linesOf = (res, id) => db.all(`SELECT * FROM ${res.lines.table} WHERE ${res.lines.parent || 'parent_id'} = ? ORDER BY id`, id);

const actionPermission = (res, a) => (a.permission.includes('.') ? a.permission : `${res.perm}.${a.permission}`);

function allowedActions(ctx, res, row) {
  return res.actions.filter(a => a.when(row) && canAct(ctx, res, a, row));
}

function canAct(ctx, res, a, row) {
  if (a.allow && !a.allow(ctx, row)) return false;
  const permission = actionPermission(res, a);
  if (!permission.startsWith(res.perm + '.')) {
    // Permission from another module: needs it, plus sight of this record (and its site).
    const s = rbac.scopes(ctx.user, permission);
    return s.has('org') || (s.has('site') && row.site_id === ctx.user.site_id);
  }
  const w = scoped(ctx.user, res, permission.split('.')[2]);
  return !!db.get(`SELECT 1 FROM ${res.table} t WHERE t.id = ? AND ${w.sql}`, row.id, ...w.params);
}

function detail(ctx, key, id) {
  const res = resource(key);
  rbac.require(ctx.user, `${res.perm}.view`);
  const row = find(ctx, res, id);
  const labels = new Map();
  const record = present(ctx.user, visibleFields(ctx.user, res), row, labels);
  if (res.lines) {
    record.lines = linesOf(res, row.id).map(l => {
      const out = present(ctx.user, res.lines.fields, l, labels);
      for (const x of res.lines.extra || []) out[x] = l[x];
      if (l.amount != null) out.amount = l.amount / 100;
      return out;
    });
  } else if (res.lineSql) {
    record.lines = db.all(res.lineSql, row.id).map(l => ({ ...present(ctx.user, res.lineView, l, labels), amount: l.amount / 100 }));
  }
  const canEdit = res.ops.includes('edit') && (!res.editable || res.editable(row)) && rbac.can(ctx.user, `${res.perm}.edit`) && canAct(ctx, res, { permission: 'edit' }, row);
  const canDelete = res.ops.includes('delete') && (!res.editable || res.editable(row)) && rbac.can(ctx.user, `${res.perm}.delete`) && canAct(ctx, res, { permission: 'delete' }, row);
  return {
    record,
    actions: allowedActions(ctx, res, row).map(({ key, label, input, danger, note }) => ({ key, label, input, danger, note })),
    can: { edit: canEdit, delete: canDelete },
    track: domain.track(res.table, row.id),
    ...(res.extra ? res.extra(row) : {})
  };
}

/** Turns SQLite constraint failures into messages a user can act on. */
function guard(fn) {
  try {
    return db.tx(fn);
  } catch (e) {
    if (/UNIQUE constraint/.test(e.message)) throw conflict('A record with the same code or name already exists');
    if (/FOREIGN KEY constraint/.test(e.message)) throw conflict('Other records depend on this one');
    if (/NOT NULL|CHECK constraint/.test(e.message)) throw bad('A value is missing or out of range');
    throw e;
  }
}

/** A written row must still be inside the writer's scope, otherwise the whole write is undone. */
function assertInScope(ctx, res, id, action) {
  const w = rbac.scopeWhere(ctx.user, `${res.perm}.${action}`, res.shape);
  if (!db.get(`SELECT 1 FROM ${res.table} t WHERE t.id = ? AND ${w.sql}`, id, ...w.params)) {
    throw forbidden('That record would be outside your site, department or team');
  }
}

function saveLines(res, id, lines) {
  const parent = res.lines.parent || 'parent_id';
  db.run(`DELETE FROM ${res.lines.table} WHERE ${parent} = ?`, id);
  for (const l of lines) db.insert(res.lines.table, { ...l, [parent]: id });
}

function create(ctx, key, body) {
  const res = resource(key);
  if (!res.ops.includes('create')) throw forbidden('These records are created by the system');
  rbac.require(ctx.user, `${res.perm}.create`);
  return guard(() => {
    const data = read(ctx.user, res.fields, body, false);
    const lines = readLines(ctx.user, res, body);
    if (res.lines && !lines?.length) throw bad('Add at least one line');
    res.compute?.(data, lines, undefined, ctx);
    Object.assign(data, res.defaults?.(ctx));
    if (res.number) data.number = nextNumber(res.number);
    if (res.fields.some(f => f.name === 'status' && f.type === 'status') && data.status === undefined) delete data.status;
    if (hasColumn(res.table, 'created_by')) data.created_by = ctx.user.id;
    const id = db.insert(res.table, data);
    if (res.lines) saveLines(res, id, lines);
    assertInScope(ctx, res, id, 'create');
    audit(ctx, 'create', res.table, id);
    if (res.event) events.emit(res.event, { id });
    return { id };
  });
}

const columns = new Map();
function hasColumn(table, column) {
  if (!columns.has(table)) columns.set(table, new Set(db.all(`PRAGMA table_info(${table})`).map(c => c.name)));
  return columns.get(table).has(column);
}

function checkVersion(row, version) {
  if (row.version != null && Number(version) !== row.version) {
    throw conflict('Someone else changed this record. Reload it and try again.');
  }
}

function edit(ctx, key, id, body) {
  const res = resource(key);
  if (!res.ops.includes('edit')) throw forbidden('These records cannot be edited');
  rbac.require(ctx.user, `${res.perm}.edit`);
  return guard(() => {
    const row = find(ctx, res, id, 'edit');
    if (res.editable && !res.editable(row)) throw conflict('This record can no longer be edited');
    checkVersion(row, body.version);
    const data = read(ctx.user, res.fields, body, true);
    const lines = readLines(ctx.user, res, body);
    res.compute?.(data, lines, row, ctx);
    if (row.version != null) data.version = row.version + 1;
    db.update(res.table, row.id, data);
    if (lines) saveLines(res, row.id, lines);
    assertInScope(ctx, res, row.id, 'edit');
    const changed = Object.keys(data).filter(k => k !== 'version' && data[k] !== row[k]);
    audit(ctx, 'edit', res.table, row.id, { changed });
    return { id: row.id };
  });
}

function remove(ctx, key, id) {
  const res = resource(key);
  if (!res.ops.includes('delete')) throw forbidden('These records cannot be deleted');
  rbac.require(ctx.user, `${res.perm}.delete`);
  return guard(() => {
    const row = find(ctx, res, id, 'delete');
    if (res.editable && !res.editable(row)) throw conflict('This record can no longer be deleted');
    if (db.get('SELECT 1 FROM documents WHERE entity = ? AND entity_id = ? AND deleted_at IS NULL', key, row.id)) throw conflict('Remove the attached documents first');
    db.run(`DELETE FROM ${res.table} WHERE id = ?`, row.id);
    audit(ctx, 'delete', res.table, row.id, { was: row[res.title] });
    return { id: row.id };
  });
}

function act(ctx, key, id, actionKey, body = {}) {
  const res = resource(key);
  rbac.require(ctx.user, `${res.perm}.view`);
  return guard(() => {
    const row = find(ctx, res, id);
    const a = res.actions.find(x => x.key === actionKey);
    if (!a) throw notFound('Unknown action');
    if (!canAct(ctx, res, a, row)) throw forbidden();
    if (!a.when(row)) throw conflict('That action is not available in the current state');
    checkVersion(row, body.version);
    for (const f of a.input || []) coerce(f, body.input?.[f.name] ?? null);
    const out = a.run(ctx, row, body.input || {});
    audit(ctx, actionKey, res.table, row.id);
    return out || { id: row.id };
  });
}

/** Menu and form metadata limited to what this user may see. */
function meta(user) {
  return Object.values(R)
    .filter(res => rbac.can(user, `${res.perm}.view`) || rbac.can(user, `${res.perm}.create`))
    .map(res => ({
      key: res.key,
      module: res.module,
      label: res.label,
      title: res.title,
      fields: visibleFields(user, res).map(({ default: d, secret, ...f }) => ({ ...f, default: typeof d === 'function' ? d() : d, createOptions: res.createOptions?.[f.name]?.(user) })),
      lines: res.lines?.fields.map(({ default: d, ...f }) => f),
      lineView: res.lineView?.map(({ default: d, ...f }) => f),
      computed: Object.entries(res.computed || {}).map(([name, c]) => ({ name, label: c.label, type: c.type })),
      list: res.list.filter(n => !res.fields.some(f => f.name === n && hidden(user, f))),
      flow: res.flow,
      pdf: !!res.pdf,
      can: {
        view: rbac.can(user, `${res.perm}.view`),
        create: res.ops.includes('create') && rbac.can(user, `${res.perm}.create`),
        export: rbac.can(user, `${res.perm}.export`)
      }
    }));
}

module.exports = { resource, list, detail, find, create, edit, remove, act, lookup, meta, canAct, visibleFields };
