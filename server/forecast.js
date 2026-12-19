'use strict';
/* GET /api/forecast/demand?months=3&site=&product=&growth_pct=0   (read only; never writes)
 *
 * Response `data` (quantities in product units, money in major units of `currency`, dates YYYY-MM-DD, months YYYY-MM):
 * {
 *   as_of, currency, cost_visible: bool,
 *   coverage: 'ok' | 'partial' | 'insufficient',   // ok: every product has >= 6 months of shipped history
 *   method: string,                                  // plain-language rule, includes "planned demand = larger of confirmed and forecast"
 *   scope: { site_id|null, months, growth_pct },
 *   history:   [{ product_id, product, uom, month, qty, partial? }],    // shipped per month (dispatch lines); partial = current month so far
 *   confirmed: [{ product_id, product, uom, month, qty, orders, earliest_due }], // unshipped open order qty by due month
 *   forecast:  [{ product_id, product, uom, month, basis: 'forecast'|'scenario'|'confirmed only',
 *                 label, history_months, qty, low|null, high|null,        // low/high null when not defensible
 *                 confirmed, shipped_to_date, planned }],                 // planned = max(confirmed, qty - shipped_to_date)
 *   error:     { mape: pct|null, tested, by_product: [{ product_id, product, mape|null, tested }],
 *                backtest: [{ product_id, product, month, actual, predicted }] },   // each prediction uses only earlier months
 *   plan:      [{ product_id, product, uom, month, planned_demand, reserved, free_stock, open_production, net_production,
 *                 plant: {id,name}|null, line: {id,name,rated_per_hour}|null, production_days, need_by, start_by,
 *                 earliest_ready, late: bool, blockers: [string], sources: [string] }],     // "make"
 *   buy:       [{ item_id, name, uom, site: {id,name}, month, need, usable, inbound, short, moq, buy_qty, lead_days,
 *                 order_by, late: bool, supplier: {id,name}|null, est_cost|null, sources: [string] }],
 *   assumptions: [string]
 * }
 * est_cost is null unless the caller holds inventory.cost.view for that plant.
 */
const db = require('./db');
const domain = require('./domain');
const rbac = require('./rbac');
const fx = require('./fx');
const { bad, round3, today, addDays } = require('./core');
const po = require('./plant-options');

const OPEN_ORDER = "('confirmed','allocated','part_dispatched')";
const OPEN_WO = "('planned','released','in_progress')";
const MIN_MONTHS = 6;
const TREND_MONTHS = 12;

const monthOf = d => d.slice(0, 7);
const addMonths = (ym, n) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1 + n, 1)).toISOString().slice(0, 7);
const monthEnd = ym => addDays(addMonths(ym, 1) + '-01', -1);
const gap = (a, b) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));
const avg = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);

/** Fits only the months it is given: trailing level x seasonal index (12+ months), plus a capped trend (12+ months). */
function fit(series) {
  const n = series.length;
  const mean = avg(series.map(p => p.qty));
  const index = new Map();
  if (n >= TREND_MONTHS && mean > 0) {
    const by = new Map();
    for (const p of series) by.set(p.month.slice(5), [...(by.get(p.month.slice(5)) || []), p.qty]);
    const raw = new Map([...by].map(([m, v]) => [m, avg(v) / mean]));
    const norm = avg([...raw.values()]);
    for (const [m, v] of raw) index.set(m, v / norm);
  }
  const idx = month => index.get(month.slice(5)) || 1;
  const flat = series.map(p => p.qty / idx(p.month));
  const level = avg(flat.slice(-3));
  let slope = 0;
  if (n >= TREND_MONTHS) {
    const y = flat.slice(-TREND_MONTHS);
    const mx = (y.length - 1) / 2, my = avg(y);
    slope = y.reduce((s, v, i) => s + (i - mx) * (v - my), 0) / y.reduce((s, _, i) => s + (i - mx) ** 2, 0);
    slope = Math.max(-0.05 * level, Math.min(0.05 * level, slope));
  }
  const last = series[n - 1].month;
  return { predict: month => Math.max(0, (level + slope * gap(last, month)) * idx(month)) };
}

