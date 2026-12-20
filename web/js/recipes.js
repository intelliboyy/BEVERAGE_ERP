// Recipes: a product list, a product page with the approved recipe and its versions, and a three-step builder.
// Everything unsaved lives in ctx.state, so a live refresh never wipes what is being typed.
import { h, api, head, card, empty, format, nice, toast, state, dialog, attempt, moneyInput, shownCurrency, typedToBase } from './ui.js';
import { pickBox } from './pick.js';
import { customerIdFor } from './order-logic.js';

const choices = items => items.map(i => ({ id: i.id, label: i.name, sub: i.uom }));

const GROUPS = [['ingredient', 'Ingredients'], ['packaging', 'Packaging']];
const SHARES = [['ingredient', 'Ingredients'], ['packaging', 'Packaging'], ['utility', 'Utilities']];
const STAGE_LABEL = { syrup: 'Syrup room', blend: 'Blending', fill: 'Filling', pack: 'Packing', utility: 'Utilities' };
const UNITS = ['kg', 'g', 'L', 'ml', 'pcs', 'm', 'kWh', 'm3'];
const STEPS = ['Product', 'Ingredients and packaging', 'Review'];
const FILTER_OVER = 8;
const STALE_MS = 10000;

/* ---------- pure helpers (tested without a browser) ---------- */

export const num = v => (v === '' || v == null ? 0 : Number(v) || 0);
export const round = (v, d = 4) => Math.round(v * 10 ** d) / 10 ** d;
const groupOf = kind => (kind === 'pack' ? 'packaging' : 'ingredient');
const shareOf = kind => (kind === 'pack' ? 'packaging' : kind === 'utility' ? 'utility' : 'ingredient');
const stageFor = kind => (kind === 'pack' ? 'pack' : kind === 'utility' ? 'utility' : 'blend');
const size = n => (num(n) > 0 ? num(n) : 1);

/** What the quantity box shows. The stored value is always per one sold unit, so switching never drifts. */
export const showQty = (unit, basis, n) => (unit == null ? '' : String(round(basis === 'batch' ? unit * size(n) : unit, 6)));
export const readQty = (text, basis, n) => (text === '' || text == null ? null : Number(text) / (basis === 'batch' ? size(n) : 1));

export const isMd = user => Boolean(user?.roles?.some(r => r.key === 'managing_director'));
export const canDecide = user => Boolean(user?.roles?.some(r => ['managing_director', 'quality_manager'].includes(r.key)));

/** Where a product's recipe stands, in words, and who has to act next. */
export function standing(d, product, user) {
  const versions = d.versions?.[product.id] || [];
  const latest = versions.find(v => v.status === 'approved');
  // The standard recipe is the current one; a custom recipe stands beside it.
  const approved = versions.find(v => v.status === 'approved' && v.kind !== 'custom') || latest;
  const open = versions.find(v => ['pending', 'draft', 'rejected'].includes(v.status) && (!latest || v.version_no > latest.version_no));
  const lines = d.recipes?.[product.id]?.length || 0;
  const mine = open && open.created_by === user?.id;
  let status = 'No recipe yet', tone = '', action = d.canEdit ? 'You: add a recipe' : '—';
  if (approved || (lines && !versions.length)) { status = 'Approved'; tone = 'good'; action = '—'; }
  if (open?.status === 'pending') { status = 'Waiting for approval'; tone = 'warn'; action = mine ? 'Quality Manager' : canDecide(user) ? 'You: approve or reject' : 'Quality Manager'; }
  else if (open?.status === 'draft') { status = 'Draft'; tone = ''; action = mine ? 'You: submit it' : 'Its author'; }
  else if (open?.status === 'rejected') { status = 'Rejected'; tone = 'bad'; action = mine ? 'You: revise it' : 'Its author'; }
  const stamps = versions.flatMap(v => [v.decided_at, v.submitted_at, v.created_at]).filter(Boolean).sort();
  return { product, status, tone, action, version: approved ? approved.version_no : null, components: lines, last: stamps.at(-1) || null, open, approved };
}

export const listRows = (d, user) => d.items.filter(i => i.kind === 'finished').map(p => standing(d, p, user));

export function costOf(d, w) {
  const byId = new Map(d.items.map(i => [String(i.id), i]));
  const lines = w.rows.map(r => {
    const item = r.isNew ? { name: r.newItem.name, uom: r.newItem.uom, kind: r.newItem.kind, std_cost: r.newItem.std_cost === '' ? null : num(r.newItem.std_cost) } : byId.get(r.component_id);
    const gross = (r.unit || 0) * (1 + num(r.waste_pct) / 100);
    return { r, item, gross, each: item?.std_cost == null ? null : gross * item.std_cost };
  });
  const known = lines.filter(l => l.each != null);
  const total = known.reduce((a, l) => a + l.each, 0);
  const shares = SHARES.map(([key, label]) => {
    const amount = known.filter(l => shareOf(l.item.kind) === key).reduce((a, l) => a + l.each, 0);
    return { key, label, amount, pct: total ? Math.round((amount / total) * 100) : 0 };
  }).filter(s => s.amount > 0);
  const product = w.mode === 'existing' ? byId.get(w.productId) : { name: w.product.name, uom: w.product.uom };
  return { lines, total, shares, product, missing: lines.length - known.length };
}

