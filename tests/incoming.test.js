'use strict';
// Delivered material waits in quarantine, is inspected against the delivery, and a rejected load is reversed everywhere.
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./helpers');

let app, db, kin, supplier;
const as = {};
test.before(async () => {
  app = await start();
  db = app.db;
  for (const n of ['md', 'finance', 'plant', 'quality', 'buyer']) as[n] = await app.signIn(n);
  kin = db.val("SELECT id FROM sites WHERE code='KIN'");
  supplier = db.val('SELECT MIN(id) FROM suppliers');
});
test.after(() => app?.stop());

const val = (sql, ...p) => db.val(sql, ...p);
const ok = (r, what = '') => { assert.ok(r.status < 300, `${what} ${r.status} ${r.error?.message || ''}`); return r.data; };
const item = code => val('SELECT id FROM items WHERE code=?', code);
const balanced = what => {
  assert.equal(val('SELECT COALESCE(SUM(debit)-SUM(credit),0) FROM journal_lines'), 0, `ledger balances ${what}`);
  assert.equal(val('SELECT COUNT(*) FROM (SELECT journal_id FROM journal_lines GROUP BY journal_id HAVING SUM(debit)<>SUM(credit))'), 0, `every journal balances ${what}`);
  assert.equal(val('SELECT COUNT(*) FROM lots l WHERE ABS(l.qty-(SELECT COALESCE(SUM(qty),0) FROM stock_moves m WHERE m.lot_id=l.id))>0.01'), 0, `stock follows movements ${what}`);
};
const account = (code, po) => val(`SELECT COALESCE(SUM(l.debit)-SUM(l.credit),0) FROM journal_lines l JOIN accounts a ON a.id=l.account_id JOIN journals j ON j.id=l.journal_id
  WHERE a.code=? AND j.ref_type='purchase_orders' AND j.ref_id=?`, code, po);

async function purchase(lines) {
  const po = ok(await as.md.post('/api/r/purchase_orders', { supplier_id: supplier, site_id: kin, lines: lines.map(([code, qty]) => ({ item_id: item(code), qty })) })).id;
  ok(await as.md.act('purchase_orders', po, 'submit'));
  ok(await as.finance.post('/api/approvals/' + val("SELECT id FROM approvals WHERE entity='purchase_orders' AND entity_id=? AND status='pending'", po), { decision: 'approved' }));
  return po;
}
const inspect = async (lot, result = {}) => ok(await as.quality.post('/api/r/inspections', { lot_id: lot, site_id: kin, appearance: 'pass', quantity_ok: 'pass', certificate_ok: 'pass', ...result }), 'inspect');

test('delivered material is quarantined, tells Quality, cannot be used, and a fresh lot code is always made', async () => {
  const po = await purchase([['FNC', 20000]]);
  const before = val("SELECT COALESCE(SUM(qty),0) FROM lots WHERE item_id=? AND site_id=? AND status='available'", item('FNC'), kin);
  ok(await as.plant.act('purchase_orders', po, 'receive', { quality: 'pass', lot_code: 'FNC-IN-1' }), 'the old quality answer is ignored');
  const lot = val("SELECT id FROM lots WHERE code='FNC-IN-1'");
  assert.equal(val('SELECT status FROM lots WHERE id=?', lot), 'quarantine');
  assert.equal(val("SELECT COALESCE(SUM(qty),0) FROM lots WHERE item_id=? AND site_id=? AND status='available'", item('FNC'), kin), before, 'nothing usable was added');
  assert.ok(val("SELECT COUNT(*) FROM notifications WHERE link=? AND title LIKE '%waiting for inspection%'", '#/r/lots/' + lot) > 0, 'Quality is told');
  balanced('after receipt');
  // Production that needs the concentrate cannot start on quarantined stock.
  const wo = ok(await as.plant.post('/api/r/work_orders', { product_id: item('RFN500'), line_id: val("SELECT id FROM production_lines WHERE code='KMJ'"), site_id: kin, qty_planned: 500000 })).id;
  const blocked = await as.plant.act('work_orders', wo, 'release', {});
  assert.equal(blocked.status, 409, 'release is refused for lack of usable material');
  // After inspection and release the same material counts.
  const ins = await inspect(lot);
  assert.equal(ins.result ?? val('SELECT result FROM inspections WHERE id=?', ins.id), 'pass');
  assert.equal(val('SELECT kind FROM inspections WHERE id=?', ins.id), 'incoming');
  ok(await as.quality.act('inspections', ins.id, 'release'));
  assert.equal(val('SELECT status FROM lots WHERE id=?', lot), 'available');
  assert.equal(val("SELECT COALESCE(SUM(qty),0) FROM lots WHERE item_id=? AND site_id=? AND status='available'", item('FNC'), kin), before + 20000);
  // A later delivery on the same code never reuses the released lot.
  const second = await purchase([['FNC', 10]]);
  ok(await as.plant.act('purchase_orders', second, 'receive', { lot_code: 'FNC-IN-1' }));
  assert.deepEqual(db.all("SELECT code, status FROM lots WHERE code LIKE 'FNC-IN-1%' ORDER BY id").map(l => [l.code, l.status]), [['FNC-IN-1', 'available'], ['FNC-IN-1-R2', 'quarantine']]);
});

