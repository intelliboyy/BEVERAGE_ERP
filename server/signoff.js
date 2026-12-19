'use strict';
// Where a stage has no real work, its owner still checks and signs. Nobody signs an order they created.
const db = require('./db');
const domain = require('./domain');
const rbac = require('./rbac');
const stages = require('./stages');
const { bad, conflict, forbidden, notFound, nowIso, audit, notify } = require('./core');

const PERMISSION = { budget: 'finance.payments.create', purchasing: 'procurement.purchase_orders.order', incoming: 'quality.inspections.approve',
  production: 'production.work_orders.release', laboratory: 'quality.inspections.approve' };
// Who is told when the order reaches a stage.
const HOLDER = { materials: 'inventory.lots.edit', budget: 'finance.payments.create', purchasing: 'procurement.purchase_orders.order', incoming: 'quality.inspections.approve',
  production: 'production.work_orders.release', laboratory: 'quality.inspections.approve', dispatch: 'sales.sales_orders.fulfil', billing: 'finance.payments.create', review: 'finance.payments.create' };

/** Tell the people who now hold the order, once, when it has moved on from `before`. */
function notifyNext(ctx, orderId, before) {
  const model = stages.stagesFor([orderId]).get(orderId);
  const now = model?.at;
  if (!now || now.key === before || !HOLDER[now.key]) return;
  const so = db.get('SELECT * FROM sales_orders WHERE id = ?', orderId);
  const people = domain.usersWith(HOLDER[now.key], so).filter(id => id !== ctx.user.id && (!PERMISSION[now.key] || id !== so.created_by));
  notify(people, `${so.number}: ${now.label} is waiting for you`, `#/order/${so.id}`);
}

function signoff(ctx, id, body = {}) {
  const stage = body.stage;
  const result = body.result || 'pass';
  const note = String(body.note || '').trim().slice(0, 500);
  if (stage === 'materials') throw conflict('The stock count is never signed: the plant counts it');
  if (!PERMISSION[stage]) throw bad('Choose the step to sign: budget, purchasing, incoming, production or laboratory');
  if (!['pass', 'fail'].includes(result)) throw bad('The result is pass or fail');
  if (result === 'fail' && !note) throw bad('Say why you are not signing');
  rbac.require(ctx.user, PERMISSION[stage]);
  return db.tx(() => {
    const so = db.get('SELECT * FROM sales_orders WHERE id = ?', Number(id));
    if (!so || !domain.covers(ctx.user, PERMISSION[stage], so)) throw notFound();
    if (so.created_by === ctx.user.id) throw forbidden('You created this order, so someone else must sign its steps');
    const index = stages.KEYS.indexOf(stage);
    const before = stages.stageOf(so.id);
    stages.assertStage(so, stages.KEYS[index - 1]);
    const model = stages.stagesFor([so.id]).get(so.id);
    const current = model.stages[index];
    if (!current.signoff) throw conflict('This step has real work to do, so there is nothing to sign');
    const last = db.get('SELECT * FROM order_signoffs WHERE sales_order_id = ? AND stage = ? ORDER BY id DESC LIMIT 1', so.id, stage);
    const signer = { id: ctx.user.id, name: ctx.user.name };
    if (current.state === 'done' && last?.result === 'pass') return { stage, result: 'pass', note: last.note, signed_by: { id: last.user_id, name: current.signoff.by }, at: last.at, already: true };
    if (current.state === 'done') throw conflict('This step is already done');
    const at = nowIso();
    db.insert('order_signoffs', { sales_order_id: so.id, stage, user_id: ctx.user.id, result, note: note || null, at });
    audit(ctx, 'signoff', 'sales_orders', so.id, { stage, result, note: note || undefined });
    if (result === 'pass') notifyNext(ctx, so.id, before);
    return { stage, result, note: note || null, signed_by: signer, at, already: false };
  });
}

/** Walks an order forward as the right people would: the plant counts, then each owner signs where there is no real work. Stops at the first step that has real work. */
function clear(id, as) {
  const planning = require('./planning');
  for (let i = 0; i < 8; i++) {
    const so = db.get('SELECT * FROM sales_orders WHERE id = ?', id);
    const at = stages.stagesFor([id]).get(id)?.at;
    if (!at) return;
    if (at.key === 'materials' && !at.lock) {
      const plan = planning.calculate(so);
      const counts = {};
      for (const item of new Set([...plan.products.map(p => p.item_id), ...plan.materials.map(m => m.item_id)])) counts[item] = domain.onHand(item, so.site_id);
      planning.stockCheck(as('materials', so), id, { counts, note: 'Counted on the shelf' });
    } else if (PERMISSION[at.key] && at.signoff?.needed && !at.signoff.result) signoff(as(at.key, so), id, { stage: at.key });
    else return;
  }
}

module.exports = { signoff, clear, notifyNext, PERMISSION };
