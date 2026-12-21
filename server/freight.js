'use strict';
const db = require('./db');
const geo = require('./destinations');
const rbac = require('./rbac');
const { bad, conflict, forbidden, notFound, audit, notify, nextNumber, round3 } = require('./core');
const rates = require('../config/freight.json');

const orderPerm = 'sales.sales_orders.view';
function can(ctx, so) {
  const roles = ctx.user.roles.map(r => r.key);
  const covers = perm => require('./domain').covers(ctx.user, perm, so);
  const forward = (roles.includes('managing_director') || roles.includes('site_manager')) && covers('sales.sales_orders.fulfil');
  return { estimate: covers('sales.sales_orders.fulfil'), forward,
    decide: (roles.includes('managing_director') || roles.includes('finance_head')) && covers('finance.expenses.approve') };
}
/** The forwarder never decides, and what a Managing Director forwards goes to Finance. */
function mayDecide(user, e) {
  const has = key => user.roles.some(r => r.key === key);
  if (user.id === e.forwarded_by) return false;
  const byDirector = db.get("SELECT 1 FROM user_roles u JOIN roles r ON r.id=u.role_id WHERE u.user_id=? AND r.key='managing_director'",e.forwarded_by);
  return has('finance_head') || (has('managing_director') && !byDirector);
}
const VIEW = `SELECT e.*,v.plate,v.name,v.photo,v.condition_pct,v.type vehicle_type,l.name location,(SELECT i.uom FROM so_lines sl JOIN items i ON i.id=sl.item_id WHERE sl.parent_id=e.sales_order_id ORDER BY sl.id LIMIT 1) uom FROM freight_estimates e
  LEFT JOIN vehicles v ON v.id=e.vehicle_id LEFT JOIN locations l ON l.id=e.location_id`;
