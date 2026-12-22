'use strict';
// Freight that brings purchased goods to the plant. The plant manager estimates it and approves it on the spot, even while the goods are not in stock;
// Finance deducts it from the bank later, with the amount the carrier really charged. It lives in the expenses table, so every money page already counts it.
const db = require('./db');
const geo = require('./destinations');
const rbac = require('./rbac');
const crud = require('./crud');
const domain = require('./domain');
const rates = require('../config/freight.json');
const { bad, conflict, forbidden, notFound, nextNumber, today, audit, notify } = require('./core');

const KIND = 'inbound_freight';
const ACCOUNT = '5650';
const VAT_INPUT = '1320';
const VAT_RATE = 16;
const TRUCK_L_PER_100KM = 32;
const HANDLING_CDF_PER_KG = 14;
const MAX_MINOR = 1e13;

const mayApprove = (ctx, so) => domain.covers(ctx.user, 'finance.expenses.create', so);
const minor = value => Math.round(Number(value) * 100);
const vatOf = (net, on) => (on ? Math.round(net * VAT_RATE / 100) : 0);

/** Suppliers and the load still expected for the order, so the form opens already filled in. */
function expected(so) {
  const rows = db.all(`SELECT r.id, r.number, r.qty, r.status, r.supplier_id, i.name item, i.uom, i.kind, COALESCE(s.name, qs.name) supplier, COALESCE(r.supplier_id, q.supplier_id) carrier_from
    FROM requests r LEFT JOIN items i ON i.id = r.item_id LEFT JOIN suppliers s ON s.id = r.supplier_id LEFT JOIN request_quotes q ON q.id = r.quote_id LEFT JOIN suppliers qs ON qs.id = q.supplier_id
    WHERE r.type = 'material' AND r.status NOT IN ('rejected', 'cancelled') AND (r.sales_order_id = ? OR r.id IN (SELECT entity_id FROM order_links WHERE entity = 'requests' AND sales_order_id = ?)) ORDER BY r.id`, so.id, so.id);
  return rows.map(r => ({ request_id: r.id, request: r.number, item: r.item, qty: r.qty, uom: r.uom, status: r.status, supplier_id: r.carrier_from, supplier: r.supplier, kg: Math.round((r.qty || 0) * (r.uom === 'kg' ? 1 : rates.kg_per_unit[r.uom] ?? rates.kg_per_unit.default)) }));
}

/** A cost worked out from distance and weight. The plant manager may change the figure. */
function suggest(ctx, so, query = {}) {
  if (!mayApprove(ctx, so)) throw forbidden();
  const goods = expected(so);
  const kg = Number(query.kg) > 0 ? Number(query.kg) : goods.reduce((s, g) => s + g.kg, 0);
  const supplierId = Number(query.supplier_id) || goods.find(g => g.supplier_id)?.supplier_id || null;
  const suppliers = db.all('SELECT id, name, city FROM suppliers ORDER BY name');
  const supplier = suppliers.find(s => s.id === supplierId);
  const from = supplier && geo.point(supplier), to = geo.point(db.get('SELECT city, lat, lon FROM sites WHERE id = ?', so.site_id));
  const out = { goods, suppliers, supplier_id: supplierId, kg, vat_rate: VAT_RATE, distance_km: null, amount: null, breakdown: [] };
  if (!from || !to || !kg) return out;
  const km = Math.round(geo.km(from, to) * rates.road_factor * 10) / 10;
  const litres = km * TRUCK_L_PER_100KM / 100;
  const lines = [['Fuel', litres * rates.fuel_cdf_per_l, `${Math.round(litres)} L`], ['Driver', km * rates.driver_cdf_per_km, `${km} km`], ['Tolls', km * rates.toll_cdf_per_km, `${km} km`], ['Wear', km * rates.wear_cdf_per_km, `${km} km`], ['Loading and unloading', kg * HANDLING_CDF_PER_KG, `${kg} kg`]];
  const base = lines.reduce((s, l) => s + l[1], 0);
  const breakdown = [...lines, ['Risk allowance', base * rates.risk_fraction, `${rates.risk_fraction * 100}%`]].map(([label, amount, how]) => ({ label, amount: Math.round(amount), how }));
  return { ...out, distance_km: km, breakdown, amount: breakdown.reduce((s, l) => s + l.amount, 0) };
}

