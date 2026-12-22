'use strict';
// Attachments. Content is stored once per SHA-256; metadata keeps every revision.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const db = require('./db');
const rbac = require('./rbac');
const crud = require('./crud');
const { bad, forbidden, notFound, nowIso, audit } = require('./core');

const MAX_BYTES = 10 * 1024 * 1024;

const startsWith = (...bytes) => b => bytes.every((x, i) => b[i] === x);
const isText = b => !b.subarray(0, 4096).includes(0);
const TYPES = {
  pdf: ['application/pdf', startsWith(0x25, 0x50, 0x44, 0x46)],
  png: ['image/png', startsWith(0x89, 0x50, 0x4e, 0x47)],
  jpg: ['image/jpeg', startsWith(0xff, 0xd8, 0xff)],
  jpeg: ['image/jpeg', startsWith(0xff, 0xd8, 0xff)],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', startsWith(0x50, 0x4b)],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', startsWith(0x50, 0x4b)],
  csv: ['text/csv', isText],
  txt: ['text/plain', isText]
};
const PREVIEWABLE = new Set(['application/pdf', 'image/png', 'image/jpeg', 'text/plain']);

const dir = () => path.join(db.DATA_DIR, 'files');
const blobPath = sha => path.join(dir(), sha.slice(0, 2), sha);

/** Access to a file is access to the record it is attached to. */
// The receiving plant attaches supplier paperwork and delivery notes of its own site; it cannot change the record.
const PAPERWORK = new Set(['purchase_orders', 'supplier_bills', 'dispatches']);

function parent(ctx, entity, id, action) {
  const res = crud.resource(entity);
  rbac.require(ctx.user, `${res.perm}.view`);
  crud.find(ctx, res, id, 'view');
  if (action === 'attach' && PAPERWORK.has(entity) && rbac.can(ctx.user, 'procurement.goods_receipts.create')) return res;
  if (action !== 'view') {
    // Attaching needs edit rights on the record; system records (invoices, lots) need create or export rights.
    const needed = res.ops.includes('edit') ? 'edit' : 'export';
    rbac.require(ctx.user, `${res.perm}.${needed}`);
    crud.find(ctx, res, id, needed);
  }
  return res;
}

function list(ctx, entity, id) {
  parent(ctx, entity, id, 'view');
  return db.all(
    `SELECT d.id, d.name, d.mime, d.size, d.revision, d.at, u.name uploaded_by FROM documents d LEFT JOIN users u ON u.id = d.uploaded_by
     WHERE d.entity = ? AND d.entity_id = ? AND d.deleted_at IS NULL ORDER BY d.name, d.revision DESC`,
    entity, Number(id)
  ).map(d => ({ ...d, preview: PREVIEWABLE.has(d.mime) }));
}

/** Whoever added an expense attaches its receipt, whatever else their role may see. */
function receipt(ctx, id, rawName, buffer) {
  const row = db.get('SELECT created_by FROM expenses WHERE id = ?', Number(id));
  if (!row) throw notFound();
  if (row.created_by !== ctx.user.id) return upload(ctx, 'expenses', id, rawName, buffer);
  return store(ctx, 'expenses', id, rawName, buffer);
}

function upload(ctx, entity, id, rawName, buffer) {
  parent(ctx, entity, id, 'attach');
  return store(ctx, entity, id, rawName, buffer);
}

function store(ctx, entity, id, rawName, buffer) {
  const name = path.basename(String(rawName || '').replaceAll('\\', '/')).replace(/[^\p{L}\p{N} ._()-]/gu, '_').slice(-120);
  const type = TYPES[name.split('.').pop().toLowerCase()];
  if (!type || !name.includes('.')) throw bad(`Allowed file types: ${Object.keys(TYPES).join(', ')}`);
  if (!buffer.length) throw bad('The file is empty');
  if (buffer.length > MAX_BYTES) throw bad('The file is larger than 10 MB');
  if (!type[1](buffer)) throw bad('The file content does not match its extension');

  const sha = crypto.createHash('sha256').update(buffer).digest('hex');
  const file = blobPath(sha);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buffer);
  }
  return db.tx(() => {
    const last = db.get('SELECT * FROM documents WHERE entity = ? AND entity_id = ? AND name = ? ORDER BY revision DESC', entity, Number(id), name);
    if (last && last.sha256 === sha && !last.deleted_at) return { id: last.id, duplicate: true };
    const docId = db.insert('documents', {
      entity, entity_id: Number(id), name, mime: type[0], size: buffer.length, sha256: sha,
      revision: (last?.revision || 0) + 1, uploaded_by: ctx.user.id, at: nowIso()
    });
    audit(ctx, 'upload', entity, Number(id), { document: docId, name });
    return { id: docId };
  });
}

function fetchRow(docId) {
  const d = db.get('SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL', Number(docId));
  if (!d) throw notFound();
  return d;
}

function download(ctx, docId) {
  const d = fetchRow(docId);
  parent(ctx, d.entity, d.entity_id, 'view');
  audit(ctx, 'download', d.entity, d.entity_id, { document: d.id });
  return { ...d, content: fs.readFileSync(blobPath(d.sha256)), previewable: PREVIEWABLE.has(d.mime) };
}

/** Soft delete: the history and the stored bytes are kept for audit. */
function remove(ctx, docId) {
  const d = fetchRow(docId);
  parent(ctx, d.entity, d.entity_id, 'edit');
  if (d.uploaded_by !== ctx.user.id && ctx.user.level > 4) throw forbidden('Only the uploader or a manager can remove this file');
  db.update('documents', d.id, { deleted_at: nowIso() });
  audit(ctx, 'remove_document', d.entity, d.entity_id, { document: d.id, name: d.name });
  return { id: d.id };
}

module.exports = { MAX_BYTES, list, upload, download, remove, receipt };
