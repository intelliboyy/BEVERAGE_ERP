'use strict';
// Scheduled housekeeping. Safe to run repeatedly.
const db = require('./db');
const domain = require('./domain');
const { today, addDays, nowIso, nextNumber, notify } = require('./core');

/** Raises preventive maintenance tickets for assets that are due within two days. */
function daily() {
  return db.tx(() => {
    const due = db.all(`SELECT * FROM assets a WHERE next_pm_date IS NOT NULL AND next_pm_date <= ?
      AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.asset_id = a.id AND t.type = 'preventive' AND t.status <> 'closed')`, addDays(today(), 2));
    for (const a of due) {
      const id = db.insert('tickets', { number: nextNumber('MT'), asset_id: a.id, site_id: a.site_id, type: 'preventive', issue: `Scheduled service due ${a.next_pm_date}`, opened_at: nowIso() });
      notify(domain.usersWith('maintenance.tickets.edit', { site_id: a.site_id }), `Service due: ${a.name}`, `#/r/tickets/${id}`);
    }
    return due.length;
  });
}

module.exports = { daily };
