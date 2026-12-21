'use strict';
const db = require('./db');
const rbac = require('./rbac');
const { bad, notFound, nowIso } = require('./core');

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
function create(ctx, input) {
  rbac.require(ctx.user,'sales.sales_orders.create');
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
function attach(ctx, orderId, body) {
  if (body.locations == null) return;
  if (!Array.isArray(body.locations)) throw bad('Choose order destinations');
  let sum = 0;
  const used = new Set();
  body.locations.forEach((l,seq) => {
    const key = id(l?.location_id);
    if (used.has(key) || !db.get('SELECT 1 FROM locations WHERE id=? AND (customer_id IS NULL OR customer_id=?)',key,body.customer_id)) throw bad('Invalid order destination');
    used.add(key);
    const qty = l.qty == null ? null : number(l.qty,0.001,1e12);
    if (qty !== null && qty !== Math.round(qty*1000)/1000) throw bad('Enter at most three decimal places');
    sum += qty || 0;
    db.insert('order_locations',{sales_order_id:orderId,location_id:key,qty,seq});
    db.run('UPDATE locations SET uses=uses+1,last_used_at=? WHERE id=?',nowIso(),key);
  });
  const ordered = db.val('SELECT SUM(qty) FROM so_lines WHERE parent_id=?',orderId);
  // With a quantity on every destination, a shortfall could never be shipped.
  if (body.locations.length && body.locations.every(l => l.qty != null) && Math.abs(sum-ordered) > 1e-6) throw bad('Destination quantities must add up to the order');
  if (sum > ordered+1e-6) throw bad('Destination quantities exceed order');
}
function suggest(ctx,q) {
  rbac.require(ctx.user,'sales.customers.view');
  const pos = point(q);
  const customer = q.customer_id ? id(q.customer_id) : null;
  const rows = db.all('SELECT id,name label,city sub,city,address,customer_id,lat,lon,last_used_at FROM locations WHERE (? IS NULL OR customer_id IS NULL OR customer_id=?) ORDER BY last_used_at DESC,id',customer,customer);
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
module.exports = { cities,communes,number,id,point,km,search,create,attach,suggest,nearest,forOrder };
