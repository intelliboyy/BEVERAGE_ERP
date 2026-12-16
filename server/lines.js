'use strict';
// Stopping and starting a filling line from the plant screens.
const db = require('./db');
const rbac = require('./rbac');
const crud = require('./crud');
const domain = require('./domain');
const { bad, forbidden, notFound, conflict, nowIso, audit, notify } = require('./core');

const PERM = 'production.lines.control';
const mayControl = (user, line) => rbac.can(user, PERM) && domain.covers(user, PERM, { site_id: line.site_id });

function find(ctx, id) {
  rbac.require(ctx.user, PERM);
  const line = db.get('SELECT * FROM production_lines WHERE id = ?', Number(id));
  if (!line) throw notFound('Line not found');
  if (!mayControl(ctx.user, line)) throw forbidden();
  return line;
}

const openStop = lineId => db.get('SELECT * FROM line_stops WHERE line_id = ? AND resumed_at IS NULL', lineId);
const breakdowns = lineId => db.all(`SELECT t.id, t.status FROM tickets t JOIN assets a ON a.id = t.asset_id
  WHERE a.line_id = ? AND t.type = 'breakdown' AND t.status <> 'closed'`, lineId);

const tell = (ctx, line, title) => notify(domain.usersWith(PERM, { site_id: line.site_id }).filter(id => id !== ctx.user.id), title, '#/plant');

function stop(ctx, id, body) {
  return db.tx(() => {
    const line = find(ctx, id);
    const reason = String(body.reason || '').trim().slice(0, 200);
    if (!reason) throw bad('Say why the line is stopping');
    if (openStop(line.id)) throw conflict('That line is already stopped');
    db.insert('line_stops', { line_id: line.id, reason, stopped_by: ctx.user.id, stopped_at: nowIso() });
    audit(ctx, 'stop_line', 'production_lines', line.id, { reason });
    tell(ctx, line, `${line.name} stopped: ${reason}`);
    return { id: line.id };
  });
}

/** Clears a stop, closes any breakdown (with what was done) and starts the released work order. */
function start(ctx, id, body) {
  return db.tx(() => {
    const line = find(ctx, id);
    let changed = false;
    const halted = openStop(line.id);
    if (halted) {
      db.run('UPDATE line_stops SET resumed_by = ?, resumed_at = ? WHERE id = ?', ctx.user.id, nowIso(), halted.id);
      changed = true;
    }
    const act = (key, rowId, name, input) => crud.act(ctx, key, rowId, name, { version: db.val(`SELECT version FROM ${key} WHERE id = ?`, rowId), input });
    for (const t of breakdowns(line.id)) {
      const resolution = String(body.resolution || '').trim().slice(0, 500);
      if (!resolution) throw bad('Say what was done to fix the breakdown');
      if (t.status === 'open') act('tickets', t.id, 'start');
      act('tickets', t.id, 'close', { resolution });
      changed = true;
    }
    const running = db.val("SELECT id FROM work_orders WHERE line_id = ? AND status = 'in_progress'", line.id);
    const ready = db.val("SELECT id FROM work_orders WHERE line_id = ? AND status = 'released' ORDER BY planned_date, id", line.id);
    if (!running && ready) {
      act('work_orders', ready, 'start');
      changed = true;
    }
    if (!changed) throw conflict(running ? 'That line is already running' : 'Release a work order for this line first');
    audit(ctx, 'start_line', 'production_lines', line.id);
    tell(ctx, line, `${line.name} restarted`);
    return { id: line.id };
  });
}

module.exports = { stop, start, mayControl };