test('an inspection of a delivery is judged on its three checks only', async () => {
  const po = await purchase([['FNS', 100]]);
  ok(await as.plant.act('purchase_orders', po, 'receive', { lot_code: 'FNS-IN-1' }));
  const lot = val("SELECT id FROM lots WHERE code='FNS-IN-1'");
  const partial = ok(await as.quality.post('/api/r/inspections', { lot_id: lot, site_id: kin, appearance: 'pass' }));
  assert.equal(val('SELECT result FROM inspections WHERE id=?', partial.id), 'pending');
  assert.equal((await as.quality.act('inspections', partial.id, 'release')).status, 409, 'a pending check cannot release');
  const ins = await inspect(lot, { certificate_ok: 'fail' });
  assert.equal(val('SELECT result FROM inspections WHERE id=?', ins.id), 'fail');
  const noReason = await as.quality.act('inspections', ins.id, 'reject', {});
  assert.equal(noReason.status, 400);
  assert.equal(val('SELECT status FROM lots WHERE id=?', lot), 'quarantine', 'a refused reject changed nothing');
  balanced('after a refused reject');
});

test('a rejected load of a part-received purchase with a matched bill leaves the books balanced and the supplier may replace it', async () => {
  const po = await purchase([['FNC', 1000], ['FNB', 5000]]);
  const [mgc, mgb] = db.all('SELECT id, item_id FROM po_lines WHERE parent_id=? ORDER BY id', po);
  ok(await as.plant.act('purchase_orders', po, 'receive', { quantities: { [mgc.id]: 600 }, lots: { [mgc.id]: 'FNC-REJ' } }), 'part receipt');
  assert.equal(val('SELECT status FROM purchase_orders WHERE id=?', po), 'part_received');
  const received = val('SELECT received_value FROM purchase_orders WHERE id=?', po);
  assert.ok(received > 0);
  const bill = ok(await as.finance.post('/api/r/supplier_bills', { bill_no: 'REJ-1', purchase_order_id: po, amount: received / 100 }), 'bill');
  const matched = val('SELECT status FROM supplier_bills WHERE id=?', bill.id);
  assert.equal(matched, 'matched');
  assert.equal((await as.finance.act('purchase_orders', po, 'pay', { amount: 1 })).status, 409, 'no payment while the load is uninspected');
  const payable = account('2000', po), stock = account('1200', po);
  assert.ok(payable < 0 && stock > 0);
  balanced('after receipt and bill');

  const lot = val("SELECT id FROM lots WHERE code='FNC-REJ'");
  const ins = await inspect(lot, { quantity_ok: 'fail' });
  ok(await as.quality.act('inspections', ins.id, 'reject', { reason: 'Short load: 540 kg on the scale' }), 'reject');
  assert.equal(val('SELECT status FROM lots WHERE id=?', lot), 'blocked');
  assert.equal(val('SELECT qty FROM lots WHERE id=?', lot), 0);
  assert.equal(account('2000', po), 0, 'the supplier is owed nothing for it');
  assert.equal(account('1200', po), 0, 'stock value is reversed');
  assert.equal(val('SELECT received_value FROM purchase_orders WHERE id=?', po), 0);
  assert.equal(val('SELECT received_qty FROM po_lines WHERE id=?', mgc.id), 0);
  assert.equal(val('SELECT status FROM purchase_orders WHERE id=?', po), 'approved', 'nothing is left received');
  assert.equal(val('SELECT status FROM supplier_bills WHERE id=?', bill.id), 'mismatch');
  assert.ok(val("SELECT COUNT(*) FROM deviations WHERE lot_id=?", lot) > 0, 'a deviation is open');
  assert.ok(val("SELECT COUNT(*) FROM notifications WHERE title LIKE '%was rejected%'") > 0, 'the buyer is told');
  balanced('after the rejection');
  assert.equal((await as.quality.act('inspections', ins.id, 'reject', { reason: 'again' })).status, 409, 'rejecting twice is refused');
  balanced('after a second reject attempt');

  // The same purchase takes the replacement.
  ok(await as.plant.act('purchase_orders', po, 'receive', { quantities: { [mgc.id]: 1000 }, lots: { [mgc.id]: 'FNC-REJ' } }), 'replacement');
  assert.equal(val('SELECT code FROM lots WHERE id=(SELECT MAX(id) FROM lots)'), 'FNC-REJ-R2');
  const fresh = val("SELECT id FROM lots WHERE code='FNC-REJ-R2'");
  assert.equal(val('SELECT status FROM purchase_orders WHERE id=?', po), 'part_received');
  const good = await inspect(fresh);
  ok(await as.quality.act('inspections', good.id, 'release'));
  assert.equal(val('SELECT status FROM lots WHERE id=?', fresh), 'available');
  assert.ok(account('2000', po) < 0);
  balanced('after the replacement');
  assert.equal(val('SELECT COALESCE(SUM(qty),0) FROM stock_moves WHERE lot_id=?', lot), 0, 'the rejected lot nets to nothing');
  ok(await as.finance.act('purchase_orders', po, 'pay', { amount: 1 }), 'payment is allowed once the load is released');
});

test('only a failed inspection can reject, and only Quality does it', async () => {
  const po = await purchase([['FNS', 50]]);
  ok(await as.plant.act('purchase_orders', po, 'receive', { lot_code: 'FNS-ONLY' }));
  const lot = val("SELECT id FROM lots WHERE code='FNS-ONLY'");
  const good = await inspect(lot);
  assert.equal((await as.quality.act('inspections', good.id, 'reject', { reason: 'no' })).status, 409);
  const bad = await inspect(lot, { appearance: 'fail' });
  assert.equal((await as.plant.act('inspections', bad.id, 'reject', { reason: 'no' })).status, 403);
  assert.equal((await as.buyer.act('inspections', bad.id, 'reject', { reason: 'no' })).status, 403);
  balanced('at the end');
});