/** Things that stop saving, in plain words. */
export function problemsOf(d, w) {
  const out = [];
  if (w.mode === 'existing' && !w.productId) out.push('Choose the product this recipe is for.');
  if (w.mode === 'new' && !w.product.name.trim()) out.push('Write a name for the new product.');
  if (!w.rows.length) out.push('Add at least one ingredient or packaging item.');
  w.rows.forEach((r, i) => {
    const at = `Line ${i + 1}`;
    if (r.isNew ? !r.newItem.name.trim() : !r.component_id) out.push(`${at} has no item. Pick one or remove the line.`);
    if (!(r.unit > 0)) out.push(`${at} needs a quantity above zero.`);
    if (num(r.waste_pct) < 0 || num(r.waste_pct) > 50) out.push(`${at}: waste must be between 0 and 50%.`);
  });
  const ids = w.rows.filter(r => !r.isNew && r.component_id).map(r => r.component_id);
  if (new Set(ids).size !== ids.length) out.push('An item appears twice. Combine its quantities into one line.');
  if (w.mode === 'existing' && ids.includes(w.productId)) out.push('A product cannot be an ingredient of itself.');
  if (!(num(w.yield_pct) > 0 && num(w.yield_pct) <= 100)) out.push('Yield must be between 1 and 100%.');
  return out;
}

/** Gentle advice that does not stop saving. */
export function adviceOf(d, w, c) {
  const kinds = new Set(c.lines.map(l => l.item?.kind).filter(Boolean));
  const out = [];
  if (w.rows.length && !kinds.has('raw')) out.push('There are no ingredients yet, such as water, sugar or concentrate.');
  if (w.rows.length && !kinds.has('pack')) out.push('There is no packaging yet. Bottles, closures, labels and cartons drive most of the cost.');
  if (d.showCost && c.missing) out.push(`${c.missing} ${c.missing === 1 ? 'line has' : 'lines have'} no cost, so the total is too low.`);
  return out;
}

/* ---------- state ---------- */

let seq = 0;
const row = (o = {}) => ({ key: ++seq, group: 'ingredient', component_id: '', isNew: false, newItem: { name: '', kind: 'raw', uom: 'kg', std_cost: '' }, unit: null, waste_pct: '', stage: '', note: '', more: false, ...o });
const kindOf = (d, id) => d.items.find(i => String(i.id) === String(id))?.kind;
const linesToRows = (d, lines) => lines.map(l => row({ group: groupOf(kindOf(d, l.component_id)), component_id: String(l.component_id), unit: l.qty, waste_pct: l.waste_pct ? String(l.waste_pct) : '', stage: l.stage || '', note: l.note || '' }));

const blankWiz = () => ({
  step: 0, mode: 'existing', productId: '', product: { name: '', code: '', uom: 'case', price: '', shelf_life_days: '' },
  basis: 'unit', batch: 1000, rows: [], kind: 'standard', customer: null, yield_pct: '100', effective_from: '', note: '', versionId: null, version: null, resumed: null
});

/** Starts from the author's own draft for the product, or from the approved recipe. */
export function loadWiz(d, productId, user) {
  const own = (d.versions?.[productId] || []).find(v => v.status === 'draft' && v.created_by === user.id);
  const lines = own ? own.components : d.recipes?.[productId] || [];
  return {
    ...blankWiz(), productId: String(productId), rows: linesToRows(d, lines),
    ...(own ? { versionId: own.id, version: own.version, resumed: own.version_no, kind: own.kind, customer: own.customer_id ? { id: own.customer_id, name: own.customer } : null, yield_pct: String(own.yield_pct), effective_from: own.effective_from || '', note: own.note || '' } : {})
  };
}