/** Predicts each month from the months before it only. */
function backtest(series) {
  const rows = [];
  for (let t = MIN_MONTHS; t < series.length; t++) {
    rows.push({ month: series[t].month, actual: series[t].qty, predicted: Math.round(fit(series.slice(0, t)).predict(series[t].month)) });
  }
  return rows;
}
const ape = r => Math.abs(r.actual - r.predicted) / r.actual;
const pct = errors => (errors.length >= 3 ? Math.round(avg(errors) * 1000) / 10 : null);

function number(value, name, min, max, fallback) {
  if (value === undefined || value === '' || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw bad(`${name} must be between ${min} and ${max}`);
  return n;
}

function demand(ctx, query = {}) {
  const user = ctx.user;
  const months = Math.round(number(query.months, 'months', 1, 12, 3));
  const growth = number(query.growth_pct, 'growth_pct', -90, 300, 0);
  const org = ['finance.statements.view', 'sales.sales_orders.view', 'production.work_orders.view'].some(p => rbac.scopes(user, p).has('org'));
  let site = null;
  if (!org) site = user.site_id;
  else if (query.site) {
    site = Number(query.site);
    if (!db.get('SELECT 1 FROM sites WHERE id=?', site)) throw bad('Unknown plant');
  }
  let only = null;
  if (query.product) {
    only = Number(query.product);
    if (!db.get("SELECT 1 FROM items WHERE id=? AND kind='finished'", only)) throw bad('Unknown product');
  }
  const date = today();
  const current = monthOf(date);
  const lastComplete = addMonths(current, -1);
  const sites = db.all('SELECT * FROM sites ORDER BY id').filter(s => site == null || s.id === site);
  const items = new Map(db.all("SELECT id,name,uom FROM items WHERE kind='finished'").map(i => [i.id, i]));
  const wanted = r => items.has(r.item_id) && (only == null || r.item_id === only);
  const shipped = db.all(`SELECT l.item_id, substr(d.date,1,7) month, ROUND(SUM(x.qty),3) qty FROM dispatch_lines x
    JOIN dispatches d ON d.id=x.dispatch_id JOIN so_lines l ON l.id=x.so_line_id WHERE (? IS NULL OR d.site_id=?)
    GROUP BY 1,2 ORDER BY 1,2`, site, site).filter(wanted);
  const open = db.all(`SELECT l.item_id, CASE WHEN COALESCE(s.due_date,s.date) < ? THEN ? ELSE substr(COALESCE(s.due_date,s.date),1,7) END month,
    ROUND(SUM(l.qty-l.shipped_qty),3) qty, COUNT(DISTINCT s.id) orders, MIN(CASE WHEN COALESCE(s.due_date,s.date) < ? THEN ? ELSE COALESCE(s.due_date,s.date) END) earliest_due
    FROM so_lines l JOIN sales_orders s ON s.id=l.parent_id WHERE s.status IN ${OPEN_ORDER} AND l.qty>l.shipped_qty AND (? IS NULL OR s.site_id=?)
    GROUP BY 1,2 ORDER BY 1,2`, current + '-01', current, current + '-01', date, site, site).filter(wanted);

  const productIds = [...new Set([...shipped.map(r => r.item_id), ...open.map(r => r.item_id)])].sort((a, b) => a - b);
  const horizon = Array.from({ length: months }, (_, i) => addMonths(current, i));
  const out = { as_of: date, currency: fx.base(), cost_visible: false, coverage: 'insufficient', method: '',
    scope: { site_id: site, months, growth_pct: growth }, history: [], confirmed: [], forecast: [],
    error: { mape: null, tested: 0, by_product: [], backtest: [] }, plan: [], buy: [], assumptions: [] };
  const allErrors = [];
  const coverage = [];
  const forecastBy = new Map();

  for (const pid of productIds) {
    const item = items.get(pid);
    const mine = shipped.filter(r => r.item_id === pid);
    const byMonth = new Map(mine.map(r => [r.month, r.qty]));
    const first = mine.find(r => r.month <= lastComplete);
    const series = [];
    if (first) for (let m = first.month; m <= lastComplete; m = addMonths(m, 1)) series.push({ month: m, qty: byMonth.get(m) || 0 });
    const base = { product_id: pid, product: item.name, uom: item.uom };
    for (const p of series) out.history.push({ ...base, month: p.month, qty: p.qty });
    if (byMonth.get(current)) out.history.push({ ...base, month: current, qty: byMonth.get(current), partial: true });
    for (const r of open.filter(r => r.item_id === pid)) out.confirmed.push({ ...base, month: r.month, qty: r.qty, orders: r.orders, earliest_due: r.earliest_due });

    const enough = series.length >= MIN_MONTHS;
    coverage.push(enough);
    const model = enough ? fit(series) : null;
    const scenario = !enough && series.length ? avg(series.map(p => p.qty)) : null;
    const rows = enough ? backtest(series) : [];
    const errors = rows.filter(r => r.actual > 0).map(ape);
    allErrors.push(...errors);
    for (const r of rows) out.error.backtest.push({ ...base, month: r.month, actual: r.actual, predicted: r.predicted });
    out.error.by_product.push({ product_id: pid, product: item.name, mape: pct(errors), tested: errors.length });
    const rel = rows.filter(r => r.actual > 0).map(r => ((r.actual - r.predicted) / Math.max(r.predicted, 1)) ** 2);
    const band = rel.length >= 3 ? 1.28 * Math.sqrt(avg(rel)) : null;

    horizon.forEach((month, i) => {
      const k = 1 + growth / 100;
      const raw = model ? model.predict(month) * k : scenario != null ? scenario * k : 0;
      const confirmed = round3(open.filter(r => r.item_id === pid && r.month === month).reduce((s, r) => s + r.qty, 0));
      const done = month === current ? (byMonth.get(current) || 0) : 0;
      const qty = Math.round(raw);
      const f = { ...base, month, basis: model ? 'forecast' : scenario != null ? 'scenario' : 'confirmed only',
        label: model ? 'Forecast' : scenario != null ? `Scenario only: ${series.length} months of history, fewer than ${MIN_MONTHS}` : 'No shipped history: confirmed orders only',
        history_months: series.length, qty,
        low: model && band != null ? Math.max(0, Math.round(raw * (1 - band * Math.sqrt(i + 1)))) : null,
        high: model && band != null ? Math.round(raw * (1 + band * Math.sqrt(i + 1))) : null,
        confirmed, shipped_to_date: round3(done), planned: round3(Math.max(confirmed, qty - done)) };
      out.forecast.push(f);
      forecastBy.set(pid + ':' + month, f);
    });
  }

  out.coverage = !coverage.length || coverage.every(c => !c) ? 'insufficient' : coverage.every(Boolean) ? 'ok' : 'partial';
  out.error.tested = allErrors.length;
  out.error.mape = pct(allErrors);
  out.method = 'Expected sales = average of the last 3 months of shipments x seasonal index (needs 12+ months) plus a capped trend (needs 12+ months). '
    + `With fewer than ${MIN_MONTHS} months the figure is a scenario, not a forecast. `
    + 'Planned demand = the larger of confirmed open orders and forecast, so the same units are never counted twice. '
    + 'The error is a rolling one-month-ahead back-test that only uses earlier months.';
  plan(ctx, out, { productIds, items, sites, horizon, forecastBy, open });
  return out;
}

function plan(ctx, out, { productIds, items, sites, horizon, forecastBy, open }) {
  const date = today();
  const siteIds = sites.map(s => s.id);
  const inSites = ` IN (${siteIds.length ? siteIds.join(',') : 0})`;
  const showCost = rbac.can(ctx.user, 'inventory.cost.view');
  out.cost_visible = showCost && sites.some(s => domain.covers(ctx.user, 'inventory.cost.view', { site_id: s.id }));
  const needs = new Map();
  const lineExtra = {};

  for (const pid of productIds) {
    const item = items.get(pid);
    let free = sites.reduce((s, x) => s + po.freeStock(pid, x.id), 0);
    let openProduction = db.val(`SELECT COALESCE(SUM(qty_planned),0) FROM work_orders WHERE product_id=? AND status IN ${OPEN_WO} AND site_id${inSites}`, pid);
    const reservedBy = db.all(`SELECT substr(COALESCE(s.due_date,s.date),1,7) month, SUM(a.qty) qty FROM allocations a JOIN lots l ON l.id=a.lot_id
      JOIN sales_orders s ON s.id=a.sales_order_id WHERE l.item_id=? AND s.status IN ${OPEN_ORDER} AND s.site_id${inSites} GROUP BY 1`, pid);
    const recipe = po.recipeOf(pid);
    for (const month of horizon) {
      const f = forecastBy.get(pid + ':' + month);
      if (!f || !f.planned) continue;
      // Overdue and current-month orders sit in the first month.
      const held = reservedBy.filter(r => (month === horizon[0] ? r.month <= month : r.month === month)).reduce((s, r) => s + r.qty, 0);
      const reserved = Math.min(f.confirmed, round3(held));
      let need = Math.max(0, f.planned - reserved);
      const useFree = Math.min(free, need);
      free = round3(free - useFree);
      need = round3(need - useFree);
      const useOpen = Math.min(openProduction, need);
      openProduction = round3(openProduction - useOpen);
      need = round3(need - useOpen);
      const confirmedDrives = f.confirmed >= f.qty - f.shipped_to_date;
      const due = open.filter(r => r.item_id === pid && r.month === month).map(r => r.earliest_due).sort()[0];
      const needBy = confirmedDrives && due ? due : monthEnd(month);
      const row = { product_id: pid, product: item.name, uom: item.uom, month, planned_demand: f.planned, reserved: round3(reserved),
        free_stock: round3(useFree), open_production: round3(useOpen), net_production: need, plant: null, line: null, production_days: 0,
        need_by: needBy, start_by: null, earliest_ready: null, late: false, blockers: [],
        sources: [`${f.basis === 'forecast' ? 'Forecast' : f.basis === 'scenario' ? 'Scenario' : 'No history'} ${f.qty}, confirmed ${f.confirmed}`,
          `Stock not reserved and not expired: ${round3(useFree)} used`, `Open production: ${round3(useOpen)} used`] };
      if (need > 0) {
        if (!recipe) row.blockers.push('No approved recipe');
        let pick = null;
        for (const s of sites) {
          const best = po.bestLine(s.id, need, date, lineExtra);
          if (best && (!pick || best.ready < pick.best.ready)) pick = { site: s, best };
        }
        if (!pick) row.blockers.push('No production line with a rated speed');
        else {
          const { site: s, best } = pick;
          lineExtra[best.line.id] = (lineExtra[best.line.id] || 0) + best.needed_days;
          Object.assign(row, { plant: { id: s.id, name: s.name }, production_days: round3(best.needed_days),
            line: { id: best.line.id, name: best.line.name, rated_per_hour: best.line.rated_per_hour },
            start_by: po.subWorkDays(needBy, Math.ceil(best.needed_days)), earliest_ready: best.ready, late: best.ready > needBy });
          if (row.late) row.blockers.push(`Earliest ready ${best.ready} is after ${needBy}`);
          row.sources.push(`Line ${best.line.name}: ${best.line.rated_per_hour}/hour, ${po.HOURS_PER_DAY}-hour days, Monday to Saturday`);
          if (recipe) {
            row.sources.push(`Approved recipe version ${recipe.version.version_no}`);
            for (const n of po.needsFor(recipe, need)) {
              const key = n.item_id + ':' + s.id;
              const entry = needs.get(key) || { n, site: s, parts: [] };
              entry.parts.push({ month, need: n.need, start_by: row.start_by, product: item.name });
              needs.set(key, entry);
            }
          }
        }
      }
      out.plan.push(row);
    }
  }

  for (const { n, site: s, parts } of needs.values()) {
    const committed = po.committed(s.id);
    let usable = Math.max(0, round3(domain.onHand(n.item_id, s.id) - (committed.get(n.item_id) || 0)));
    let inboundLeft = po.inbound(n.item_id, s.id).qty;
    const supplier = db.get('SELECT id,name FROM suppliers WHERE id=?', n.supplier_id ?? 0)
      || db.get(`SELECT s.id,s.name FROM po_lines l JOIN purchase_orders p ON p.id=l.parent_id JOIN suppliers s ON s.id=p.supplier_id
        WHERE l.item_id=? ORDER BY p.id DESC LIMIT 1`, n.item_id);
    const costOk = showCost && domain.covers(ctx.user, 'inventory.cost.view', { site_id: s.id });
    const byMonth = new Map();
    for (const p of parts) {
      const m = byMonth.get(p.month) || { need: 0, start_by: p.start_by, products: [] };
      m.need = round3(m.need + p.need);
      if (p.start_by < m.start_by) m.start_by = p.start_by;
      m.products.push(p.product);
      byMonth.set(p.month, m);
    }
    for (const [month, m] of [...byMonth].sort()) {
      const fromStock = Math.min(usable, m.need);
      usable = round3(usable - fromStock);
      const fromInbound = Math.min(inboundLeft, round3(m.need - fromStock));
      inboundLeft = round3(inboundLeft - fromInbound);
      const short = round3(m.need - fromStock - fromInbound);
      if (short <= 0) continue;
      const moq = n.moq > 0 ? n.moq : 1;
      const buyQty = round3(Math.ceil(short / moq - 1e-9) * moq);
      const orderBy = addDays(m.start_by, -(n.lead_days || 0));
      out.buy.push({ item_id: n.item_id, name: n.name, uom: n.uom, site: { id: s.id, name: s.name }, month, need: m.need,
        usable: round3(fromStock), inbound: round3(fromInbound), short, moq, buy_qty: buyQty, lead_days: n.lead_days || 0,
        order_by: orderBy, late: orderBy < date, supplier: supplier || null, est_cost: costOk ? Math.round(buyQty * n.std_cost) / 100 : null,
        sources: [`Approved recipe for ${[...new Set(m.products)].join(', ')}`, `Usable stock ${round3(fromStock)}`, `Open receipts ${round3(fromInbound)}`,
          `Minimum order ${moq}, lead time ${n.lead_days || 0} days`] });
    }
  }
  out.buy.sort((a, b) => a.order_by.localeCompare(b.order_by) || a.item_id - b.item_id);
  out.assumptions = [
    `Figures are as of ${date}; nothing is written.`,
    'History is quantity shipped on dispatch lines, by dispatch month. The current month is shown but not used to fit the forecast.',
    'Confirmed demand is unshipped quantity on confirmed, allocated and part-dispatched orders, by due month. Overdue orders count in the current month.',
    'The current month forecast is reduced by what has already shipped this month before it is compared with confirmed orders.',
    'Stock counts only available (released) lots that are not expired and not reserved by open orders. Units reserved for confirmed orders reduce the confirmed demand they cover.',
    'Open production is planned, released and in-progress work order quantity; it is used against the earliest months first.',
    `Capacity: line rated speed x ${po.HOURS_PER_DAY} hours a day, Monday to Saturday, after work already queued on the line.`,
    'The suggested plant is the one whose line finishes soonest. Start-by counts back from the earliest confirmed due date (or month end) by the production days.',
    'Materials use the approved recipe version. Usable stock is on-hand less other open work orders; open receipts are open purchase order lines. Utilities are not bought.',
    'Buy quantity is rounded up to the item minimum order; order-by is start-by less the item lead time; cost is standard cost and shown only with inventory.cost.view.'
  ];
}

module.exports = { demand };