/** Estimated and approved in one step by the plant. The budget is booked at once; the bank is untouched until Finance deducts it. */
function approve(ctx, so, body = {}) {
  if (!mayApprove(ctx, so)) throw forbidden();
  if (so.settled_at || so.status === 'cancelled') throw conflict('This order is closed');
  const amount = minor(body.amount);
  if (!(amount > 0) || amount > MAX_MINOR) throw bad('Enter the freight amount');
  const supplier = Number(body.supplier_id) || null;
  if (supplier && !db.get('SELECT 1 FROM suppliers WHERE id = ?', supplier)) throw bad('Choose a supplier');
  const note = String(body.note || '').trim().slice(0, 500) || null;
  const breakdown = (Array.isArray(body.breakdown) ? body.breakdown : []).slice(0, 12).map(l => ({ label: String(l.label || '').slice(0, 60), amount: Number(l.amount) || 0, how: String(l.how || '').slice(0, 60) }));
  return db.tx(() => {
    const tax = vatOf(amount, Boolean(body.vat));
    const number = nextNumber('EX');
    const id = db.insert('expenses', { number, date: today(), account_id: db.val('SELECT id FROM accounts WHERE code = ?', ACCOUNT), amount, tax, estimate: amount + tax, kind: KIND, breakdown: JSON.stringify(breakdown),
      description: `Freight for incoming materials, ${so.number}`, site_id: so.site_id, department_id: ctx.user.department_id ?? null, created_by: ctx.user.id, status: 'approved', sales_order_id: so.id, stage: 'purchasing', supplier_id: supplier, notes: note,
      employee_id: db.val('SELECT id FROM employees WHERE user_id = ?', ctx.user.id) ?? null });
    db.insert('approvals', { entity: 'expenses', entity_id: id, title: `Procurement freight ${number}`, amount: amount + tax, permission: 'finance.expenses.create', requested_by: ctx.user.id, submitted_by: ctx.user.id, status: 'approved', decided_by: ctx.user.id,
      decided_at: new Date().toISOString(), note: 'Estimated and approved by the plant', at: new Date().toISOString(), sales_order_id: so.id, role: 'site_manager', kind: 'expense' });
    domain.post(ctx, { memo: `Procurement freight ${number} for ${so.number}`, refType: 'expenses', refId: id, siteId: so.site_id, lines: [[ACCOUNT, amount, 0], [VAT_INPUT, tax, 0], ['2300', 0, amount + tax]] });
    audit(ctx, 'freight_approved', 'expenses', id, { order: so.id });
    notify(domain.usersWith('finance.payments.create', so).filter(u => u !== ctx.user.id), `Procurement freight ${number} for ${so.number} is ready to deduct`, '#/accounting/freight');
    return { id, number, status: 'approved' };
  });
}

function open(ctx, id) {
  const row = crud.find(ctx, crud.resource('expenses'), id);
  if (row.kind !== KIND) throw notFound('That is not procurement freight');
  if (row.status !== 'approved') throw conflict('This freight is already closed');
  return row;
}

/** Finance pays the carrier. A difference from the estimate is booked here, so the order carries the real cost. */
function deduct(ctx, id, body = {}) {
  rbac.require(ctx.user, 'finance.payments.create');
  return db.tx(() => {
    const row = open(ctx, id);
    const amount = body.amount == null || body.amount === '' ? row.amount : minor(body.amount);
    if (!(amount > 0) || amount > MAX_MINOR) throw bad('Enter the amount the carrier charged');
    const tax = body.vat == null ? (amount === row.amount ? row.tax : vatOf(amount, row.tax > 0)) : vatOf(amount, Boolean(body.vat));
    const change = (now, before) => [Math.max(0, now - before), Math.max(0, before - now)];
    const total = amount + tax;
    const [costUp, costDown] = change(amount, row.amount), [taxUp, taxDown] = change(tax, row.tax), [owedDown, owedUp] = change(row.amount + row.tax, total);
    const lines = [[ACCOUNT, costUp, costDown], [VAT_INPUT, taxUp, taxDown], ['2300', owedDown, owedUp]];
    domain.post(ctx, { memo: `Freight difference ${row.number}`, refType: 'expenses', refId: row.id, siteId: row.site_id, lines });
    domain.post(ctx, { memo: `Freight paid ${row.number}`, refType: 'expenses', refId: row.id, siteId: row.site_id, lines: [['2300', total, 0], ['1000', 0, total]] });
    db.update('expenses', row.id, { amount, tax, status: 'paid', version: row.version + 1 });
    audit(ctx, 'freight_deducted', 'expenses', row.id, { estimate: row.estimate / 100, actual: total / 100 });
    notify([row.created_by].filter(u => u && u !== ctx.user.id), `Finance deducted freight ${row.number}`, `#/order/${row.sales_order_id}?at=purchasing`);
    return { id: row.id, status: 'paid', estimate: row.estimate / 100, actual: total / 100 };
  });
}

/** Withdrawn by the plant before Finance has paid. */
function cancel(ctx, id) {
  return db.tx(() => {
    const row = open(ctx, id);
    if (!mayApprove(ctx, row)) throw forbidden();
    domain.post(ctx, { memo: `Freight withdrawn ${row.number}`, refType: 'expenses', refId: row.id, siteId: row.site_id, lines: [[ACCOUNT, 0, row.amount], [VAT_INPUT, 0, row.tax], ['2300', row.amount + row.tax, 0]] });
    db.update('expenses', row.id, { status: 'cancelled', version: row.version + 1 });
    audit(ctx, 'freight_withdrawn', 'expenses', row.id);
    return { id: row.id, status: 'cancelled' };
  });
}

module.exports = { KIND, VAT_RATE, mayApprove, suggest, approve, deduct, cancel };
