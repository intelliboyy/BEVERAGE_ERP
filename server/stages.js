'use strict';
// The twelve stages of an order, derived from records. Nothing here is stored, and nobody can jump a stage.
//   key           done when                                                          who acts
//   order         the order exists                                                   MD
//   recommendation assigned, or a plant can make it                                  system
//   assignment    the order has left draft                                           MD
//   materials     a stock check is recorded (always, even when stock covers the order)   Plant Manager
//   budget        no request is draft or pending and no shortage is uncovered        Plant Manager, then Finance Head
//   purchasing    every approved request has a PO and every linked PO is received   Plant Manager
//   incoming      no received lot is in quarantine and nothing waits for a replacement  Quality Manager
//   production    linked completed work covers the quantity to produce               Plant Manager
//   laboratory    every batch of the order is released                               Quality Manager
//   dispatch      fully shipped (or closed short) and every dispatch delivered       Plant Manager
//   billing       the invoice is paid and nothing is owed on linked POs              Finance Head
//   review        settled_at is set                                                  Finance Head, MD reads
const db = require('./db');
const { locked, notFound, round3, today, unitFor } = require('./core');

const STAGES = [
  ['order', 'Order placed'], ['recommendation', 'Plant advice'], ['assignment', 'Plant assigned'], ['materials', 'Materials checked'],
  ['budget', 'Budget approved'], ['purchasing', 'Purchasing'], ['incoming', 'Materials inspected'], ['production', 'Production'],
  ['laboratory', 'Lab test'], ['dispatch', 'Dispatch'], ['billing', 'Billing and payment'], ['review', 'Final review']
].map(([key, label]) => ({ key, label }));
const KEYS = STAGES.map(s => s.key);
const DONE = new Set(['done', 'not_required']);
const PROBLEM = new Set(['blocked', 'failed', 'on_hold', 'delayed']);
const OPEN_ORDER = new Set(['confirmed', 'allocated', 'part_dispatched']);
const ACTIVE_WORK = new Set(['planned', 'released', 'in_progress']);

// Plain words for the stage that is missing, used by the guard and by the locked look.
// A stage with no real work is still passed by a person: the owner signs (order_signoffs). Only a cancelled order shows not_required.
const SIGN = {
  budget: { role: 'finance_head', label: 'Confirm no spending is needed' },
  purchasing: { role: 'site_manager', label: 'Confirm nothing to buy' },
  incoming: { role: 'quality_manager', label: 'Confirm materials in store are fit for use' },
  production: { role: 'site_manager', label: 'Confirm the order is filled from finished stock' },
  laboratory: { role: 'quality_manager', label: 'Approve the stock batches for this order' }
};
const NEED = {
  assignment: 'The Managing Director must choose the plant first',
  materials: 'The Plant Manager must check the stock first',
  budget: 'Finance must approve the budget first',
  purchasing: 'The materials must be bought and received first',
  incoming: 'Quality must inspect the delivered materials first',
  production: 'The product must be made first',
  laboratory: 'Quality must release the batches first',
  dispatch: 'The goods must be shipped and delivered first',
  billing: 'The invoice must be paid first'
};

