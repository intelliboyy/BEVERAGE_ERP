// The small calculations behind the order screens, kept free of the page so they can be tested on their own.

// What the order was expected to earn: its value before tax less the estimated total. Not the profit made.
export const estimatedProfit = costs => costs?.revenue?.net == null || costs?.estimated?.total == null ? null : Math.round((costs.revenue.net - costs.estimated.total - (costs.incurred?.other || 0)) * 100) / 100;

/** Expected margin: net revenue less the estimated cost, with its share of net revenue. The same figure the home shows as expected. */
export function marginOf(costs) {
  const profit = estimatedProfit(costs);
  const net = costs?.revenue?.net;
  return { amount: profit, pct: profit == null || !net ? null : Math.round(profit / net * 1000) / 10 };
}

const WORD = { pass: 'passed', fail: 'failed', pending: 'waiting' };

// One line per batch: its number and, in order, what each test said ("Failed 12 Mar, then passed 14 Mar").
export function labStories(records, found, day, names = new Map()) {
  const lots = new Map(records.filter(r => r.entity === 'lots').map(r => [r.id, { ...r, tests: [] }]));
  for (const test of records.filter(r => r.entity === 'inspections')) {
    const seen = found.get(test.id);
    const lot = seen?.lot_id == null ? null : (lots.get(seen.lot_id) || lots.set(seen.lot_id, { entity: 'lots', id: seen.lot_id, label: names.get(seen.lot_id) || `Batch ${seen.lot_id}`, href: `#/r/lots/${seen.lot_id}`, status: null, tests: [] }).get(seen.lot_id));
    (lot || lots.set(`t${test.id}`, { entity: 'inspections', id: test.id, label: 'Lab report', href: test.href, status: test.status, tests: [] }).get(`t${test.id}`))
      .tests.push({ id: test.id, date: seen?.date || test.date, result: seen?.result || test.status });
  }
  return [...lots.values()].map(lot => {
    const tests = lot.tests.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.id - b.id);
    const story = tests.map(t => `${WORD[t.result] || t.result || 'recorded'} ${t.date ? day(t.date) : ''}`.trim()).map((text, i) => i ? text : text[0].toUpperCase() + text.slice(1)).join(', then ');
    return { ...lot, story, date: tests.at(-1)?.date || lot.date };
  });
}

// Each supplier bill under the purchase order it was raised on; a bill whose order is not on this order stands alone.
export function billsByOrder(records, found) {
  const orders = records.filter(r => r.entity === 'purchase_orders').map(po => ({ ...po, bills: [] }));
  const alone = [];
  for (const bill of records.filter(r => r.entity === 'supplier_bills')) {
    const po = orders.find(o => o.id === found.get(bill.id)?.purchase_order_id);
    (po ? po.bills : alone).push(bill);
  }
  return [...orders, ...alone.map(bill => ({ ...bill, bills: [] }))];
}

// The customer a typed or picked name stands for. A name the list does not have is added through the server.
export async function customerIdFor(who, post) {
  if (!who?.name) return null;
  return Number(who.id ?? (await post('/find-or-create/customer', { name: who.name })).id);
}

/** Shares a load over the reserved batches in order, taking from each no more than it holds. */
export function spread(total, held) {
  let left = Number(total) || 0;
  return held.map(qty => {
    const take = Math.min(left, qty);
    left = Math.round((left - take) * 1000) / 1000;
    return take;
  });
}

export function orderPayload({ customer, site, due, request, lines, locations }) {
  if (!customer || !site || !due) throw new Error('Choose a customer, plant and deadline.');
  if (!lines.length) throw new Error('Add an item to the order.');
  return {
    customer_id: Number(customer), site_id: Number(site), due_date: due, date: new Date().toLocaleDateString('en-CA'),
    ...(request ? { recipe_request: { note: request } } : {}),
    lines: lines.map(({ item, qty, price, recipe }) => {
      if (!Number(item) || !(Number(qty) > 0) || price == null || price === '' || !(Number(price) >= 0)) throw new Error('Each line needs an item, a positive quantity and a selling price.');
      return { item_id: Number(item), qty: Number(qty), unit_price: Number(price), ...(recipe ? { recipe_version_id: Number(recipe) } : {}) };
    }),
    locations: locations.map(({ id, qty }) => {
      if (!id || (qty !== '' && qty != null && !(Number(qty) > 0))) throw new Error('Choose a location and enter a positive quantity or leave it blank.');
      return { location_id: Number(id), ...(qty === '' || qty == null ? {} : { qty: Number(qty) }) };
    })
  };
}
