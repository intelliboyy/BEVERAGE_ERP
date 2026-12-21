'use strict';
const db = require('./db');
const rbac = require('./rbac');
const { bad, conflict, forbidden, notFound, nowIso, audit } = require('./core');

const cities = { Kinshasa: [-4.32, 15.31], Lubumbashi: [-11.66, 27.48], Matadi: [-5.82, 13.45], Goma: [-1.68, 29.23],
  Bukavu: [-2.51, 28.86], Kisangani: [0.52, 25.20], 'Mbuji-Mayi': [-6.14, 23.59], Kananga: [-5.9, 22.42], Kolwezi: [-10.72, 25.47],
  Likasi: [-10.98, 26.74], Kalemie: [-5.93, 29.19], Mbandaka: [0.05, 18.26], Boma: [-5.85, 13.06] };
const communes = { Limete: [-4.38, 15.34], Gombe: [-4.31, 15.29], Ngaliema: [-4.35, 15.22], Masina: [-4.39, 15.39],
  Kampemba: [-11.65, 27.51], Katuba: [-11.71, 27.46], Kenya: [-11.69, 27.48], Ruashi: [-11.62, 27.54] };
function number(v, min, max) {
  if (!['number','string'].includes(typeof v) || String(v).trim() === '' || !Number.isFinite(Number(v)) || v < min || v > max) throw bad('Invalid numeric value');
  return Number(v);
}
function id(v) {
  const n = number(v, 1, Number.MAX_SAFE_INTEGER);
  if (!Number.isInteger(n)) throw bad('Invalid record id');
  return n;
}
function point(row) {
  if (row.lat == null && row.lon == null) return Object.hasOwn(cities, row.city) ? cities[row.city] : null;
  return [number(row.lat, -90, 90), number(row.lon, -180, 180)];
}
function km(a, b) {
  const rad = Math.PI / 180;
  const h = Math.sin((a[0]-b[0])*rad/2)**2 + Math.cos(a[0]*rad)*Math.cos(b[0]*rad)*Math.sin((a[1]-b[1])*rad/2)**2;
  return Math.round(12742*Math.asin(Math.min(1, Math.sqrt(h)))*10)/10;
}
const kinds = {
  plants: ['sites','name','city','sales.sales_orders.view',{site:'t.id'}],
  customers: ['customers','name','city','sales.customers.view',{shared:true}],
  suppliers: ['suppliers','name','city','procurement.suppliers.view',{shared:true}],
  orders: ['sales_orders','number','status','sales.sales_orders.view',{site:'t.site_id'}],
  items: ['items','name','code','inventory.items.view',{shared:true}],
  recipes: ['recipe_versions','name','status','production.recipes.view',{shared:true}],
  locations: ['locations','name','city','sales.customers.view',{shared:true}],
  vehicles: ['vehicles','name','plate','sales.sales_orders.view',{site:'t.home_site_id'}]
};
const HREF = {plants:'#/r/sites/',customers:'#/r/customers/',suppliers:'#/r/suppliers/',orders:'#/order/',items:'#/r/items/',locations:'#/r/locations/',vehicles:'#/r/vehicles/'};
function search(ctx, kind, query = {}) {
  if (!Object.hasOwn(kinds,kind)) throw notFound();
  const [table,title,sub,perm,shape] = kinds[kind];
  rbac.require(ctx.user, perm);
  const w = rbac.scopeWhere(ctx.user, perm, shape);
  const page = id(query.page ?? 1), size = Math.min(100,id(query.size ?? 20));
  const label = kind === 'recipes' ? 'i.name' : 't.'+title;
  const from = table+' t'+(kind === 'recipes' ? ' JOIN items i ON i.id=t.product_id' : '');
  const where = [w.sql];
  if (query.q) {
    const like = '%'+String(query.q).trim().replace(/[!%_]/g,'!$&')+'%';
    where.push(`(${label} LIKE ? ESCAPE '!' OR t.${sub} LIKE ? ESCAPE '!')`);
    w.params.push(like,like);
  }
  const sql = ' FROM '+from+' WHERE '+where.join(' AND ');
  const rows = db.all(`SELECT t.*, ${label} label, t.${sub} sub${sql} ORDER BY ${kind==='vehicles' ? "(t.status='available') DESC," : ''}${label} COLLATE NOCASE,t.id LIMIT ? OFFSET ?`, ...w.params,size,(page-1)*size);
  return { rows: rows.map(r => {
    const out = { id:r.id,label:r.label,sub:r.sub || '',kind,...(HREF[kind] && {href:HREF[kind]+r.id}) };
    if (['plants','locations','customers','suppliers'].includes(kind)) [out.lat,out.lon] = point(r) || [null,null];
    if (kind==='vehicles') out.extra = Object.fromEntries(['plate','status','condition_pct','capacity_kg','photo','summary'].map(k=>[k,r[k]]));
    if (kind==='items') out.extra = { role: ({finished:'final_product',raw:'raw_material',pack:'packaging'})[r.kind] || 'other', uom:r.uom,price:r.price/100,excise_rate:r.excise_rate,gst_rate:r.gst_rate };
    return out;
  }), total:db.val('SELECT COUNT(*)'+sql,...w.params),page,size };
}
function create(ctx, input, orderId) {
  if (orderId == null) rbac.require(ctx.user,'sales.sales_orders.create');
  else input = { ...input, customer_id: dispatchOrder(ctx,orderId,input).customer_id };
  const name = String(input.name || '').trim();
  if (!name || name.length>250) throw bad('Enter a location name');
  const customer = input.customer_id == null ? null : id(input.customer_id);
  if (customer && !db.get('SELECT id FROM customers WHERE id=?',customer)) throw bad('Unknown customer');
  const [lat,lon] = point(input) || [null,null];
  const address = String(input.address || '').trim(), city = String(input.city || '').trim();
  return db.tx(() => {
    const existing = db.get('SELECT * FROM locations WHERE customer_id IS ? AND name=? COLLATE NOCASE AND address=? AND city=? AND lat IS ? AND lon IS ?',customer,name,address,city,lat,lon);
    if (existing) return existing;
    const key = db.insert('locations',{name,address,city,lat,lon,customer_id:customer,created_by:ctx.user.id});
    return db.get('SELECT * FROM locations WHERE id=?',key);
  });
}
function validate(orderId, customer, locations, previous = []) {
  if (!Array.isArray(locations)) throw bad('Choose order destinations');
  let sum = 0;
  const plan = new Map();
  for (const l of locations) {
    const key = id(l?.location_id);
    if (plan.has(key) || !db.get('SELECT 1 FROM locations WHERE id=? AND (customer_id IS NULL OR customer_id=?)',key,customer)) throw bad('Invalid order destination');
    const qty = l.qty == null ? null : number(l.qty,0.001,1e12);
    if (qty !== null && qty !== Math.round(qty*1000)/1000) throw bad('Enter at most three decimal places');
    sum += qty || 0;
    plan.set(key,qty);
  }
  for (const row of previous) {
    if (row.locked && plan.get(row.location_id) !== row.qty) throw conflict('A shipment has already left for this location. Keep the location and its original quantity.');
  }
  const ordered = db.val('SELECT SUM(qty) FROM so_lines WHERE parent_id=?',orderId);
  // With a quantity on every destination, a shortfall could never be shipped.
  if (locations.length && locations.every(l => l.qty != null) && Math.abs(sum-ordered) > 1e-6) throw bad('Destination quantities must add up to the order');
  if (sum > ordered+1e-6) throw bad('Destination quantities exceed order');
  return plan;
}
function save(orderId, plan, old = new Map()) {
  for (const key of old.keys()) {
    if (!plan.has(key)) db.run('DELETE FROM order_locations WHERE sales_order_id=? AND location_id=?',orderId,key);
  }
  let seq = 0;
  for (const [key,qty] of plan) {
    db.run(`INSERT INTO order_locations(sales_order_id,location_id,qty,seq) VALUES(?,?,?,?)
      ON CONFLICT(sales_order_id,location_id) DO UPDATE SET qty=excluded.qty,seq=excluded.seq`,orderId,key,qty,seq++);
    if (!old.has(key)) db.run('UPDATE locations SET uses=uses+1,last_used_at=? WHERE id=?',nowIso(),key);
  }
}
function attach(ctx, orderId, body) {
  if (body.locations == null) return;
  save(orderId,validate(orderId,body.customer_id,body.locations));
}
function dispatchOrder(ctx, orderId, input) {
  const order = db.get('SELECT * FROM sales_orders WHERE id=?',id(orderId));
  if (!order) throw notFound();
  const allowed = ctx.user.roles.some(r => r.key==='managing_director' || (r.key==='site_manager' && order.site_id===ctx.user.site_id));
  const covers = perm => require('./domain').covers(ctx.user,perm,order);
  if (!allowed || !covers('sales.sales_orders.view') || !covers('sales.sales_orders.fulfil')) throw forbidden();
  if (input.customer_id != null && id(input.customer_id)!==order.customer_id) throw forbidden();
  if (!['confirmed','allocated','part_dispatched'].includes(order.status)) throw conflict('Delivery locations can only be edited during dispatch');
  require('./stages').assertStage(order,'laboratory');
  return order;
}
function replace(ctx, orderId, body) {
  const order = dispatchOrder(ctx,orderId,body);
  const previous = deliveryLocations(order);
  const plan = validate(order.id,order.customer_id,body.locations,previous);
  const old = new Map(previous.map(l => [l.location_id,l.qty]));
  if (!old.size && !plan.size) return previous;
  // Freight can also have been quoted against a fallback address before the first plan.
  const active = db.all(`SELECT id,location_id FROM freight_estimates WHERE sales_order_id=?
    AND status IN ('draft','pending_approval','approved')`,order.id);
  const superseded = [];
  for (const e of active) {
    if (plan.get(e.location_id) === (old.get(e.location_id) ?? null)) continue;
    db.run("UPDATE freight_estimates SET status='superseded',version=version+1 WHERE id=?",e.id);
    superseded.push(e.id);
  }
  save(order.id,plan,old);
  audit(ctx,'edit_locations','sales_orders',order.id,{
    before:[...old],after:[...plan],superseded
  });
  return deliveryLocations(order);
}
function suggest(ctx,q,orderId) {
  if (orderId == null) rbac.require(ctx.user,'sales.customers.view');
  else q = { ...q, customer_id: dispatchOrder(ctx,orderId,q).customer_id };
  const pos = point(q);
  const customer = q.customer_id ? id(q.customer_id) : null;
  const rows = db.all(`SELECT id,name label,city sub,city,address,customer_id,lat,lon,last_used_at FROM locations
    WHERE customer_id=? OR (? IS NULL AND (? IS NULL OR customer_id IS NULL)) ORDER BY last_used_at DESC,id`,customer,orderId,customer);
  const places = Object.entries({...cities,...communes}).map(([label,[lat,lon]])=>({id:null,label,lat,lon,sub:'DR Congo'}));
  const all = [...rows,...places].map(r=>({...r,distance_km:pos && r.lat!=null ? km(pos,[r.lat,r.lon]) : null}));
  return { recent:all.slice(0,rows.filter(r=>r.last_used_at).length).slice(0,20),nearest:all.filter(r=>r.distance_km!=null).sort((a,b)=>a.distance_km-b.distance_km).slice(0,20),
    matches:all.filter(r=>r.label.toLowerCase().includes(String(q.q || '').toLowerCase())).slice(0,20) };
}
function nearest(ctx,q) {
  const pos = point(q);
  if (!pos) throw bad('Choose coordinates or a known city');
  const plants = search(ctx,'plants',{size:100}).rows.filter(r=>r.lat!=null).map(r=>({site_id:r.id,name:r.label,distance_km:km(pos,[r.lat,r.lon])})).sort((a,b)=>a.distance_km-b.distance_km);
  if (!plants.length) throw notFound('No plant with coordinates');
  return {...plants[0],others:plants.slice(1)};
}
function forOrder(order) {
  return db.all('SELECT l.*,o.location_id,o.qty,o.seq FROM order_locations o JOIN locations l ON l.id=o.location_id WHERE o.sales_order_id=? ORDER BY o.seq',order.id);
}
function deliveryLocations(order) {
  // A shipment made before any locations were entered still locks its destination.
  const shipped = new Set(db.all(`SELECT location_id FROM dispatches WHERE sales_order_id=?
    UNION SELECT location_id FROM freight_estimates WHERE sales_order_id=? AND status='used'`,order.id,order.id).map(r=>r.location_id));
  const rows = forOrder(order);
  for (const key of shipped) {
    if (key && !rows.some(l=>l.location_id===key)) rows.push({...db.get('SELECT * FROM locations WHERE id=?',key),location_id:key,qty:null,seq:rows.length});
  }
  return rows.map(l=>({...l,locked:shipped.has(l.location_id)}));
}
module.exports = { cities,communes,number,id,point,km,search,create,attach,suggest,nearest,forOrder,deliveryLocations,replace };