const marks = n => Array(n).fill('?').join(',');
const iso = date => (date ? (String(date).length > 10 ? date : date + 'T00:00:00.000Z') : null);
const latest = list => list.filter(Boolean).sort().at(-1) || null;
const sum = (rows, f) => round3(rows.reduce((n, r) => n + f(r), 0));
const num = n => Number(n).toLocaleString('en-US', { maximumFractionDigits: 3 });
const money = (minor, currency) => `${currency} ${(minor / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const plain = name => String(name || '').split(' - ').at(-1);
const list = names => { const n = [...new Set(names)]; return n.length < 3 ? n.join(' and ') : `${n.slice(0, -1).join(', ')} and ${n.at(-1)}`; };
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** A date inside a sentence reads "2 Jan 2027", never 2027-01-02. */
const shortDate = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d ?? '')); return m ? `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}` : ''; };

/** Records of the given orders (null for every order), grouped for derive(). */
function collect(ids) {
  const all = ids === null;
  const at = (col, extra = '') => (all ? [extra ? `WHERE ${extra}` : '', []] : [`WHERE ${col} IN (${marks(ids.length)})${extra ? ' AND ' + extra : ''}`, ids]);
  const select = (sql, col, extra, order = '') => { const [w, p] = at(col, extra); return db.all(`${sql} ${w} ${order}`, ...p); };
  const orders = select('SELECT * FROM sales_orders', 'id');
  const lines = select('SELECT l.*, i.name item_name, i.uom, i.kind FROM so_lines l JOIN items i ON i.id = l.item_id', 'l.parent_id');
  const links = select('SELECT * FROM order_links', 'sales_order_id');
  const [rw, rp] = all ? ['WHERE sales_order_id IS NOT NULL OR id IN (SELECT entity_id FROM order_links WHERE entity=\'requests\')', []] :
    [`WHERE sales_order_id IN (${marks(ids.length)}) OR id IN (SELECT entity_id FROM order_links WHERE entity='requests' AND sales_order_id IN (${marks(ids.length)}))`, [...ids, ...ids]];
  const requests = db.all(`SELECT * FROM requests ${rw}`, ...rp);
  const poIds = [...new Set([...links.filter(l => l.entity === 'purchase_orders').map(l => l.entity_id), ...requests.map(r => r.po_id).filter(Boolean)])];
  const byIds = (sql, column, values, extra = '') => (values.length ? db.all(`${sql} WHERE ${column} IN (${marks(values.length)})${extra}`, ...values) : []);
  const pos = byIds('SELECT p.*, s.currency FROM purchase_orders p JOIN sites s ON s.id = p.site_id', 'p.id', poIds);
  const poLines = byIds('SELECT l.*, i.name item_name, i.uom FROM po_lines l JOIN items i ON i.id = l.item_id', 'l.parent_id', poIds);
  const bills = byIds('SELECT * FROM supplier_bills', 'purchase_order_id', poIds);
  const receiptLots = byIds(`SELECT DISTINCT m.ref_id po_id, l.*, i.name item_name, i.kind item_kind FROM stock_moves m JOIN lots l ON l.id = m.lot_id JOIN items i ON i.id = l.item_id`,
    'm.ref_id', poIds, " AND m.ref_type = 'purchase_orders' AND m.reason IN ('receipt', 'rejection')");
  const workIds = links.filter(l => l.entity === 'work_orders').map(l => l.entity_id);
  const works = byIds('SELECT w.*, i.name item_name, i.uom FROM work_orders w JOIN items i ON i.id = w.product_id', 'w.id', workIds);
  const workLots = byIds('SELECT l.*, i.name item_name FROM lots l JOIN items i ON i.id = l.item_id', 'l.id', works.map(w => w.lot_id).filter(Boolean));
  const lotIds = [...new Set([...receiptLots, ...workLots].map(l => l.id))];
  const inspections = byIds('SELECT * FROM inspections', 'lot_id', lotIds, ' ORDER BY id');
  const allocations = select('SELECT a.*, l.status lot_status FROM allocations a JOIN lots l ON l.id = a.lot_id', 'a.sales_order_id');
  const dispatches = select('SELECT * FROM dispatches', 'sales_order_id');
  const invoices = select('SELECT * FROM invoices', 'sales_order_id');
  const payments = db.all(`SELECT invoice_id, MAX(date) date FROM payments WHERE invoice_id IS NOT NULL GROUP BY invoice_id`);
  const [cw, cp] = at('sales_order_id');
  const checks = db.all(`SELECT sales_order_id, COUNT(*) n, MAX(at) at, SUM(ABS(counted_qty - system_qty) > 0.0005) differences FROM stock_checks ${cw} GROUP BY sales_order_id`, ...cp);
  const signoffs = select('SELECT s.*, u.name user_name FROM order_signoffs s JOIN users u ON u.id = s.user_id', 's.sales_order_id', '', 'ORDER BY s.id');
  const recipeRequests = db.all(`SELECT * FROM requests ${all ? "WHERE type = 'recipe'" : `WHERE type = 'recipe' AND sales_order_id IN (${marks(ids.length)})`} ORDER BY id`, ...(all ? [] : ids));
  const finishedIds = [...new Set(lines.filter(l => l.kind === 'finished').map(l => l.item_id))];
  const stockLots = byIds('SELECT id, code, item_id, site_id, qty FROM lots', 'item_id', finishedIds.length ? finishedIds : [0], " AND status = 'available' AND qty > 0 ORDER BY id");
  const reqIds = requests.map(r => r.id);
  const approvals = [...byIds("SELECT * FROM approvals", 'entity_id', reqIds, " AND entity = 'requests' ORDER BY id"),
    ...byIds("SELECT * FROM approvals", 'entity_id', poIds, " AND entity = 'purchase_orders' ORDER BY id")];
  const stopped = new Set(db.all('SELECT DISTINCT line_id FROM line_stops WHERE resumed_at IS NULL').map(s => s.line_id));
  const audit = db.all(`SELECT entity_id, action, MAX(at) at FROM audit_log WHERE entity = 'sales_orders' AND action IN ('create','assign','confirm','set_plant','settle','closed_short')
    ${all ? '' : `AND entity_id IN (${marks(ids.length)})`} GROUP BY entity_id, action`, ...(all ? [] : ids));
  const budgets = db.all(`SELECT entity_id, detail FROM audit_log WHERE entity = 'requests' AND action = 'budget_submit' ${reqIds.length ? `AND entity_id IN (${marks(reqIds.length)})` : 'AND 0'} ORDER BY id`, ...reqIds);
  const group = (rows, key) => { const m = new Map(); for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return m; };
  const linkOf = group(links, l => l.sales_order_id);
  const reqById = new Map(requests.map(r => [r.id, r]));
  const poById = new Map(pos.map(p => [p.id, p]));
  const workById = new Map(works.map(w => [w.id, w]));
  const lotById = new Map([...receiptLots, ...workLots].map(l => [l.id, l]));
  const linesOf = group(lines, l => l.parent_id);
  const poLinesOf = group(poLines, l => l.parent_id);
  const billsOf = group(bills, b => b.purchase_order_id);
  const lotsOfPo = group(receiptLots, l => l.po_id);
  const insOf = group(inspections, i => i.lot_id);
  const allocOf = group(allocations, a => a.sales_order_id);
  const dispOf = group(dispatches, d => d.sales_order_id);
  const invOf = new Map(invoices.map(i => [i.sales_order_id, i]));
  const payDate = new Map(payments.map(p => [p.invoice_id, p.date]));
  const checkOf = new Map(checks.map(c => [c.sales_order_id, c]));
  const approvalsOf = group(approvals, a => a.entity + ':' + a.entity_id);
  const auditOf = group(audit, a => a.entity_id);
  const signOf = group(signoffs, s => s.sales_order_id);
  const recipeOf = new Map(recipeRequests.map(r => [r.sales_order_id, r]));
  const stockOf = group(stockLots, l => l.site_id + ':' + l.item_id);
  const budgetOf = new Map(budgets.map(b => [b.entity_id, JSON.parse(b.detail || '{}')]));
  const out = new Map();
  for (const so of orders) {
    const ls = linkOf.get(so.id) || [];
    const mine = requests.filter(r => r.sales_order_id === so.id || ls.some(l => l.entity === 'requests' && l.entity_id === r.id));
    const mineIds = new Set(mine.map(r => r.id));
    const myPos = [...new Set([...ls.filter(l => l.entity === 'purchase_orders').map(l => l.entity_id), ...mine.map(r => r.po_id).filter(Boolean)])]
      .map(id => poById.get(id)).filter(Boolean);
    const myWorks = ls.filter(l => l.entity === 'work_orders').map(l => ({ ...workById.get(l.entity_id), share: l.qty })).filter(w => w.id);
    const lotsOf = lot => (insOf.get(lot.id) || []);
    out.set(so.id, {
      so, lines: linesOf.get(so.id) || [], requests: mine.map(r => ({ ...r, budget: budgetOf.get(r.id) || null, approvals: approvalsOf.get('requests:' + r.id) || [] })),
      pos: myPos.map(p => ({ ...p, lines: poLinesOf.get(p.id) || [], bills: billsOf.get(p.id) || [], lots: (lotsOfPo.get(p.id) || []).map(l => ({ ...l, inspections: lotsOf(l) })),
        approvals: approvalsOf.get('purchase_orders:' + p.id) || [] })),
      works: myWorks.map(w => ({ ...w, lot: lotById.get(w.lot_id) ? { ...lotById.get(w.lot_id), inspections: lotsOf(lotById.get(w.lot_id)) } : null, stopped: stopped.has(w.line_id) })),
      allocations: allocOf.get(so.id) || [], dispatches: dispOf.get(so.id) || [], invoice: invOf.get(so.id) || null, paidOn: payDate.get(invOf.get(so.id)?.id) || null,
      signoffs: Object.fromEntries((signOf.get(so.id) || []).map(g => [g.stage, g])), recipe: recipeOf.get(so.id) || null,
      stockLots: (linesOf.get(so.id) || []).filter(l => l.kind === 'finished').flatMap(l => stockOf.get(so.site_id + ':' + l.item_id) || []),
      check: checkOf.get(so.id) || null, events: Object.fromEntries((auditOf.get(so.id) || []).map(a => [a.action, a.at])), requestIds: mineIds
    });
  }
  return out;
}

/** Everyone who holds a role, with their plant, so a stage can name its holder. */
function people() {
  const rows = db.all(`SELECT u.id, u.name, u.site_id, u.all_sites, r.key role, r.name role_name FROM users u JOIN user_roles ur ON ur.user_id = u.id
    JOIN roles r ON r.id = ur.role_id WHERE u.active = 1 ORDER BY u.id`);
  return (role, siteId) => {
    const named = rows.filter(r => r.role === role);
    const site = named.filter(r => r.all_sites || r.site_id === siteId);
    const pick = role === 'site_manager' || role === 'supervisor' ? site : named;
    return { role: named[0]?.role_name || role, name: pick.length === 1 ? pick[0].name : null };
  };
}

/** The one derivation. `lookup` supplies plant names and the plant advice for drafts. */
function derive(f, env) {
  const { so, lines } = f;
  const currency = env.currency(so.site_id);
  const holder = (role, site = so.site_id) => env.holder(role, site);
  const who = (role, site) => { const h = holder(role, site); return h.name ? `${h.name} (${h.role})` : `the ${h.role}`; };
  const plant = plain(env.site(so.site_id));
  const ordered = sum(lines, l => l.qty);
  const shipped = sum(lines, l => l.shipped_qty);
  const uoms = new Set(lines.map(l => l.uom));
  const unit = uoms.size === 1 ? lines[0].uom : 'units';
  const product = lines.length === 1 ? lines[0].item_name : plural(lines.length, 'product');
  const what = `${num(ordered)} ${unitFor(unit, ordered)} of ${product}`;
  const cancelled = so.status === 'cancelled';
  const closed = so.status === 'dispatched';
  const draft = so.status === 'draft';
  const assigned = !draft;
  let planned = null;
  const plan = () => planned ||= (closed || cancelled ? { products: [], materials: [] } : env.plan ? env.plan(so) : require('./planning').calculate(so));
  const toProduce = () => sum(plan().products, p => p.to_produce);
  const shortages = () => plan().materials.filter(m => m.short > 0);
  // A recipe request asks for no money, so it never stands in for a budget or a purchase.
  const reqs = f.requests.filter(r => r.status !== 'cancelled' && r.type !== 'recipe');
  const pos = f.pos.filter(p => !['cancelled'].includes(p.status));
  const works = f.works.filter(w => w.status !== 'cancelled');
  const checked = !!f.check;
  const productionRequired = () => !cancelled && (works.length > 0 || toProduce() > 0);
  const purchaseObjects = reqs.length > 0 || pos.length > 0;
  const stages = {};
  const set = (key, state, spec = {}) => { stages[key] = { key, state, ...spec }; };

  set('order', 'done', { completed: f.events.create || iso(so.date), holder: null,
    sentence: cancelled ? 'The order was cancelled.' : `${env.customer(so.customer_id)} ordered ${what}${so.due_date ? `, due ${shortDate(so.due_date)}` : ''}.` });

  const advice = draft && !cancelled ? env.advice(so) : null;
  if (cancelled) {
    for (const key of KEYS.slice(1)) set(key, 'not_required', { sentence: 'The order was cancelled.' });
  } else {
    set('recommendation', assigned ? 'done' : advice && !advice.feasible ? 'blocked' : 'done', {
      completed: f.events.create || iso(so.date), holder: draft && advice && !advice.feasible ? holder('managing_director') : null,
      sentence: assigned ? 'The system compared the plants before one was chosen.' :
        advice?.feasible ? `The system recommends ${plain(advice.name)} for this order.` :
          advice ? 'No plant can make this order on time, so the Managing Director must decide what to do.' : 'The system is comparing the plants.' });
    set('assignment', assigned ? 'done' : 'in_progress', { completed: f.events.assign || f.events.confirm || f.events.set_plant || iso(so.date),
      holder: assigned ? null : holder('managing_director'),
      sentence: assigned ? `${plant} was chosen to make the order; ${who('site_manager')} looks after it.` : `${who('managing_director')} must choose the plant that makes ${what}.` });

    // From here on, a draft order has nothing to show yet.
    const gate = assigned;
    const required = gate && productionRequired();
    const carried = f.signoffs.materials?.result === 'pass';
    const counted = checked || carried;
    const recipeOpen = f.recipe?.status === 'open';
    // A stage with no real work is passed by its owner. The sign-off counts only while there is still no real work.
    const needSign = (key, spec) => {
      const given = f.signoffs[key];
      const rule = SIGN[key];
      const base = { holder: holder(rule.role), signoff: { needed: true, label: rule.label, role: holder(rule.role).role } };
      if (given?.result === 'pass') {
        set(key, 'done', { completed: given.at, holder: null, signoff: { result: 'pass', by: given.user_name, at: given.at, note: given.note || null }, sentence: spec.done });
      } else if (given?.result === 'fail') {
        set(key, 'on_hold', { ...base, blocker: `${given.user_name} did not sign`, signoff: { ...base.signoff, result: 'fail', by: given.user_name, at: given.at, note: given.note || null },
          sentence: `${given.user_name} did not sign: ${given.note}. ${who(rule.role)} must look again and sign.` });
      } else set(key, 'not_started', { ...base, sentence: spec.ask });
    };
    // materials: the plant always counts, even when finished stock covers the order
    const plantManager = holder('site_manager');
    if (counted) set('materials', 'done', { completed: f.check?.at || f.signoffs.materials?.at, sentence: `Stock was counted at ${plant}${f.check?.differences ? ` and ${plural(f.check.differences, 'difference was', 'differences were')} corrected` : ''}.` });
    else if (recipeOpen) set('materials', 'in_progress', { holder: holder('quality_manager'), waiting: true,
      lock: { key: 'recipe', label: 'New recipe', reason: 'Quality must finish the new recipe first' },
      sentence: `${who('quality_manager')} must finish the new recipe for ${what} before ${who('site_manager')} counts the stock.` });
    else set('materials', 'not_started', { holder: plantManager, sentence: gate ? `${who('site_manager')} must count the stock of ${what} at ${plant}, even if it already covers the order.` : 'The stock check follows the plant choice.' });

    // budget, purchasing and incoming: real work when something has to be bought, otherwise their owner signs
    const short = gate ? shortages() : [];
    const shortText = list(short.map(m => `${num(m.short)} ${unitFor(m.uom, m.short)} of ${m.name}`));
    const approvedRequests = reqs.filter(r => r.status === 'approved');
    const draftRequests = reqs.filter(r => r.status === 'draft');
    const pendingRequests = reqs.filter(r => r.status === 'pending_approval');
    const rejected = reqs.filter(r => r.status === 'rejected');
    const buying = gate && (purchaseObjects || short.length > 0);
    const amount = rows => rows.reduce((n, r) => n + (r.amount || 0), 0);
    const decided = latest(reqs.flatMap(r => r.approvals.map(a => a.decided_at)));
    if (!gate || !counted) set('budget', 'not_started', { holder: holder('site_manager'), sentence: 'Money for materials is asked for after the stock check.' });
    else if (!buying) needSign('budget', { ask: `${who('finance_head')} must confirm that no spending is needed for ${what}.`, done: 'Finance confirmed that no spending is needed.' });
    else if (pendingRequests.length) set('budget', 'awaiting_approval', { holder: holder('finance_head'), since: latest(pendingRequests.map(r => r.approvals.at(-1)?.at)),
      sentence: `${who('finance_head')} must decide on ${money(amount(pendingRequests), currency)} for materials.` });
    else if (draftRequests.length) set('budget', 'in_progress', { holder: holder('site_manager'),
      sentence: `${who('site_manager')} has prepared ${plural(draftRequests.length, 'purchase request')} worth ${money(amount(draftRequests), currency)} that still ${draftRequests.length === 1 ? 'needs' : 'need'} to be sent to Finance.` });
    else if (short.length) {
      const note = rejected.length ? rejected.at(-1).approvals.at(-1)?.note : null;
      set('budget', rejected.length ? 'on_hold' : 'not_started', { holder: holder('site_manager'),
        blocker: rejected.length ? 'Finance rejected the purchase request' : null,
        sentence: rejected.length ? `Finance said no to ${money(amount(rejected), currency)} for materials${note ? `: ${note}` : ''}. ${who('site_manager')} must change the request.` :
          `${plant} is short of ${shortText}. ${who('site_manager')} must ask Finance to approve buying it.` });
    } else set('budget', 'done', { completed: decided, sentence: `Finance approved ${money(amount(approvedRequests.length ? approvedRequests : reqs), currency)} for materials.` });

    // purchasing
    const awaitingPo = approvedRequests.filter(r => !r.po_id);
    const openPos = pos.filter(p => p.status !== 'received');
    const poPending = pos.filter(p => p.status === 'pending_approval');
    const poRejected = pos.filter(p => p.status === 'rejected');
    const budgetDone = DONE.has(stages.budget.state);
    if (!gate || !counted) set('purchasing', 'not_started', { holder: holder('site_manager'), sentence: 'Buying follows the budget.' });
    else if (!buying) needSign('purchasing', { ask: `${who('site_manager')} must confirm that there is nothing to buy for ${what}.`, done: 'The plant confirmed that nothing needs to be bought.' });
    else if (!budgetDone) set('purchasing', 'not_started', { holder: holder('site_manager'), sentence: 'Buying starts once Finance approves the budget.' });
    else if (awaitingPo.length) set('purchasing', 'in_progress', { holder: holder('site_manager'), waiting: false, sentence: `${who('site_manager')} must place ${plural(awaitingPo.length, 'order')} with suppliers.` });
    else if (poPending.length) set('purchasing', 'awaiting_approval', { holder: holder('finance_head'),
      sentence: `${who('finance_head')} must approve a purchase of ${money(poPending.reduce((n, p) => n + p.total, 0), currency)} to ${list(poPending.map(p => env.supplier(p.supplier_id)))}.` });
    else if (poRejected.length) set('purchasing', 'on_hold', { holder: holder('site_manager'), blocker: 'A purchase order was rejected', sentence: `The purchase to ${list(poRejected.map(p => env.supplier(p.supplier_id)))} was rejected.` });
    else if (openPos.length) set('purchasing', 'in_progress', { holder: holder('site_manager'), waiting: true, expected: openPos.map(p => p.expected_date).filter(Boolean).sort()[0],
      sentence: `Waiting for ${list(openPos.map(p => env.supplier(p.supplier_id)))} to deliver ${plural(openPos.length, 'order')}.` });
    else set('purchasing', 'done', { completed: latest(pos.flatMap(p => p.lots.map(l => iso(l.made_on)))) || decided, sentence: `All ${plural(pos.length, 'purchase')} ${pos.length === 1 ? 'was' : 'were'} received.` });

    // incoming
    const received = pos.flatMap(p => p.lots.map(l => ({ ...l, po: p })));
    const quarantined = received.filter(l => l.status === 'quarantine');
    const failedIn = quarantined.filter(l => l.inspections.at(-1)?.result === 'fail');
    const waitingReplacement = received.filter(l => l.status === 'blocked' && l.po.status !== 'received');
    if (!gate || !counted) set('incoming', 'not_started', { holder: holder('quality_manager'), sentence: 'Materials are inspected when they arrive.' });
    else if (!buying) needSign('incoming', { ask: `${who('quality_manager')} must confirm that the materials in store are fit for use for ${what}.`, done: 'Quality confirmed that the materials in store are fit for use.' });
    else if (failedIn.length) set('incoming', 'failed', { holder: holder('quality_manager'), blocker: 'A delivery failed inspection',
      sentence: `A delivery of ${list(failedIn.map(l => l.item_name))} failed inspection; ${who('quality_manager')} must reject it so the supplier can replace it.` });
    else if (quarantined.length) set('incoming', 'in_progress', { holder: holder('quality_manager'),
      sentence: `${who('quality_manager')} must inspect ${plural(quarantined.length, 'delivery', 'deliveries')} of ${list(quarantined.map(l => l.item_name))}.` });
    else if (waitingReplacement.length) set('incoming', 'blocked', { holder: holder('site_manager'), blocker: 'A rejected delivery is waiting for a replacement',
      sentence: `${list(waitingReplacement.map(l => l.item_name))} was rejected; waiting for ${list(waitingReplacement.map(l => env.supplier(l.po.supplier_id)))} to send a replacement.` });
    else if (!received.length && (!pos.length || pos.some(p => p.status !== 'received'))) set('incoming', 'not_started', { holder: holder('quality_manager'), sentence: 'Materials are inspected when they arrive.' });
    else set('incoming', 'done', { completed: latest(received.flatMap(l => l.inspections.map(i => iso(i.date)))), sentence: 'All delivered materials passed inspection.' });

    // production
    const completedWorks = works.filter(w => w.status === 'completed');
    const runningWorks = works.filter(w => ACTIVE_WORK.has(w.status));
    const stopped = runningWorks.some(w => w.status === 'in_progress' && w.stopped);
    const good = sum(completedWorks, w => w.qty_good);
    if (!gate || !counted) set('production', 'not_started', { holder: holder('site_manager'), sentence: 'Production follows the plant choice and the stock check.' });
    else if (!required) needSign('production', { ask: `${who('site_manager')} must confirm that ${what} is filled from finished stock.`, done: 'The plant confirmed that the order is filled from finished stock.' });
    else if (!works.length) set('production', 'not_started', { holder: holder('site_manager'), sentence: `${who('site_manager')} must make ${num(toProduce())} ${unitFor(unit, toProduce())} of ${product}.` });
    else if (stopped) set('production', 'on_hold', { holder: holder('site_manager'), blocker: 'A production line is stopped', sentence: 'The production line is stopped.' });
    else if (!runningWorks.length && toProduce() === 0) set('production', 'done', { completed: latest(completedWorks.map(w => iso(w.completed_on))), sentence: `${num(good)} ${unitFor(unit, good)} of ${product} ${good === 1 ? 'was' : 'were'} made.` });
    else set('production', 'in_progress', { holder: holder('site_manager'), expected: runningWorks.map(w => w.planned_end || w.planned_date).filter(Boolean).sort()[0],
      sentence: runningWorks.length ? `Production is under way: ${num(good)} of ${num(sum(works, w => w.qty_planned))} ${unitFor(unit, sum(works, w => w.qty_planned))} made.` :
        `${num(good)} ${unitFor(unit, good)} ${good === 1 ? 'was' : 'were'} made but ${num(toProduce())} more ${toProduce() === 1 ? 'is' : 'are'} needed; ${who('site_manager')} must plan more.` });

    // laboratory
    const batches = completedWorks.map(w => w.lot).filter(Boolean);
    const judged = batches.map(l => {
      const last = l.inspections.at(-1);
      return last?.result === 'fail' && l.status !== 'blocked' ? 'failed' : l.status === 'blocked' ? 'blocked' : l.status === 'available' ? 'done' : last ? 'in_progress' : 'not_started';
    });
    const stockBatches = f.stockLots.length ? list(f.stockLots.slice(0, 3).map(l => `${l.code} (${num(l.qty)} ${unitFor(unit, l.qty)})`)) + (f.stockLots.length > 3 ? ` and ${f.stockLots.length - 3} more` : '') : 'the batches in store';
    if (!gate || !counted) set('laboratory', 'not_started', { holder: holder('quality_manager'), sentence: 'Batches are tested once they are made.' });
    else if (!required) needSign('laboratory', { ask: `${who('quality_manager')} must approve ${stockBatches} for ${what}.`, done: `Quality approved ${stockBatches} for this order.` });
    else if (judged.includes('failed')) set('laboratory', 'failed', { holder: holder('quality_manager'), blocker: 'A batch failed its test', sentence: `A batch failed its test; ${who('quality_manager')} must block it or test it again.` });
    else if (judged.includes('blocked')) set('laboratory', 'blocked', { holder: holder('quality_manager'), blocker: 'A batch is blocked', sentence: 'A batch was blocked and cannot be shipped.' });
    else if (batches.length && judged.every(j => j === 'done')) set('laboratory', 'done', { completed: latest(batches.flatMap(l => l.inspections.map(i => iso(i.date)))), sentence: `${plural(batches.length, 'batch', 'batches')} passed the test and ${batches.length === 1 ? 'was' : 'were'} released.` });
    else if (!batches.length) set('laboratory', 'not_started', { holder: holder('quality_manager'), sentence: 'Quality tests each batch once it is made.' });
    else set('laboratory', 'in_progress', { holder: holder('quality_manager'), sentence: `${who('quality_manager')} must test and release ${plural(judged.filter(j => j !== 'done').length, 'batch', 'batches')}.` });

    // dispatch
    const undelivered = f.dispatches.filter(d => d.status !== 'delivered');
    const unbilled = shipped > 0 && !f.invoice;
    if (!gate) set('dispatch', 'not_started', { sentence: 'Shipping follows the plant choice.' });
    else if (closed && !undelivered.length) set('dispatch', 'done', { completed: latest(f.dispatches.map(d => iso(d.delivered_on || d.date))) || f.events.closed_short, sentence: `All ${num(shipped)} ${unitFor(unit, shipped)} ${shipped === 1 ? 'was' : 'were'} delivered.` });
    else if (closed || f.dispatches.length) set('dispatch', 'in_progress', { holder: holder('site_manager'), expected: so.due_date, waiting: closed,
      sentence: closed ? `${plural(undelivered.length, 'delivery', 'deliveries')} still ${undelivered.length === 1 ? 'needs' : 'need'} to be confirmed as received.` :
        `${num(shipped)} of ${num(ordered)} ${unitFor(unit, ordered)} shipped${unbilled ? ', not yet invoiced' : ''}.` });
    else set('dispatch', 'not_started', { holder: holder('site_manager'), expected: so.due_date, sentence: `${who('site_manager')} must reserve stock and ship ${what}.` });

    // billing
    const owed = pos.reduce((n, p) => n + Math.max(0, p.received_value - p.paid), 0);
    const inv = f.invoice;
    const paid = !!inv && inv.paid >= inv.total;
    if (!gate) set('billing', 'not_started', { sentence: 'The invoice follows the last shipment.' });
    else if (!inv) set('billing', 'not_started', { holder: holder('finance_head'), sentence: 'The invoice is issued once the last shipment leaves.' });
    else if (!paid) set('billing', 'in_progress', { holder: holder('finance_head'), expected: inv.due_date, waiting: true,
      sentence: `${env.customer(so.customer_id)} still owes ${money(inv.total - inv.paid, inv.currency || currency)}.` });
    else if (owed > 0) set('billing', 'in_progress', { holder: holder('finance_head'), sentence: `${who('finance_head')} still has to pay suppliers ${money(owed, currency)}.` });
    else set('billing', 'done', { completed: iso(f.paidOn) || iso(inv.date), sentence: 'The customer paid in full and nothing is owed to suppliers.' });

    // review
    if (so.settled_at) set('review', 'done', { completed: so.settled_at, sentence: 'Finance settled the order.' });
    else set('review', gate && closed && stages.dispatch.state === 'done' && stages.billing.state === 'done' ? 'in_progress' : 'not_started', { holder: holder('finance_head'),
      sentence: closed && stages.billing.state === 'done' && stages.dispatch.state === 'done' ? `${who('finance_head')} must settle the order; the Managing Director then reads the result.` : 'The final review follows dispatch and payment.' });
  }

  for (const key of ['budget', 'purchasing', 'billing']) if (stages[key]) stages[key].money = true;
  const day = today();
  const order = KEYS.map(key => {
    const s = stages[key];
    let state = s.state;
    if (state === 'in_progress' && s.expected && s.expected < day) state = 'delayed';
    if (state === 'not_started' && key === 'dispatch' && !cancelled && so.due_date && so.due_date < day && assigned) state = 'delayed';
    return { ...s, label: STAGES[KEYS.indexOf(key)].label, state };
  });
  const atIndex = cancelled ? -1 : order.findIndex(s => !DONE.has(s.state));
  const at = atIndex < 0 ? null : order[atIndex];
  for (const [i, s] of order.entries()) {
    if (s.lock && !DONE.has(s.state)) { s.look = 'locked'; s.locked_by = s.lock; }
    else if (DONE.has(s.state)) s.look = s.state === 'done' ? 'done' : 'not_needed';
    else if (PROBLEM.has(s.state)) s.look = 'problem';
    else if (s.state === 'awaiting_approval') s.look = 'waiting';
    else if (atIndex >= 0 && i > atIndex && s.state === 'not_started') {
      s.look = 'locked';
      s.locked_by = { key: at.key, label: at.label, reason: at.lock?.reason || NEED[at.key] || `${at.label} comes first` };
    } else s.look = s.waiting ? 'waiting' : 'now';
    s.holder = s.look === 'done' || s.look === 'not_needed' ? null : s.holder || null;
    const prior = order.slice(0, i).map(p => p.completed).filter(Boolean).sort().at(-1);
    s.since = s.look === 'done' ? s.completed || null : s.look === 'locked' ? null : s.since || prior || order[0].completed || null;
    if (s.since) s.since = iso(s.since);
    if (s.completed) s.completed = iso(s.completed);
  }
  return { stages: order, at, atIndex, advice, plan };
}

function environment() {
  const sites = new Map(db.all('SELECT id, name, currency FROM sites').map(s => [s.id, s]));
  const customers = new Map(db.all('SELECT id, name FROM customers').map(c => [c.id, c.name]));
  const suppliers = new Map(db.all('SELECT id, name FROM suppliers').map(s => [s.id, s.name]));
  const holder = people();
  return {
    site: id => sites.get(id)?.name || 'the plant', currency: id => sites.get(id)?.currency || require('./fx').base(),
    customer: id => customers.get(id) || 'The customer', supplier: id => suppliers.get(id) || 'the supplier', holder,
    advice: () => null
  };
}

/** Every stage of the given orders. `env.advice(order)` may supply the plant advice for drafts. */
function stagesFor(ids, env = environment()) {
  const facts = collect(ids);
  return new Map([...facts].map(([id, f]) => [id, { facts: f, ...derive(f, env) }]));
}

/** Throws 409 stage_locked unless every stage up to and including `key` is done or not needed. */
function assertStage(order, key) {
  const id = typeof order === 'object' ? order.id : Number(order);
  if (!KEYS.includes(key)) throw new Error('Unknown stage ' + key);
  const status = db.val('SELECT status FROM sales_orders WHERE id = ?', id);
  if (!status) throw notFound();
  if (status === 'cancelled') throw locked('The order was cancelled');
  if (key === 'assignment') {
    if (status === 'draft') throw locked(NEED.assignment);
    return;
  }
  const model = stagesFor([id]).get(id);
  const missing = model.stages.slice(0, KEYS.indexOf(key) + 1).find(s => !DONE.has(s.state) && s.key !== 'recommendation');
  if (missing) throw locked(missing.lock?.reason || NEED[missing.key] || `${missing.label} comes first`);
}

/** Orders a request, purchase order or work order belongs to. */
function linkedOrders(entity, row) {
  const ids = db.all('SELECT sales_order_id id FROM order_links WHERE entity = ? AND entity_id = ?', entity, row.id).map(r => r.id);
  if (entity === 'requests' && row.sales_order_id) ids.push(row.sales_order_id);
  if (entity === 'purchase_orders') ids.push(...db.all('SELECT sales_order_id id FROM requests WHERE po_id = ? AND sales_order_id IS NOT NULL', row.id).map(r => r.id));
  return [...new Set(ids)];
}

/** The first stage of an order that is not done, as a key (null once everything is). */
const stageOf = id => stagesFor([Number(id)]).get(Number(id))?.at?.key || null;

module.exports = { linkedOrders, STAGES, KEYS, DONE, NEED, collect, derive, environment, stagesFor, assertStage, stageOf, people };
