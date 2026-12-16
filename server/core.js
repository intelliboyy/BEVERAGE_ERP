'use strict';
const db = require('./db');

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}
const bad = (message, details) => new ApiError(400, 'invalid', message, details);
const forbidden = (message = 'You do not have permission to do this') => new ApiError(403, 'forbidden', message);
const notFound = (message = 'Record not found') => new ApiError(404, 'not_found', message);
const conflict = message => new ApiError(409, 'conflict', message);

const nowIso = () => new Date().toISOString();
const today = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
};
const addDays = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const round3 = n => Math.round(n * 1000) / 1000;

/** Next document number, e.g. PO-00012. Call inside a transaction. */
function nextNumber(prefix) {
  db.run('INSERT INTO sequences(key, value) VALUES(?, 1) ON CONFLICT(key) DO UPDATE SET value = value + 1', prefix);
  return `${prefix}-${String(db.val('SELECT value FROM sequences WHERE key = ?', prefix)).padStart(5, '0')}`;
}

function audit(ctx, action, entity, entityId, detail) {
  db.insert('audit_log', {
    at: nowIso(),
    user_id: ctx?.user?.id ?? null,
    action,
    entity,
    entity_id: entityId ?? null,
    detail: detail ? JSON.stringify(detail) : null,
    ip: ctx?.ip ?? null
  });
}

function notify(userIds, title, link) {
  for (const id of new Set(userIds)) db.insert('notifications', { user_id: id, title, link, at: nowIso() });
}

module.exports = { ApiError, bad, forbidden, notFound, conflict, nowIso, today, addDays, round3, nextNumber, audit, notify };