const day = t => (t ? new Date(String(t).length > 10 ? t : t + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const unitName = (d, w) => (w.mode === 'existing' ? d.items.find(i => String(i.id) === w.productId)?.uom : w.product.uom) || 'unit';

/* ---------- small views ---------- */

const badge = (text, tone) => h('span', { class: `chip ${tone || ''}` }, text);
const field = (label, control, hint) => h('label', { class: 'rb-f' }, h('span', {}, label), control, hint ? h('small', {}, hint) : null);
const money = v => format(v, 'money');
/** An amount typed in the currency on screen and kept in the books' currency. */
const amountBox = (obj, key, refresh, props) => h('input', { type: 'number', min: 0, step: 'any', value: moneyInput(obj[key]).value, ...props, oninput: e => { obj[key] = typedToBase(e.target.value); refresh(); } });

function recipeTable(d, lines, showCost) {
  if (!lines.length) return empty('No approved recipe yet.');
  const byId = new Map(d.items.map(i => [i.id, i]));
  const each = l => { const it = byId.get(l.component_id); return it?.std_cost == null ? null : l.qty * (1 + (l.waste_pct || 0) / 100) * it.std_cost; };
  const body = GROUPS.flatMap(([g, label]) => {
    const part = lines.filter(l => groupOf(byId.get(l.component_id)?.kind) === g);
    return part.length ? [
      h('tr', { class: 'rb-grp' }, h('th', { colspan: showCost ? 4 : 3, scope: 'colgroup' }, label)),
      ...part.map(l => {
        const it = byId.get(l.component_id);
        return h('tr', {}, h('td', {}, it?.name || `Item ${l.component_id}`), h('td', { class: 'num' }, `${round(l.qty, 6)} ${it?.uom || ''}`),
          h('td', { class: 'num' }, l.waste_pct ? `${l.waste_pct}%` : '—'), showCost ? h('td', { class: 'num' }, each(l) == null ? 'No cost' : money(each(l))) : null);
      })] : [];
  });
  const total = lines.reduce((a, l) => a + (each(l) || 0), 0);
  return h('div', { class: 'tablew' }, h('table', { class: 'rb-table' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Item'), h('th', { class: 'num' }, 'Quantity'), h('th', { class: 'num' }, 'Waste'), showCost ? h('th', { class: 'num' }, 'Cost') : null)),
    h('tbody', {}, body),
    showCost ? h('tfoot', {}, h('tr', {}, h('th', { colspan: 3 }, 'Cost for one unit'), h('td', { class: 'num' }, money(total)))) : null));
}

/** Lines of two versions side by side. Changed, added and removed lines are marked in words. */
function comparison(d, a, b) {
  const byId = v => new Map(v.components.map(c => [c.component_id, c]));
  const [left, right] = [byId(a), byId(b)];
  const same = (x, y) => x && y && Math.abs(x.qty - y.qty) < 1e-9 && (x.waste_pct || 0) === (y.waste_pct || 0);
  const text = x => (x ? `${round(x.qty)}${x.waste_pct ? ` (+${x.waste_pct}% waste)` : ''}` : '—');
  const rows = [...new Set([...left.keys(), ...right.keys()])].map(id => {
    const [x, y] = [left.get(id), right.get(id)];
    return { name: d.items.find(i => i.id === id)?.name || `Item ${id}`, a: text(x), b: text(y), change: !x ? 'Added' : !y ? 'Removed' : same(x, y) ? 'Same' : 'Changed' };
  });
  return card(`Version ${a.version_no} compared with version ${b.version_no}`, h('div', { class: 'tablew' }, h('table', { class: 'rb-table rb-diff' },
    h('thead', {}, h('tr', {}, ['Item', `Version ${a.version_no}`, `Version ${b.version_no}`, 'Difference'].map(t => h('th', {}, t)))),
    h('tbody', {}, rows.map(r => h('tr', {}, h('td', {}, r.name), h('td', {}, r.a), h('td', {}, r.b), h('td', { class: r.change.toLowerCase() }, r.change)))))),
  h('p', { class: 'mute' }, `Yield ${a.yield_pct}% and ${b.yield_pct}%.`));
}

/* ---------- screens ---------- */

export async function recipeBuilder(ctx) {
  const st = ctx.state;
  const user = state.me.user;
  if (!st.data || Date.now() - st.at > STALE_MS) { st.data = await api('/recipes'); st.at = Date.now(); }
  const d = st.data;
  const finished = d.items.filter(i => i.kind === 'finished');
  if (!st.view) {
    st.view = 'list';
    const forOrder = Number(ctx.query.get('for_order')) || null;
    const asked = finished.find(i => String(i.id) === ctx.query.get('product'));
    // Opened from an order's recipe request: a custom recipe for that order's product, starting from the current one.
    if (forOrder && asked && d.canEdit) { st.view = 'wizard'; st.wiz = { ...loadWiz(d, asked.id, user), step: 1, kind: 'custom', forOrder }; }
    else if (ctx.query.get('new') === '1' && d.canEdit) { st.view = 'wizard'; st.wiz = blankWiz(); }
    else if (finished.some(i => String(i.id) === ctx.query.get('product'))) { st.view = 'product'; st.pid = Number(ctx.query.get('product')); }
  }
  const go = (view, extra = {}) => { Object.assign(st, { view, ...extra }); ctx.refresh(); };
  const reload = async () => { st.data = await api('/recipes'); st.at = Date.now(); st.used = undefined; ctx.refresh(); };
  if (st.view === 'wizard' && st.wiz) return wizard(ctx, d, go);
  const product = finished.find(i => i.id === st.pid);
  if (st.view === 'product' && product) return productPage(ctx, d, standing(d, product, user), go, reload);
  return listPage(ctx, d, go);
}

function listPage(ctx, d, go) {
  const st = ctx.state;
  const all = listRows(d, state.me.user);
  const q = (st.filter || '').toLowerCase();
  const rows = q ? all.filter(r => r.product.name.toLowerCase().includes(q)) : all;
  return [
    head('Recipes', 'What goes into each product. A change becomes a new version that a Quality Manager approves.',
      d.canEdit ? h('button', { type: 'button', class: 'btn pri', 'data-key': 'rb-new', onclick: () => go('wizard', { wiz: blankWiz() }) }, 'New recipe') : null),
    card(null,
      all.length > FILTER_OVER ? h('div', { class: 'rb-filter' }, h('input', { type: 'search', 'aria-label': 'Find a product', placeholder: 'Find a product', value: st.filter || '', oninput: e => { st.filter = e.target.value; ctx.refresh(); } })) : null,
      !all.length ? empty('There are no products yet. Add a recipe to create the first one.')
        : !rows.length ? empty('No product matches that name.')
          : h('div', { class: 'tablew' }, h('table', { class: 'rb-table rb-products' },
            h('thead', {}, h('tr', {}, ['Product', 'Version', 'Status', 'Last change', 'Items', 'Who acts'].map((t, i) => h('th', { class: i === 1 || i === 4 ? 'num' : null }, t)))),
            h('tbody', {}, rows.map(r => h('tr', { 'data-key': `rbp-${r.product.id}` },
              h('td', {}, h('button', { type: 'button', class: 'rb-link', onclick: () => go('product', { pid: r.product.id, tab: 'recipe', compare: [] }) }, r.product.name)),
              h('td', { class: 'num' }, r.version ?? '—'), h('td', {}, badge(r.status, r.tone)), h('td', {}, day(r.last)),
              h('td', { class: 'num' }, r.components || '—'), h('td', {}, r.action)))))))
  ];
}

function productPage(ctx, d, s, go, reload) {
  const st = ctx.state;
  const user = state.me.user;
  const p = s.product;
  const tab = st.tab || 'recipe';
  const open = s.open;
  const mine = open?.created_by === user.id;
  const send = (v, action) => attempt(async () => {
    await api(`/recipes/versions/${v.id}/${action}`, { method: 'POST', body: { version: v.version } });
    toast(action === 'submit' ? 'Sent for approval' : 'Moved back to draft');
    await reload();
  });
  const decide = (v, action) => {
    const reason = h('textarea', { rows: 3, 'aria-label': 'Reason' });
    const problem = h('small', { class: 'field-error', hidden: true });
    dialog(`${action === 'approve' ? 'Approve' : 'Reject'} version ${v.version_no}`, h('div', {},
      isMd(user) ? h('p', { class: 'mute' }, 'As Managing Director you give the reason for the record.') : null,
      h('label', { class: 'fld' }, action === 'approve' && !isMd(user) ? 'Note (optional)' : 'Reason', reason, problem)), async () => {
      if ((isMd(user) || action === 'reject') && !reason.value.trim()) { problem.textContent = 'Enter a reason.'; problem.hidden = false; throw new Error('A reason is needed.'); }
      await api(`/recipes/versions/${v.id}/${action}`, { method: 'POST', body: { version: v.version, reason: reason.value } });
      toast(action === 'approve' ? 'Recipe approved' : 'Recipe rejected');
      await reload();
    }, action === 'approve' ? 'Approve' : 'Reject');
  };
  const change = () => go('wizard', { wiz: { ...loadWiz(d, p.id, user), step: 1 } });

  // One main button that fits the state.
  let main = null;
  const second = [];
  if (open?.status === 'pending' && !mine && canDecide(user)) {
    main = h('button', { type: 'button', class: 'btn pri', onclick: () => decide(open, 'approve') }, 'Approve');
    second.push(h('button', { type: 'button', class: 'btn danger', onclick: () => decide(open, 'reject') }, 'Reject'));
  } else if (open?.status === 'draft' && mine && d.canEdit) {
    main = h('button', { type: 'button', class: 'btn pri', onclick: () => send(open, 'submit') }, 'Submit for approval');
    second.push(h('button', { type: 'button', class: 'btn', onclick: change }, 'Edit draft'));
  } else if (open?.status === 'pending' && mine) {
    main = h('button', { type: 'button', class: 'btn pri', onclick: () => send(open, 'withdraw') }, 'Withdraw');
  } else if (d.canEdit) {
    main = h('button', { type: 'button', class: 'btn pri', onclick: change }, s.components ? 'Change recipe' : 'Add recipe');
  }
  const note = open ? ({
    pending: `Version ${open.version_no} is waiting for approval.`,
    draft: mine ? `You have a draft, version ${open.version_no}, that is not sent yet.` : `Version ${open.version_no} is a draft by someone else.`,
    rejected: `Version ${open.version_no} was rejected.${open.decision_note ? ` Reason: ${open.decision_note}` : ''}`
  })[open.status] : null;

  const versions = d.versions?.[p.id] || [];
  const picked = (st.compare ??= []);
  if (tab === 'versions' && st.used === undefined) { st.used = []; api('/insights/work_orders').then(r => { st.used = r.rows || []; ctx.refresh(); }, () => {}); }
  const toggle = id => { const at = picked.indexOf(id); if (at >= 0) picked.splice(at, 1); else { picked.push(id); if (picked.length > 2) picked.shift(); } ctx.refresh(); };
  const [a, b] = picked.map(id => versions.find(v => v.id === id)).filter(Boolean).sort((x, y) => x.version_no - y.version_no);
  const history = versions.length ? versions.map(v => {
    const used = (st.used || []).filter(w => w.recipe_version_id === v.id);
    const stamp = [`Created ${day(v.created_at)}`, v.submitted_at ? `sent ${day(v.submitted_at)}` : null, v.decided_at ? `decided ${day(v.decided_at)}` : null, v.effective_from ? `effective ${day(v.effective_from)}` : null].filter(Boolean).join(' · ');
    return h('li', { class: 'rb-version', 'data-key': `rbv-${v.id}` },
      h('div', { class: 'rb-vmain' }, h('b', {}, `Version ${v.version_no}`), ' ', badge(v.status === 'pending' ? 'Waiting for approval' : nice(v.status), v.status === 'approved' ? 'good' : v.status === 'pending' ? 'warn' : v.status === 'rejected' ? 'bad' : ''),
        v.customer ? h('small', {}, 'For customer: ', v.customer) : null,
        h('small', {}, `${nice(v.kind)} · yield ${v.yield_pct}% · ${v.components.length} items`), h('small', {}, stamp),
        v.note ? h('small', {}, `Note: ${v.note}`) : null, v.decision_note ? h('small', {}, `Decision: ${v.decision_note}`) : null,
        h('small', {}, used.length ? ['Used by work orders: ', ...used.flatMap((w, i) => [i ? ', ' : null, h('a', { href: `#/r/work_orders/${w.id}` }, w.number || `#${w.id}`)])] : 'Not used by any work order')),
      h('div', { class: 'rb-vacts' },
        h('label', { class: 'rb-chk' }, h('input', { type: 'checkbox', checked: picked.includes(v.id), onchange: () => toggle(v.id), 'aria-label': `Compare version ${v.version_no}` }), 'Compare'),
        d.canEdit ? h('button', { type: 'button', class: 'btn sm', onclick: () => go('wizard', { wiz: { ...loadWiz(d, p.id, user), step: 1, rows: linesToRows(d, v.components), kind: v.kind, customer: v.customer_id ? { id: v.customer_id, name: v.customer } : null, yield_pct: String(v.yield_pct), note: '' } }) }, 'Start from this one') : null));
  }) : null;

  return [
    head(p.name, null, h('button', { type: 'button', class: 'btn', onclick: () => go('list') }, 'All recipes'), second, main),
    h('div', { class: 'rb-meta' }, badge(s.status, s.tone), s.version ? h('span', { class: 'mute' }, `Current version ${s.version}`) : null,
      s.approved?.effective_from ? h('span', { class: 'mute' }, `Effective ${day(s.approved.effective_from)}`) : null),
    note ? h('p', { class: 'rb-flag', role: 'status' }, note) : null,
    h('div', { class: 'rb-tabs', role: 'group', 'aria-label': 'Recipe sections' }, [['recipe', 'Recipe'], ['versions', `Versions${versions.length ? ` (${versions.length})` : ''}`]].map(([k, label]) =>
      h('button', { type: 'button', 'data-key': `rbt-${k}`, 'aria-pressed': String(tab === k), class: 'rb-tab', onclick: () => go('product', { tab: k }) }, label))),
    tab === 'recipe'
      ? card(null, recipeTable(d, d.recipes?.[p.id] || [], d.showCost))
      : card(null, history ? h('ul', { class: 'rb-versions' }, history) : empty('No versions yet. Add a recipe to create the first one.'),
        a && b ? comparison(d, a, b) : versions.length > 1 ? h('p', { class: 'mute' }, 'Tick two versions to compare them.') : null)
  ];
}

/* ---------- the builder ---------- */

/** The customer a custom recipe is for. Only names are read here; leaving it blank is fine. */
function customerField(d, w) {
  const hint = h('small', { role: 'status' });
  const take = choice => {
    w.customer = choice.name ? { id: choice.id, name: choice.name } : null;
    hint.textContent = !choice.name ? (w.forOrder ? "Optional. Left blank, it is the order's customer." : 'Optional. Leave it blank if the recipe is not for one customer.')
      : choice.id ? '' : d.canCreateCustomers ? 'A new customer will be added when you save.' : 'Choose a customer from the list, or leave it blank.';
  };
  const pick = pickBox({ label: 'Customer', allowNew: d.canCreateCustomers, value: w.customer?.id ? { id: w.customer.id, label: w.customer.name } : w.customer?.name || '',
    search: (q, page) => api('/recipes/customers?' + new URLSearchParams({ q, page })), onPick: take, onEdit: take });
  take(w.customer || { name: '' });
  return h('label', { class: 'rb-f' }, h('span', {}, 'Customer (optional)'), pick.node, hint);
}

function wizard(ctx, d, go) {
  const st = ctx.state;
  const user = state.me.user;
  const w = st.wiz;
  const set = fn => { fn(); ctx.refresh(); };
  const typed = (obj, key) => e => { obj[key] = e.target.value; ctx.refresh(); };
  const c = costOf(d, w);
  const bad = problemsOf(d, w);
  const finished = d.items.filter(i => i.kind === 'finished');
  const unit = unitName(d, w);
  const title = w.mode === 'existing' && w.productId ? `${w.resumed || d.recipes?.[w.productId]?.length ? 'Change' : 'Add'} recipe: ${c.product?.name || ''}` : 'New recipe';
  const goStep = n => { set(() => { w.step = n; }); setTimeout(() => document.querySelector('.rb-step h2')?.focus(), 90); };
  const fresh = async () => { st.data = await api('/recipes'); st.at = Date.now(); return st.data; };

  const save = async submit => {
    if (bad.length) return toast(bad[0], true);
    const custom = w.forOrder || w.kind === 'custom';
    const who = custom && w.customer?.name ? w.customer : null;
    if (who && !who.id && !d.canCreateCustomers) return toast('That customer is not in the list. Choose one from the list or leave it blank.', true);
    const body = {
      product: w.mode === 'existing' ? { id: Number(w.productId) } : { ...w.product },
      ...(w.versionId ? { version_id: w.versionId, version: w.version } : {}),
      kind: w.forOrder ? 'custom' : w.kind, ...(w.forOrder ? { for_order: w.forOrder } : {}), customer_id: who?.id ?? null, yield_pct: num(w.yield_pct) || 100, effective_from: w.effective_from || undefined, note: w.note,
      components: w.rows.map(r => ({
        component_id: r.isNew ? null : Number(r.component_id), new: r.isNew ? { ...r.newItem } : undefined,
        qty: r.unit, waste_pct: num(r.waste_pct), stage: r.stage || stageFor(r.isNew ? r.newItem.kind : kindOf(d, r.component_id)), note: r.note
      }))
    };
    try {
      if (who && !who.id) body.customer_id = who.id = await customerIdFor(who, (path, input) => api(path, { method: 'POST', body: input }));
      const res = await api('/recipes', { method: 'POST', body });
      const data = await fresh();
      if (submit) {
        const v = data.versions[res.product_id].find(x => x.id === res.version_id);
        await api(`/recipes/versions/${v.id}/submit`, { method: 'POST', body: { version: v.version } });
        await fresh();
      }
      toast(submit ? 'Sent for approval' : 'Draft saved');
      Object.assign(st, { view: 'product', pid: res.product_id, tab: 'recipe', wiz: null, used: undefined, compare: [] });
      ctx.refresh();
    } catch (e) { toast(e.message, true); }
  };
  const cancel = () => { if (!w.rows.length || confirm('Leave without saving? What you entered will be lost.')) go('list', { wiz: null }); };

  const steps = h('ol', { class: 'rb-steps', 'aria-label': 'Progress' }, STEPS.map((t, i) =>
    h('li', { 'data-key': `rbs-${i}`, class: i < w.step ? 'done' : i === w.step ? 'now' : null, 'aria-current': i === w.step ? 'step' : null }, h('i', {}, i < w.step ? '✓' : String(i + 1)), h('span', {}, t))));

  let body;
  if (w.step === 0) {
    const copyFrom = finished.filter(i => d.recipes?.[i.id]?.length && String(i.id) !== w.productId);
    const p = w.product;
    const txt = (key, label, props = {}) => field(label, h('input', { ...props, value: p[key], oninput: typed(p, key) }));
    body = [
      h('h2', { tabindex: -1 }, 'Which product is this recipe for?'),
      h('div', { class: 'rb-toggle', role: 'group', 'aria-label': 'Product' }, [['existing', 'A product we already have'], ['new', 'A new product']].map(([v, label]) =>
        h('button', { type: 'button', 'data-key': `rbm-${v}`, 'aria-pressed': String(w.mode === v), disabled: v === 'new' && !d.canCreateItems, onclick: () => set(() => { w.mode = v; }) }, label))),
      d.canCreateItems ? null : h('small', { class: 'mute' }, 'A new product or new item has to be added by a Procurement Manager or the Managing Director.'),
      w.mode === 'existing'
        ? field('Product', pickBox({ label: 'Product', options: choices(finished), value: choices(finished).find(r => String(r.id) === w.productId) || '',
          onPick: r => { st.wiz = loadWiz(d, r.id, user); ctx.refresh(); } }).node,
          w.resumed ? `Carrying on with your draft, version ${w.resumed}.` : w.productId && w.rows.length ? 'Starts from the current approved recipe.' : null)
        : h('div', { class: 'rb-grid' },
          txt('name', 'Product name', { placeholder: 'For example Mangifera indica nectar, 500 ml', required: true }),
          field('Sold per', h('select', { value: p.uom, onchange: e => set(() => { p.uom = e.target.value; }) }, ['case', 'pack', 'bottle', 'can', 'L'].map(u => h('option', { value: u }, u)))),
          field(['List price', ` (${shownCurrency()})`], amountBox(p, 'price', ctx.refresh)),
          txt('shelf_life_days', 'Shelf life (days)', { type: 'number', min: 0, step: 1 }),
          txt('code', 'Code (optional)', { placeholder: 'Made for you if left empty' })),
      copyFrom.length ? field('Start from an existing recipe', pickBox({ label: 'Start from an existing recipe', options: choices(copyFrom),
        onPick: r => set(() => { w.rows = linesToRows(d, d.recipes[r.id]); }) }).node, 'Optional. You can change every line in the next step.') : null
    ];
  } else if (w.step === 1) {
    const n = size(w.batch);
    const basisLabel = w.basis === 'batch' ? `batch of ${format(n, 'number')}` : `one ${unit}`;
    const addRow = group => set(() => { w.rows.push(row({ group, newItem: { name: '', kind: group === 'packaging' ? 'pack' : 'raw', uom: group === 'packaging' ? 'pcs' : 'kg', std_cost: '' } })); });
    const lineView = (l, i) => {
      const { r, item, each } = l;
      const options = d.items.filter(it => (r.group === 'packaging' ? it.kind === 'pack' : it.kind !== 'pack') && String(it.id) !== w.productId);
      const move = dir => set(() => { const j = i + dir; [w.rows[i], w.rows[j]] = [w.rows[j], w.rows[i]]; });
      const nm = r.newItem;
      const record = choice => {
        r.typed = choice.name;
        r.component_id = choice.id ? String(choice.id) : '';
        r.isNew = choice.isNew;
        if (r.isNew) nm.name = choice.name;
      };
      const component = pickBox({ label: 'Item, line ' + (i + 1), value: r.typed ?? item?.name ?? '', options: choices(options), allowNew: d.canCreateItems,
        onEdit: record, onPick: choice => { record(choice); ctx.refresh(); } });
      component.input.addEventListener('change', () => ctx.refresh());
      return h('li', { class: 'rb-line', 'data-key': `rbl-${r.key}` },
        h('div', { class: 'rb-main' },
          h('div', { class: 'pot' },
            component.node,
            r.isNew ? h('small', { class: 'mute pot-hint', role: 'status' }, `New: ${nm.name}`)
              : r.typed && !r.component_id ? h('small', { class: 'mute pot-hint', role: 'status' }, 'This item is not in the list. Ask a Procurement Manager or the Managing Director to add it.') : null,
            r.isNew ? h('div', { class: 'rb-new' },
              h('select', { 'aria-label': 'Unit of the new item', value: nm.uom, onchange: e => set(() => { nm.uom = e.target.value; }) }, UNITS.map(u => h('option', { value: u }, u))),
              r.group === 'ingredient' ? h('select', { 'aria-label': 'Kind of the new item', value: nm.kind, onchange: e => set(() => { nm.kind = e.target.value; }) }, [['raw', 'Ingredient'], ['utility', 'Utility']].map(([v, t]) => h('option', { value: v }, t))) : null,
              amountBox(nm, 'std_cost', ctx.refresh, { 'aria-label': 'Cost of one unit of the new item', placeholder: 'Cost per unit' })) : null),
          h('span', { class: 'rb-qty' },
            h('input', { type: 'number', min: 0, step: 'any', 'aria-label': `Quantity for ${basisLabel}, line ${i + 1}`, placeholder: '0', value: showQty(r.unit, w.basis, n), oninput: e => { r.unit = readQty(e.target.value, w.basis, n); ctx.refresh(); } }),
            h('small', {}, r.isNew ? nm.uom : item?.uom || '')),
          d.showCost ? h('span', { class: 'rb-cost' }, each == null ? 'No cost' : money(each)) : null,
          h('button', { type: 'button', class: 'btn sm ghost', 'aria-expanded': String(r.more), onclick: () => set(() => { r.more = !r.more; }) }, r.more ? 'Less' : 'More'),
          h('button', { type: 'button', class: 'btn sm ghost', 'aria-label': `Remove line ${i + 1}`, onclick: () => set(() => { w.rows.splice(i, 1); }) }, 'Remove')),
        r.more ? h('div', { class: 'rb-more' },
          field('Waste %', h('input', { type: 'number', min: 0, max: 50, step: 'any', placeholder: '0', value: r.waste_pct, oninput: typed(r, 'waste_pct') })),
          field('Used at', h('select', { value: r.stage || stageFor(r.isNew ? nm.kind : item?.kind), onchange: e => set(() => { r.stage = e.target.value; }) }, d.stages.map(s => h('option', { value: s }, STAGE_LABEL[s] || nice(s))))),
          field('Note', h('input', { maxlength: 200, placeholder: 'For example add after the chill', value: r.note, oninput: typed(r, 'note') })),
          h('span', { class: 'rb-move' },
            h('button', { type: 'button', class: 'btn sm', disabled: i === 0, onclick: () => move(-1) }, 'Move up'),
            h('button', { type: 'button', class: 'btn sm', disabled: i === w.rows.length - 1, onclick: () => move(1) }, 'Move down'))) : null);
    };
    body = [
      h('h2', { tabindex: -1 }, 'What goes into it?'),
      h('div', { class: 'rb-basis' }, h('span', {}, 'Enter quantities'), h('div', { class: 'rb-toggle', role: 'group', 'aria-label': 'Quantities are given for' }, [['unit', `For one ${unit}`], ['batch', `For a batch of ${format(n, 'number')}`]].map(([v, label]) =>
        h('button', { type: 'button', 'data-key': `rbb-${v}`, 'aria-pressed': String(w.basis === v), onclick: () => set(() => { w.basis = v; }) }, label))),
      w.basis === 'batch' ? h('input', {
        type: 'number', min: 1, step: 1, class: 'rb-batch', 'aria-label': 'Units in a batch', value: String(w.batch),
        // The numbers on screen stay as typed; only the per-unit quantities behind them change.
        oninput: e => { const [was, now] = [size(w.batch), size(e.target.value)]; w.rows.forEach(r => { if (r.unit != null) r.unit = (r.unit * was) / now; }); w.batch = e.target.value; ctx.refresh(); }
      }) : null),
      GROUPS.map(([g, label]) => {
        const mine = c.lines.map((l, i) => [l, i]).filter(([l]) => l.r.group === g);
        return h('section', { class: 'rb-group', 'data-key': `rbg-${g}`, 'aria-label': label },
          h('div', { class: 'rb-ghead' }, h('h3', {}, label), h('span', { class: 'mute' }, mine.length ? `Quantity for ${basisLabel}` : '')),
          mine.length ? h('ul', { class: 'rb-lines' }, mine.map(([l, i]) => lineView(l, i))) : h('p', { class: 'mute rb-none' }, g === 'packaging' ? 'No packaging yet.' : 'No ingredients yet.'),
          h('button', { type: 'button', class: 'btn sm', onclick: () => addRow(g) }, g === 'packaging' ? '+ Add packaging' : '+ Add ingredient'));
      })
    ];
  } else {
    const price = c.product?.price;
    const margin = price ? (price - c.total) / price : null;
    const advice = adviceOf(d, w, c);
    body = [
      h('h2', { tabindex: -1 }, 'Check and send'),
      h('div', { class: 'rb-review' },
        h('div', {},
          h('dl', { class: 'rb-facts' },
            h('dt', {}, 'Product'), h('dd', {}, c.product?.name || '—'),
            h('dt', {}, 'Items'), h('dd', {}, `${w.rows.length} (${w.rows.filter(r => r.group === 'ingredient').length} ingredient lines, ${w.rows.filter(r => r.group === 'packaging').length} packaging lines)`),
            d.showCost ? [h('dt', {}, `Cost of one ${unit}`), h('dd', {}, money(c.total)), h('dt', {}, `Cost of a batch of ${format(size(w.batch), 'number')}`), h('dd', {}, money(c.total * size(w.batch)))] : null,
            d.showCost && price ? [h('dt', {}, 'Share left after materials'), h('dd', {}, `${Math.round(margin * 100)}%`)] : null),
          d.showCost && c.shares.length ? h('ul', { class: 'rb-shares', 'aria-label': 'Where the cost goes' }, c.shares.map(s => h('li', {}, h('span', {}, s.label), h('i', { style: `--w:${s.pct}%` }), h('b', {}, s.pct ? `${s.pct}%` : '<1%')))) : null,
          bad.length ? h('div', { class: 'rb-problems', role: 'alert' }, h('b', {}, 'Fix before saving'), h('ul', {}, bad.map(t => h('li', {}, t)))) : h('p', { class: 'rb-ready' }, '✓ Ready to save.'),
          advice.length ? h('ul', { class: 'rb-advice' }, advice.map(t => h('li', {}, t))) : null),
        h('div', { class: 'rb-form' },
          field('Effective from', h('input', { type: 'date', value: w.effective_from, oninput: typed(w, 'effective_from') }), 'Leave empty to use it as soon as it is approved.'),
          field('What changed and why', h('textarea', { rows: 3, maxlength: 500, value: w.note, oninput: typed(w, 'note') })),
          w.forOrder || w.kind === 'custom' ? customerField(d, w) : null,
          h('details', { class: 'rb-details' }, h('summary', {}, 'More details'),
            field('Recipe type', h('select', { value: w.kind, onchange: e => set(() => { w.kind = e.target.value; }) }, [['standard', 'Standard'], ['custom', 'Custom, for one customer or order']].map(([v, l]) => h('option', { value: v }, l)))),
            field('Yield %', h('input', { type: 'number', min: 1, max: 100, step: 'any', value: w.yield_pct, oninput: typed(w, 'yield_pct') })))))
    ];
  }

  const hint = w.step === 0 && !(w.mode === 'existing' ? w.productId : w.product.name.trim()) ? 'Choose or name a product to continue.' : null;
  return [
    head(title, null, h('button', { type: 'button', class: 'btn', onclick: cancel }, 'Cancel')),
    card(null, steps, h('div', { class: 'rb-step' }, body),
      h('div', { class: 'rb-nav' },
        w.step > 0 ? h('button', { type: 'button', class: 'btn', onclick: () => goStep(w.step - 1) }, 'Back') : h('span', {}),
        hint ? h('small', { class: 'mute' }, hint) : h('span', {}),
        w.step === 2
          ? h('span', { class: 'rb-final' },
            h('button', { type: 'button', class: 'btn', disabled: bad.length > 0 || !d.canEdit, onclick: () => save(false) }, 'Save draft'),
            h('button', { type: 'button', class: 'btn pri', disabled: bad.length > 0 || !d.canEdit, onclick: () => save(true) }, 'Submit for approval'))
          : h('button', { type: 'button', class: 'btn pri', disabled: Boolean(hint), onclick: () => goStep(w.step + 1) }, 'Next')))
  ];
}
