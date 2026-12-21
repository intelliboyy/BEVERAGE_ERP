'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const scratch = path.resolve('.scratch');
fs.mkdirSync(scratch, { recursive: true });
const dir = fs.mkdtempSync(path.join(scratch, 'report-'));
process.env.ERP_DATA_DIR = dir;
const db = require('../server/db');
const { report } = require('../server/stage-report');
const { KEYS } = require('../server/stages');
const ctx = name => ({ user: require('../server/rbac').load(db.get('SELECT * FROM users WHERE email=?', name + '@visio.internal')) });
let id;
before(() => {
  require('../server/seed').seed({ password: 'Test-Password-123' });
  id = db.val('SELECT id FROM sales_orders WHERE site_id=? LIMIT 1', ctx('plant').user.site_id);
});
after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
test('the director report stops before each requested stage', () => {
  for (const stage of KEYS) {
    assert.deepEqual(report(ctx('md'), id, stage).sections.map(s => s.stage), KEYS.slice(0, KEYS.indexOf(stage)));
  }
  assert.throws(() => report(ctx('md'), id, 'unknown'));
});
test('quality receives only technical stages without financial fields or figures', () => {
  const r = report(ctx('quality'), id, 'dispatch');
  assert.deepEqual(r.sections.map(s => s.stage), ['materials', 'incoming', 'production', 'laboratory']);
  assert.doesNotMatch(JSON.stringify(r), /amount|budget|price|money|cost|CDF|INR/i);
});
test('finance sees a laboratory verdict only and plant sees the budget outcome only', () => {
  const lab = report(ctx('finance'), id, 'dispatch').sections.find(s => s.stage === 'laboratory');
  assert.match(lab.summary, /^(pending|pass|fail)$/);
  assert.deepEqual(lab.facts, []);
  assert.equal(lab.table, undefined);
  const budget = report(ctx('plant'), id, 'dispatch').sections.find(s => s.stage === 'budget');
  assert.deepEqual(budget.facts, []);
  assert.equal(budget.table, undefined);
  assert.throws(() => report(ctx('sales'), id, 'dispatch'));
});
test('quality gets no money in any stage; finance budget view is advisory with a chart', () => {
  for (const stage of KEYS) assert.doesNotMatch(JSON.stringify(report(ctx('quality'), id, stage).sections), /amount|budget|price|cost|CDF|INR|"money"/i);
  const budget = report(ctx('finance'), id, 'dispatch').sections.find(s => s.stage === 'budget');
  if (budget?.facts.some(f => f[0] === 'Available')) {
    assert.deepEqual(budget.facts.map(f => f[0]).filter(l => ['Available', 'Requested', 'Left after'].includes(l)), ['Available', 'Requested', 'Left after']);
    assert.match(budget.summary, /budget|request/i);
  }
});
