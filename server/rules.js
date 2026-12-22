'use strict';
// Who decides each kind of request. The Managing Director edits these on the Approval rules screen.
const db = require('./db');
const rbac = require('./rbac');
const { bad, forbidden, notFound, audit } = require('./core');

/* `manager` means the requester's own manager. `money` kinds carry an amount and release funds or stock. */
const DEFAULTS = {
  purchase: { label: 'Purchase order', first: 'managing_director', amount: true },
  expense: { label: 'Expense', first: 'finance_head', amount: true, money: true },
  material_supervisor: { label: 'Material request from a supervisor', first: 'site_manager', second: 'managing_director', amount: true },
  material_plant: { label: 'Material request from a plant manager', first: 'finance_head', amount: true },
  spare: { label: 'Spare part request', first: 'site_manager' },
  lab: { label: 'Lab spend request', first: 'site_manager', amount: true },
  leave: { label: 'Leave', first: 'manager' },
  payroll: { label: 'Payroll run', first: 'managing_director', amount: true, money: true }
};

function ensure() {
  for (const [key, r] of Object.entries(DEFAULTS)) {
    db.run('INSERT OR IGNORE INTO approval_rules(key, first_role, second_role, skip_below) VALUES(?, ?, ?, 0)', key, r.first, r.second ?? null);
  }
  // Plant budget requests go to Finance. Only a rule still on the old default is changed, once.
  if (!db.get("SELECT 1 FROM sequences WHERE key = 'migration:v2_material_plant'")) {
    db.run("UPDATE approval_rules SET first_role = 'finance_head', second_role = NULL WHERE key = 'material_plant' AND first_role = 'procurement_manager' AND second_role = 'managing_director'");
    db.run("INSERT INTO sequences(key, value) VALUES('migration:v2_material_plant', 1)");
  }
  // Anyone adds an expense and Finance reviews it afterwards. Only a rule still on the old default is changed, once.
  if (!db.get("SELECT 1 FROM sequences WHERE key = 'migration:finance_expense_review'")) {
    db.run("UPDATE approval_rules SET first_role = 'finance_head', second_role = NULL WHERE key = 'expense' AND first_role = 'managing_director' AND second_role = 'finance_head' AND skip_below = 0");
    db.run("INSERT INTO sequences(key, value) VALUES('migration:finance_expense_review', 1)");
  }
  // Requests that were already waiting before rules existed.
  for (const [permission, kind, role] of [['finance.expenses.endorse', 'expense', 'managing_director'], ['finance.expenses.approve', 'expense', 'finance_head'],
    ['hr.payroll.approve', 'payroll', 'managing_director'], ['hr.leave.approve', 'leave', 'manager']]) {
    db.run("UPDATE approvals SET role = ?, kind = ?, next_role = ? WHERE status = 'pending' AND role IS NULL AND permission = ?",
      role, kind, permission === 'finance.expenses.endorse' ? 'finance_head' : null, permission);
  }
}

const get = key => db.get('SELECT * FROM approval_rules WHERE key = ?', key);
const roleName = key => (key === 'manager' ? 'Their manager' : db.val('SELECT name FROM roles WHERE key = ?', key) || key);

const assertDirector = user => {
  if (user.level !== 1 || !rbac.can(user, 'admin.approvals.manage')) throw forbidden('Only the Managing Director changes approval rules');
};

function list(ctx) {
  assertDirector(ctx.user);
  return {
    roles: [{ key: 'manager', name: 'Their manager' }, ...db.all('SELECT key, name FROM roles ORDER BY level, name')],
    rules: Object.entries(DEFAULTS).map(([key, d]) => {
      const r = get(key);
      return { key, label: d.label, amount: Boolean(d.amount), first_role: r.first_role, second_role: r.second_role || '', skip_below: r.skip_below / 100 };
    })
  };
}

function save(ctx, key, body) {
  assertDirector(ctx.user);
  if (!Object.hasOwn(DEFAULTS, key)) throw notFound('Unknown kind of request');
  const def = DEFAULTS[key];
  const first = String(body.first_role || '');
  const second = String(body.second_role || '') || null;
  const known = role => role === 'manager' || Boolean(db.get('SELECT 1 FROM roles WHERE key = ?', role));
  if (!known(first) || (second && !known(second))) throw bad('Choose an approver');
  if (first === second) throw bad('The two steps need different approvers');
  const skip = Math.round(Number(body.skip_below || 0) * 100);
  if (!(skip >= 0) || skip > 1e13) throw bad('The amount cannot be negative');
  const last = second || first;
  if (def.money && last !== 'manager' && !db.val('SELECT approval_limit FROM roles WHERE key = ?', last)) {
    throw bad(`${roleName(last)} has no approval limit, so cannot give the final approval for money. Set a limit under Roles first.`);
  }
  db.tx(() => {
    db.run('UPDATE approval_rules SET first_role = ?, second_role = ?, skip_below = ? WHERE key = ?', first, second, def.amount && second ? skip : 0, key);
    audit(ctx, 'edit_approval_rule', 'approval_rules', null, { key, first, second, skip_below: skip / 100 });
  });
  return { key };
}

module.exports = { DEFAULTS, ensure, get, roleName, list, save };