function display(e) {
  return {...e, amount:e.amount/100, breakdown:JSON.parse(e.breakdown), route:JSON.parse(e.route)};
}
const read = id => display(db.get(VIEW+' WHERE e.id=?',id));
const seesMoney = c => c.estimate || c.decide;
/** Where the order still has to go: each place with what is left for it, and whether freight is already being arranged there. */
function destinations(so) {
  const remaining = db.val('SELECT SUM(qty-shipped_qty) FROM so_lines WHERE parent_id=?',so.id) || 0;
  const rows = db.all('SELECT location_id,status,qty FROM freight_estimates WHERE sales_order_id=?',so.id);
  return geo.forOrder(so).map(l=>{
    const mine = rows.filter(e=>e.location_id===l.location_id);
    const used = mine.filter(e=>e.status==='used').reduce((n,e)=>n+e.qty,0);
    return {location_id:l.location_id,name:l.name,left:Math.max(0,Math.min(remaining,l.qty==null ? remaining : round3(l.qty-used))),
      open:mine.some(e=>['draft','pending_approval','approved'].includes(e.status))};
  }).filter(d=>d.left>0);
}
function list(ctx, so) {
  const allowed = can(ctx,so);
  let estimates = db.all(VIEW+' WHERE e.sales_order_id=? ORDER BY e.id DESC',so.id).map(display);
  if (!seesMoney(allowed)) estimates = estimates.map(e=>({...e,amount:null,breakdown:[]}));
  const pending = estimates.filter(e=>e.status==='pending_approval');
  return {estimates,destinations:destinations(so),can:{...allowed,estimate:allowed.estimate && !['cancelled','dispatched'].includes(so.status),decide:allowed.decide && (!pending.length || pending.some(e=>mayDecide(ctx.user,e)))},needed:!['cancelled','dispatched'].includes(so.status) && !estimates.some(e=>e.status==='approved')};
}
/** Average weight of one unit still to ship, from the unit each item is sold in. */
function unitWeight(so) {
  const rows = db.all('SELECT i.uom,SUM(l.qty-l.shipped_qty) qty FROM so_lines l JOIN items i ON i.id=l.item_id WHERE l.parent_id=? GROUP BY i.uom',so.id);
  const qty = rows.reduce((s,r)=>s+r.qty,0);
  return rows.reduce((s,r)=>s+r.qty*(rates.kg_per_unit[r.uom] ?? rates.kg_per_unit.default),0)/qty;
}
/** What the caller still has to do about freight on an order, from its open estimates. */
function nextStep(ctx,so,open) {
  const allowed = can(ctx,so);
  const link = label => [{label,kind:'link',entity:'sales_orders',id:so.id,href:'#/order/'+so.id}];
  if (allowed.decide && open.some(e=>e.status==='pending_approval' && mayDecide(ctx.user,e))) return link('Decide the freight');
  if (allowed.forward && open.some(e=>e.status==='draft') && !open.some(e=>e.status==='pending_approval')) return link('Send the freight to Finance');
  return [];
}
function quote(ctx,so,input) {
  if (!can(ctx,so).estimate) throw forbidden();
  if (['cancelled','dispatched'].includes(so.status)) throw conflict('Order is closed');
  const locations = geo.forOrder(so);
  const open = input.location_id == null ? destinations(so) : [];
  const key = input.location_id == null ? (open.find(d=>!d.open) || open[0])?.location_id ?? locations[0]?.id : geo.id(input.location_id);
  let dest = key ? db.get('SELECT * FROM locations WHERE id=? AND (customer_id IS NULL OR customer_id=?)',key,so.customer_id) : null;
  const planned = locations.find(l=>l.id===key);
  if (key && (!dest || locations.length && !planned)) throw bad('Choose a destination on this order');
  if (!dest) {
    const customer = db.get('SELECT * FROM customers WHERE id=?',so.customer_id);
    dest = db.get('SELECT * FROM locations WHERE customer_id=? ORDER BY uses DESC,id LIMIT 1',so.customer_id);
    if (!dest) {
      const [lat,lon] = geo.point(customer) || [null,null];
      const id = db.insert('locations',{customer_id:customer.id,name:customer.name,city:customer.city,address:customer.address,lat,lon,created_by:ctx.user.id});
      dest = db.get('SELECT * FROM locations WHERE id=?',id);
    }
  }
  const remaining = db.val('SELECT SUM(qty-shipped_qty) FROM so_lines WHERE parent_id=?',so.id);
  const used = db.val("SELECT COALESCE(SUM(qty),0) FROM freight_estimates WHERE sales_order_id=? AND location_id=? AND status='used'",so.id,dest.id);
  const limit = Math.min(remaining,planned?.qty==null ? remaining : round3(planned.qty-used));
  const qty = geo.number(input.qty ?? limit,0.001,limit);
  if (qty!==round3(qty)) throw bad('Enter at most three decimal places');
  const kg = qty*unitWeight(so);
  const vehicle = db.get("SELECT * FROM vehicles WHERE status='available' AND home_site_id=? AND capacity_kg>=? AND (? IS NULL OR id=?) ORDER BY fuel_l_per_100km,capacity_kg,id LIMIT 1",
    so.site_id,kg,input.vehicle_id==null ? null : geo.id(input.vehicle_id),input.vehicle_id ?? null);
  if (!vehicle) throw conflict('No available vehicle fits this load');
  const from = geo.point(db.get('SELECT city,lat,lon FROM sites WHERE id=?',so.site_id)),
    to = geo.point(dest) || geo.point(db.get('SELECT city FROM customers WHERE id=?',so.customer_id));
  if (!from || !to) throw bad(`Set the city or map position of the ${from ? 'delivery location' : 'plant'} first`);
  const direct = geo.km(from,to), distance = Math.round(direct*rates.road_factor*10)/10;
  const litres = distance*vehicle.fuel_l_per_100km/100;
  const breakdown = [];
  const line = (key,label,value,unit,amount,how) => breakdown.push({key,label,value,unit,amount:Math.round(amount*100)/100,how});
  line('distance','Distance',distance,'km',0,'Great-circle distance times road factor');
  line('road','Road condition',rates.road_factor,'factor',0,'Road distance allowance');
  line('fuel_use','Fuel use',litres,'L',0,'Road distance times vehicle consumption');
  line('fuel_price','Fuel price',rates.fuel_cdf_per_l,'CDF/L',litres*rates.fuel_cdf_per_l,'Litres times fuel price');
  line('condition','Vehicle condition',vehicle.condition_pct,'%',0,'Condition adjusts wear');
  line('load','Load',kg,'kg',vehicle.fixed_cost/100,'Fixed vehicle charge');
  line('driver','Driver',distance,'km',distance*rates.driver_cdf_per_km,'Distance times driver rate');
  line('tolls','Tolls',distance,'km',distance*rates.toll_cdf_per_km,'Distance times toll rate');
  line('wear','Wear',distance,'km',distance*rates.wear_cdf_per_km*(2-vehicle.condition_pct/100),'Distance times condition-adjusted wear rate');
  line('risk','Risk allowance',rates.risk_fraction*100,'%',breakdown.reduce((s,l)=>s+l.amount,0)*rates.risk_fraction,'Percentage of trip cost');
  const id = db.insert('freight_estimates',{number:nextNumber('FE'),sales_order_id:so.id,site_id:so.site_id,location_id:dest.id,vehicle_id:vehicle.id,qty,distance_km:distance,
    amount:breakdown.reduce((s,l)=>s+Math.round(l.amount*100),0),breakdown:JSON.stringify(breakdown),route:JSON.stringify([from,to]),created_by:ctx.user.id});
  audit(ctx,'estimate','freight_estimates',id);
  return read(id);
}
function review(ctx,id,input,forward) {
  const e = db.get('SELECT * FROM freight_estimates WHERE id=?',geo.id(id));
  if (!e) throw notFound();
  const crud = require('./crud');
  const so = crud.find(ctx,crud.resource('sales_orders'),e.sales_order_id);
  const permissions = can(ctx,so);
  if (forward ? !permissions.forward : !permissions.decide || (e.forwarded_by && !mayDecide(ctx.user,e))) throw forbidden(forward ? undefined : 'Someone other than the person who forwarded this freight must decide it');
  if (e.site_id!==so.site_id || e.status!==(forward?'draft':'pending_approval')) throw conflict('Freight estimate has changed');
  const status = forward ? 'pending_approval' : input.decision;
  const note = String(input.note || '').trim();
  if (!forward && (!['approved','rejected'].includes(status) || !note)) throw bad('Choose a decision and enter a note');
  db.update('freight_estimates',e.id,{status,note:note.slice(0,500),[forward?'forwarded_by':'decided_by']:ctx.user.id,version:e.version+1});
  audit(ctx,forward ? 'forward' : status,'freight_estimates',e.id,{note:note.slice(0,500) || undefined});
  const domain = require('./domain');
  const people = forward
    ? domain.usersWith('finance.expenses.approve',so).map(key=>rbac.load(db.get('SELECT * FROM users WHERE id=?',key))).filter(u=>can({user:u},so).decide && mayDecide(u,{...e,forwarded_by:ctx.user.id})).map(u=>u.id)
    : [...new Set([e.created_by,e.forwarded_by])].filter(key=>key && key!==ctx.user.id);
  notify(people,forward ? `Freight ${e.number} for ${so.number} is waiting for your decision` : `Freight ${e.number} for ${so.number} was ${status}`,`#/order/${so.id}`);
  return read(e.id);
}
function approved(so,input,qty) {
  const filter = ['e.sales_order_id=?','e.site_id=?',"e.status='approved'","v.status='available'",'v.home_site_id=e.site_id','e.qty=?'];
  const params = [so.id,so.site_id,round3(qty)];
  for (const [field,col] of [['location_id','location_id'],['vehicle_id','vehicle_id'],['freight_estimate_id','id']]) {
    if (input[field]!=null) { filter.push('e.'+col+'=?'); params.push(geo.id(input[field])); }
  }
  if (input.qty!=null && geo.number(input.qty,0.001,1e12)!==round3(qty)) throw conflict('Shipment quantity differs from the estimate');
  const e = db.get('SELECT e.*,v.plate,v.driver FROM freight_estimates e JOIN vehicles v ON v.id=e.vehicle_id WHERE '+filter.join(' AND ')+' ORDER BY e.id DESC LIMIT 1',...params);
  if (!e || input.vehicle && input.vehicle!==e.plate) {
    const agreed = db.get(VIEW+" WHERE e.sales_order_id=? AND e.site_id=? AND e.status='approved' ORDER BY e.id DESC LIMIT 1",so.id,so.site_id);
    if (agreed) throw conflict(`Freight is approved for ${agreed.qty} to ${agreed.location} with ${agreed.plate}. Ship exactly that while the vehicle is free, or ask for a new approval`);
    throw conflict('Approve freight for this vehicle, destination and quantity before dispatch');
  }
  const planned = db.val('SELECT qty FROM order_locations WHERE sales_order_id=? AND location_id=?',so.id,e.location_id);
  const used = db.val("SELECT COALESCE(SUM(qty),0) FROM freight_estimates WHERE sales_order_id=? AND location_id=? AND status='used'",so.id,e.location_id);
  if (planned!=null && round3(used+qty)>planned) throw conflict('Shipment exceeds the destination quantity');
  return e;
}
/** Freight that this person may decide now, oldest first. */
function pending(user) {
  return db.all(`SELECT e.*,s.number "order",l.name location,v.plate,u.name requester FROM freight_estimates e JOIN sales_orders s ON s.id=e.sales_order_id
    LEFT JOIN locations l ON l.id=e.location_id LEFT JOIN vehicles v ON v.id=e.vehicle_id LEFT JOIN users u ON u.id=e.forwarded_by WHERE e.status='pending_approval' ORDER BY e.id`)
    .filter(e=>mayDecide(user,e) && can({user},db.get('SELECT * FROM sales_orders WHERE id=?',e.sales_order_id)).decide)
    .map(e=>({id:e.id,number:e.number,order_id:e.sales_order_id,order:e.order,location:e.location,plate:e.plate,qty:e.qty,amount:e.amount/100,requester:e.requester}));
}
function overview(ctx) {
  rbac.require(ctx.user,orderPerm);
  const scope = rbac.scopeWhere(ctx.user,orderPerm,{site:'v.home_site_id'});
  const vehicles = db.all('SELECT v.* FROM vehicles v WHERE '+scope.sql+' ORDER BY v.name',...scope.params).map(v=>({...v,fixed_cost:v.fixed_cost/100}));
  const tripScope = rbac.scopeWhere(ctx.user,orderPerm,{site:'d.site_id'});
  const trips = db.all(`SELECT d.id dispatch_id,s.id order_id,s.number "order",v.id vehicle_id,v.name vehicle,v.plate,p.name origin,l.name destination,e.route,e.distance_km,e.amount,d.status,d.started_at
    FROM dispatches d JOIN freight_estimates e ON e.id=d.freight_estimate_id JOIN vehicles v ON v.id=d.vehicle_id JOIN sites p ON p.id=d.site_id JOIN locations l ON l.id=d.location_id JOIN sales_orders s ON s.id=d.sales_order_id WHERE `+tripScope.sql+' ORDER BY d.id DESC',...tripScope.params).map(t=>{
    const route = JSON.parse(t.route);
    const place = (name,[lat,lon])=>({name,lat,lon});
    return {...t,from:place(t.origin,route[0]),to:place(t.destination,route.at(-1)),route,amount:t.amount/100,duration_s:2+t.dispatch_id%4,report:null};
  });
  const groups = new Map();
  const totals = {km:0,amount:0,trips:0};
  for (const trip of trips) {
    const label = trip.to.name;
    if (!groups.has(label)) groups.set(label,{label,km:0,amount:0,trips:0});
    for (const g of [groups.get(label),totals]) { g.km=round3(g.km+trip.distance_km); g.amount=round3(g.amount+trip.amount); g.trips++; }
  }
  // Money is for those who plan or approve freight.
  if (!rbac.can(ctx.user,'sales.sales_orders.fulfil') && !rbac.can(ctx.user,'finance.expenses.approve')) {
    for (const row of [...trips,...groups.values(),totals]) row.amount = null;
    for (const v of vehicles) v.fixed_cost = null;
  }
  for (const v of vehicles) v.trip = trips.find(t=>t.vehicle_id===v.id && t.status==='dispatched') || null;
  return {vehicles,trips,totals,by_location:[...groups.values()]};
}
module.exports = {list,pending,nextStep,quote,review,approved,overview};
