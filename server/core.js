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
const locked = message => new ApiError(409, 'stage_locked', message);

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

function nextInvoiceNumber(site, date, country = site.country || 'IN') {
  const d = new Date(`${date}T00:00:00Z`);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const period = String(country).toUpperCase() === 'IN'
    ? `${month >= 4 ? year : year - 1}-${String((month >= 4 ? year + 1 : year) % 100).padStart(2, '0')}`
    : String(year);
  const key = `INV:${site.code}:${period}`;
  db.run('INSERT INTO sequences(key, value) VALUES(?, 1) ON CONFLICT(key) DO UPDATE SET value = value + 1', key);
  return `INV/${site.code}/${period}/${String(db.val('SELECT value FROM sequences WHERE key = ?', key)).padStart(5, '0')}`;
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

/** A unit of measure for a quantity in a sentence: "1 case", "50,000 bottles". Symbols such as kg stay as they are. */
const SYMBOLS = new Set(['kg', 'g', 'l', 'ml', 'cl', 'm', 'cm', 'mm', 'pcs', 'units', 'm2', 'm3']);
const unitFor = (uom, qty) => {
  const u = String(uom || 'unit');
  if (SYMBOLS.has(u.toLowerCase()) || Number(qty) === 1) return u;
  return /(s|x|ch|sh)$/i.test(u) ? u + 'es' : /[^aeiou]y$/i.test(u) ? u.slice(0, -1) + 'ies' : u + 's';
};

module.exports = { unitFor, ApiError, bad, forbidden, notFound, conflict, locked, nowIso, today, addDays, round3, nextNumber, nextInvoiceNumber, audit, notify };
