import { h, s, nice, relay, format } from './ui.js';
import { withUnit } from './units.js';

const STATES = {
  not_started: ['○', 'Not started', ''],
  in_progress: ['◐', 'In progress', 'info'],
  done: ['✓', 'Done', 'good'],
  awaiting_approval: ['◇', 'Awaiting approval', 'warn'],
  delayed: ['▲', 'Delayed', 'warn'],
  blocked: ['■', 'Blocked', 'bad'],
  failed: ['×', 'Failed', 'bad'],
  on_hold: ['Ⅱ', 'On hold', 'warn'],
  not_required: ['–', 'Not required', '']
};

export function stationState(state) {
  const [shape, label, tone] = STATES[state] || ['○', state ? nice(state) : 'Not available', ''];
  return h('span', { class: `metro-state ${tone}` }, h('span', { 'aria-hidden': 'true' }, shape), label);
}

// Phone layout: space next to each junction is reserved for its diagonals, so the
// route grows downwards. Labels stay in the straight part of each gap.
function layoutVertical(stations, branches, { expanded }) {
  const vertical = true;
  const index = new Map(stations.map((station, i) => [station.key, i]));
  const groups = new Map();
  for (const branch of branches) {
    const from = index.get(branch.from);
    const to = index.get(branch.to);
    if (from == null || to == null || from === to) continue;
    const first = Math.min(from, to);
    const last = Math.max(from, to);
    const key = `section-${first}-${last}`;
    if (!groups.has(key)) groups.set(key, { key, first, last, rows: [] });
    groups.get(key).rows.push({ branch, reverse: from > to });
  }

  const primary = vertical ? 88 : 124;
  const track = vertical ? 142 : 74;
  const origin = vertical ? 128 : 62;
  const gaps = Array.from({ length: Math.max(0, stations.length - 1) }, () => ({ left: 0, right: 0, slots: 0 }));
  const lanes = [];
  const rows = [];
  for (const { key, first, last, rows: group } of [...groups.values()].sort((a, b) => a.first - b.first || a.last - b.last)) {
    const open = expanded.has(key);
    const shown = group.slice(0, open ? undefined : 4);
    if (group.length > 4) shown.push({ toggle: { key, count: group.length - 4, open } });

    for (const row of shown) {
      let lane = lanes.findIndex(end => end <= first);
      if (lane < 0) lane = lanes.length;
      lanes[lane] = last;
      const depth = (lane + 1) * track;
      gaps[first].left = Math.max(gaps[first].left, depth);
      gaps[last - 1].right = Math.max(gaps[last - 1].right, depth);
      const stops = row.branch?.stops || [];
      const slots = Array.from({ length: stops.length + 1 }, (_, i) => {
        const step = Math.floor(i * (last - first) / (stops.length + 1));
        return row.reverse ? last - 1 - step : first + step;
      });
      for (const [gap, points] of Object.entries(Object.groupBy(slots, i => i))) {
        gaps[gap].slots = Math.max(gaps[gap].slots, points.length);
      }
      rows.push({ ...row, first, last, depth, stops, slots });
    }
  }

  const positions = [primary / 2];
  for (const { left, right, slots } of gaps) {
    positions.push(positions.at(-1) + left + right + primary * Math.max(1, slots));
  }
  const at = (main, cross = 0) => vertical ? { x: origin + cross, y: main } : { x: main, y: origin + cross };
  const trunk = stations.map(({ key }, i) => ({ key, ...at(positions[i]) }));
  const lines = [];
  const toggles = [];
  for (const { branch, toggle, first, last, depth, reverse, stops, slots } of rows) {
    const start = positions[first];
    const end = positions[last];
    const points = [at(start), at(start + depth, depth), at(end - depth, depth), at(end)];
    if (reverse) points.reverse();
    const locations = [];
    for (const [gap, indexes] of Object.entries(Object.groupBy(slots.keys(), i => slots[i]))) {
      const { left, right } = gaps[gap];
      const low = positions[gap] + left;
      const high = positions[Number(gap) + 1] - right;
      indexes.forEach((i, j) => {
        const fraction = (j + 0.5) / indexes.length;
        locations[i] = at(low + (high - low) * (reverse ? 1 - fraction : fraction), depth);
      });
    }
    if (toggle) toggles.push({ ...toggle, ...locations[0], points });
    else lines.push({ key: branch.key, points, label: locations[0], stops: stops.map((stop, i) => ({ key: stop.key, ...locations[i + 1] })) });
  }

  const length = stations.length ? positions.at(-1) + primary / 2 : 0;
  const breadth = origin + lanes.length * track + (lanes.length ? (vertical ? 131 : 73) : 20);
  return { trunk, branches: lines, toggles, width: vertical ? breadth : length, height: vertical ? length : breadth };
}


const FIT = { spacing: 94, trunkW: 90, origin: 88, base: 34, pitch: 48, stopW: 60, foldW: 100, moreW: 72, edge: 6 };

// Wide layout: the trunk keeps one fixed pitch so every station fits. Branches share
// tracks (shorter ones nearest the trunk), a finished or crowded branch folds into one
// labelled stop, and only a branch the person opens may push the trunk apart.
function layoutFit(stations, branches, { expanded }) {
  const { spacing, trunkW, origin, base, pitch, stopW, foldW, moreW, edge } = FIT;
  const index = new Map(stations.map((station, i) => [station.key, i]));
  const sections = new Map();
  for (const branch of branches) {
    const from = index.get(branch.from);
    const to = index.get(branch.to);
    if (from == null || to == null || from === to) continue;
    const first = Math.min(from, to);
    const last = Math.max(from, to);
    const key = `section-${first}-${last}`;
    if (!sections.has(key)) sections.set(key, { key, first, last, rows: [] });
    sections.get(key).rows.push({ branch, first, last, reverse: from > to });
  }
  const entries = [];
  for (const { key, first, last, rows } of sections.values()) {
    const open = expanded.has(key);
    rows.slice(0, open ? undefined : 4).forEach(row => entries.push(row));
    if (rows.length > 4) entries.push({ toggle: { key, count: rows.length - 4, open }, first, last, reverse: false });
  }
  entries.sort((a, b) => (a.last - a.first) - (b.last - b.first) || a.first - b.first);
  const lanes = [];
  for (const entry of entries) {
    let lane = lanes.findIndex(used => used.every(o => o.last <= entry.first || o.first >= entry.last));
    if (lane < 0) lane = lanes.push([]) - 1;
    lanes[lane].push(entry);
    entry.lane = lane;
    entry.depth = base + lane * pitch;
    entry.forced = !!entry.branch && expanded.has(entry.branch.key);
    entry.folded = !entry.branch ? false : !entry.forced && (expanded.has('close:' + entry.branch.key) || entry.branch.state === 'done');
  }
  const deepest = base + Math.max(0, lanes.length - 1) * pitch;
  const extra = Array.from({ length: Math.max(0, stations.length - 1) }, () => 0);
  for (const entry of entries.filter(e => e.forced)) {
    const gaps = entry.last - entry.first;
    const need = (entry.branch.stops.length + 1) * stopW + 2 * (deepest + pitch);
    for (let g = entry.first; g < entry.last; g++) extra[g] = Math.max(extra[g], Math.max(0, need / gaps - spacing));
  }
  const positions = [spacing / 2];
  extra.forEach(e => positions.push(positions.at(-1) + spacing + e));
  for (const entry of entries) { entry.start = positions[entry.first]; entry.end = positions[entry.last]; }

  const at = (x, y = 0) => ({ x, y: origin + y });
  const boxes = stations.map((_, i) => ({ track: 'trunk', x0: positions[i] - trunkW / 2, x1: positions[i] + trunkW / 2 }));
  const placed = lanes.map(() => []);
  // Centres for `count` boxes of width w on this entry's track: inside the straight
  // part, clear of other tracks' diagonals and of labels already on the track.
  const place = (entry, count, w, relaxed) => {
    const { start, end, depth: d } = entry;
    const lo = start + d + edge;
    const hi = end - d - edge;
    const blocked = relaxed ? [] : [
      ...entries.filter(o => o.lane > entry.lane).flatMap(o => [[o.start + d, o.start + d + pitch], [o.end - d - pitch, o.end - d]]),
      ...placed[entry.lane].map(b => [b.x0, b.x1])];
    let free = [[lo - w / 2, hi + w / 2]];
    for (const [a, b] of blocked.sort((x, y) => x[0] - y[0])) {
      free = free.flatMap(([x, y]) => b <= x || a >= y ? [[x, y]] : [[x, Math.min(y, a)], [Math.max(x, b), y]]).filter(([x, y]) => y > x);
    }
    const spans = free.map(([x, y]) => ({ lo: Math.max(x + w / 2, lo), hi: Math.min(y - w / 2, hi) }))
      .filter(s => s.hi >= s.lo).map(s => ({ ...s, cap: Math.floor((s.hi - s.lo) / w) + 1 }));
    if (count === 1) {
      const best = spans.sort((a, b) => b.hi - b.lo - (a.hi - a.lo))[0];
      return best ? [(best.lo + best.hi) / 2] : null;
    }
    if (spans.reduce((n, s) => n + s.cap, 0) < count) return null;
    const out = [];
    for (const s of spans) {
      const k = Math.min(s.cap, count - out.length);
      for (let i = 0; i < k; i++) out.push(k === 1 ? (s.lo + s.hi) / 2 : s.lo + i * (s.hi - s.lo) / (k - 1));
    }
    return out;
  };
  const lines = [];
  const toggles = [];
  for (const entry of [...entries].sort((a, b) => a.lane - b.lane || a.start - b.start)) {
    const { start, end, depth: d, lane, reverse } = entry;
    const points = [at(start), at(start + d, d), at(end - d, d), at(end)];
    if (reverse) points.reverse();
    const stops = entry.branch?.stops || [];
    let width = entry.toggle ? moreW : foldW;
    let folded = !entry.branch || entry.folded;
    let centres = folded ? null : place(entry, stops.length + 1, stopW);
    if (centres) width = stopW;
    else {
      folded = true;
      centres = place(entry, 1, width) || place(entry, 1, width, true) || [(start + end) / 2];
    }
    centres.forEach(x => placed[lane].push({ x0: x - width / 2, x1: x + width / 2 }));
    centres.forEach(x => boxes.push({ track: lane, x0: x - width / 2, x1: x + width / 2 }));
    const spots = (reverse ? [...centres].reverse() : centres).map(x => at(x, d));
    if (entry.toggle) toggles.push({ ...entry.toggle, ...spots[0], points });
    else lines.push({ key: entry.branch.key, points, folded, steps: stops.length, label: spots[0],
      stops: folded ? [] : stops.map((stop, i) => ({ key: stop.key, ...spots[i + 1] })) });
  }
  const breadth = lanes.length ? origin + deepest + pitch + 12 : origin + 20;
  const trunk = stations.map(({ key }, i) => ({ key, ...at(positions[i]) }));
  return { trunk, branches: lines, toggles, boxes, width: stations.length ? positions.at(-1) + spacing / 2 : 0, height: breadth };
}

export function layoutMetro(stations, branches, { vertical = false, expanded = new Set() } = {}) {
  return (vertical ? layoutVertical : layoutFit)(stations, branches, { expanded });
}

const position = ({ x, y }) => `left:${x}px;top:${y}px`;
export const stopKey = (branch, stop) => `${branch}/${stop}`;

function rounded([a, b, c, d]) {
  const toward = (p, q) => {
    const ratio = Math.min(8 / Math.hypot(q.x - p.x, q.y - p.y), 0.5);
    return `${p.x + (q.x - p.x) * ratio} ${p.y + (q.y - p.y) * ratio}`;
  };
  return `M ${a.x} ${a.y} L ${toward(b, a)} Q ${b.x} ${b.y} ${toward(b, c)} L ${toward(c, b)} Q ${c.x} ${c.y} ${toward(c, d)} L ${d.x} ${d.y}`;
}

// Centre the chosen station inside the route's own scroll box. Only the box scrolls:
// the page does not move and focus stays where it is.
function reveal(root) {
  const box = [...root.querySelectorAll('.metro-scroll')].find(node => node.offsetParent);
  const mark = box?.querySelector('[aria-current]');
  if (!mark) return;
  const a = box.getBoundingClientRect();
  const b = mark.getBoundingClientRect();
  box.scrollLeft += b.left - a.left - (box.clientWidth - b.width) / 2;
  box.scrollTop += b.top - a.top - (box.clientHeight - b.height) / 2;
}

export function metroMap(stations, branches, { selected, expanded, select, toggle }) {
  const branchByKey = new Map(branches.map(branch => [branch.key, branch]));
  const render = vertical => {
    const layout = layoutMetro(stations, branches, { vertical, expanded });
    const { trunk, width, height } = layout;
    const button = (station, key, point) => h('button', {
      type: 'button', class: 'metro-stop', 'data-key': key, 'data-station': key, style: position(point),
      'aria-expanded': String(selected === key), 'aria-current': selected === key ? 'step' : null,
      'aria-controls': 'order-station', onclick: () => select(key)
    }, h('span', { class: 'metro-stop-label' }, station.label, stationState(station.state)));
    const rails = s('svg', { width, height, 'aria-hidden': 'true', class: 'metro-rails' },
      trunk.length ? s('polyline', { points: trunk.map(p => `${p.x},${p.y}`).join(' ') }) : null,
      layout.branches.map(line => s('path', { class: `metro-branch ${branchByKey.get(line.key).kind}`, d: rounded(line.points) })),
      layout.toggles.map(line => s('path', { class: 'metro-branch metro-dashed', d: rounded(line.points) })));
    const branchList = line => {
      const branch = branchByKey.get(line.key);
      if (line.folded) {
        return h('ol', { class: 'metro-stops', 'aria-label': branch.label, 'data-key': line.key },
          h('li', { 'data-key': line.key }, h('button', {
            type: 'button', class: 'metro-stop metro-fold', style: position(line.label), 'aria-expanded': 'false',
            'aria-label': `${branch.label}, ${STATES[branch.state]?.[1] || ''}, ${line.steps} steps. Show steps`,
            onclick: () => toggle([line.key], ['close:' + line.key])
          }, h('span', { class: 'metro-stop-label' }, branch.label, stationState(branch.state),
            h('span', { class: 'metro-steps' }, `${line.steps} steps`)))));
      }
      return h('ol', { class: 'metro-stops', 'aria-label': branch.label, 'data-key': line.key },
        h('li', { class: 'metro-branch-name', style: position(line.label) }, vertical ? [branch.label, stationState(branch.state)]
          : h('button', { type: 'button', class: 'metro-fold-toggle', 'aria-expanded': 'true', 'aria-label': `${branch.label}. Hide steps`,
            onclick: () => toggle(['close:' + line.key], [line.key]) }, branch.label, stationState(branch.state))),
        line.stops.map((point, i) => h('li', { 'data-key': point.key }, button(branch.stops[i], stopKey(branch.key, point.key), point))));
    };
    return h('div', { class: `metro-scroll ${vertical ? 'metro-vertical' : 'metro-horizontal'}`, role: 'region', 'aria-label': 'Order route', tabindex: 0 },
      h('div', { class: 'metro-map', style: `width:${width}px;height:${height}px` }, rails,
        h('ol', { class: 'metro-trunk', 'aria-label': 'Main stations' }, trunk.map((point, i) => h('li', { 'data-key': point.key }, button(stations[i], point.key, point)))),
        layout.branches.map(branchList),
        layout.toggles.map(line => h('button', {
          type: 'button', class: 'metro-toggle btn sm', 'data-key': line.key, style: position(line),
          'aria-expanded': String(line.open), onclick: () => line.open ? toggle([], [line.key]) : toggle([line.key], [])
        }, line.open ? 'Show fewer' : `+${line.count} more`))));
  };
  const root = h('div', { class: 'metro-routes', 'data-key': 'route' }, render(false), render(true));
  requestAnimationFrame(() => reveal(root));
  return root;
}

// Where to go after a record is created: null means stay and refresh.
export function createDestination(key, id, fromOrder) {
  if (id == null) return null;
  if (key === 'sales_orders') return `#/order/${id}`;
  return fromOrder ? null : `#/r/${key}/${id}`;
}

/* ---------- the twelve-stop order line (contract v2 sections 8, 9 and 11) ---------- */

export const STAGES = [
  ['order', 'Order placed'], ['recommendation', 'Plant advice'], ['assignment', 'Plant assigned'], ['materials', 'Materials checked'],
  ['budget', 'Budget approved'], ['purchasing', 'Purchasing'], ['incoming', 'Materials inspected'], ['production', 'Production'],
  ['laboratory', 'Lab test'], ['dispatch', 'Dispatch'], ['billing', 'Billing and payment'], ['review', 'Final review']
];

// word: shown under the stop for the three looks that need attention; say: spoken in the stop's name.
export const LOOKS = {
  done: { word: null, say: 'done' },
  now: { word: 'Now', say: 'happening now' },
  waiting: { word: 'Waiting', say: 'waiting for someone' },
  problem: { word: 'Problem', say: 'has a problem' },
  locked: { word: null, say: 'locked until earlier steps are done' },
  not_needed: { word: null, say: 'not needed' }
};
const ACTIVE = ['now', 'waiting', 'problem'];
const lookOf = value => (typeof value === 'string' && Object.hasOwn(LOOKS, value) ? value : null);

/** Always twelve stops in contract order. A stop the server did not return, or returned with a look we do not know, is "Not available". */
export function lineStops(order) {
  const given = new Map((order?.stations || []).map(station => [station?.key, station]));
  return STAGES.map(([key, label]) => {
    const station = given.get(key);
    const look = lookOf(station?.look);
    return {
      key, label: (typeof station?.label === 'string' && station.label) || label, look,
      sentence: look && typeof station.sentence === 'string' ? station.sentence : null,
      locked_by: look === 'locked' ? station.locked_by || null : null,
      station: station || null
    };
  });
}

/** Index of the stop the order is at; -1 when every stop is finished. */
export function atIndex(order, stops = lineStops(order)) {
  const named = stops.findIndex(stop => stop.key === order?.at && ACTIVE.includes(stop.look));
  if (named >= 0) return named;
  const first = stops.findIndex(stop => ACTIVE.includes(stop.look));
  if (first >= 0) return first;
  const open = stops.findIndex(stop => !['done', 'not_needed'].includes(stop.look));
  return open;
}

export const stopName = stop => `${stop.label}, ${stop.look ? LOOKS[stop.look].say : 'not available'}`;

/** Due text for a live order; a settled order has a closing date, never a count of days late. */
export function dueText(days, date, closedAt = null) {
  if (closedAt) return `Closed ${format(closedAt, 'date')}`;
  if (days == null) return date ? `Due ${date}` : 'Due date not available';
  if (days < 0) return `${-days} ${days === -1 ? 'day' : 'days'} late`;
  if (days === 0) return 'Due today';
  return `Due in ${days} ${days === 1 ? 'day' : 'days'}`;
}

/** "2 days ago" from an ISO time; null when there is no usable time. */
export function ago(iso, now = Date.now()) {
  const time = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(time)) return null;
  const minutes = Math.max(0, Math.round((now - time) / 60000));
  if (minutes < 2) return 'just now';
  if (minutes < 90) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.round(hours / 24);
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}

/** Most urgent first: a problem, then late, then waiting for me, then waiting, then the rest; the earlier due date breaks ties. */
export function urgency(order) {
  const stops = lineStops(order);
  const at = stops[atIndex(order, stops)];
  if (order?.headline?.tone === 'bad' || at?.look === 'problem') return 0;
  if (order?.days_left != null && order.days_left < 0) return 1;
  if (order?.needs_me) return 2;
  if (at?.look === 'waiting' || order?.headline?.tone === 'warn') return 3;
  return 4;
}
export const byUrgency = (a, b) => urgency(a) - urgency(b)
  || (a.days_left ?? Infinity) - (b.days_left ?? Infinity)
  || String(a.number ?? '').localeCompare(String(b.number ?? ''), undefined, { numeric: true });

const ICONS = {
  done: [['path', { d: 'M3.5 8.5l3 3 6-6.5' }]],
  waiting: [['circle', { cx: 8, cy: 8, r: 5.5 }], ['path', { d: 'M8 5v3.3l2 1.2' }]],
  problem: [['path', { d: 'M8 3.5v5.5' }], ['circle', { cx: 8, cy: 12.2, r: 1, fill: 'currentColor', stroke: 'none' }]],
  locked: [['rect', { x: 4, y: 7.5, width: 8, height: 6, rx: 1.5 }], ['path', { d: 'M5.8 7.5V5.8a2.2 2.2 0 0 1 4.4 0v1.7' }]],
  not_needed: [['path', { d: 'M4 8h8' }]],
  now: [['circle', { cx: 8, cy: 8, r: 3, fill: 'currentColor', stroke: 'none' }]]
};
const icon = look => s('svg', { class: 'mline-icon', viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' },
  (ICONS[look] || []).map(([tag, props]) => s(tag, props)));

function stopButton(stop, index, { at, selected, onSelect, compact, controls }) {
  const look = stop.look || 'na';
  const word = stop.look ? LOOKS[stop.look].word : null;
  const mark = h('span', { class: 'mline-mark' }, stop.look && !compact ? icon(stop.look) : null);
  const body = compact ? mark : [mark, h('span', { class: 'mline-text' },
    h('span', { class: 'mline-name' }, stop.label),
    word ? h('span', { class: 'mline-word' }, word) : null,
    stop.sentence && ACTIVE.includes(stop.look) ? h('span', { class: 'mline-say' }, stop.sentence) : null)];
  const open = selected === stop.key;
  const props = { class: 'mline-btn', 'data-key': `stop-${stop.key}`, 'data-name': stop.label, 'aria-label': stopName(stop) };
  const node = onSelect
    ? h('button', { ...props, type: 'button', 'aria-expanded': String(open), ...(controls ? { 'aria-controls': controls } : {}), 'aria-current': index === at ? 'step' : null, onclick: () => onSelect(stop.key) }, body)
    : h('span', { ...props, role: 'img' }, body);
  return h('li', { class: `mline-stop is-${look}${index === at ? ' is-at' : ''}${open ? ' is-open' : ''}${at < 0 || index <= at ? ' in-done' : ''}${at < 0 || index < at ? ' out-done' : ''}`, 'data-key': stop.key }, node);
}

/**
 * The order line. `order` is any object with `stations` (a network row or a lifecycle order).
 * size 'full': twelve labelled stops; 'compact': one row with product, small line, stage and due text.
 */
export function metroLine(order, { size = 'full', selected = null, onSelect = null, controls = null } = {}) {
  const stops = lineStops(order);
  const at = atIndex(order, stops);
  const list = compact => h('ol', { class: 'mline-stops', 'aria-label': 'Order steps' },
    stops.map((stop, i) => stopButton(stop, i, { at, selected, onSelect, compact, controls })));
  if (size !== 'compact') return h('div', { class: 'mline full', 'data-key': `line-${order?.id ?? ''}`, role: 'group', 'aria-label': 'Order progress, twelve steps' }, list(false));

  const current = stops[at];
  const finished = at < 0 && stops.every(stop => ['done', 'not_needed'].includes(stop.look));
  const word = current ? (current.look ? LOOKS[current.look].word : 'Not available') : null;
  const text = () => [current ? current.label : 'All steps done', word ? h('b', { class: `look-${current.look || 'na'}` }, ` · ${word}`) : null];
  // Handlers go through the live node, so an in-place refresh that keeps the old elements still works.
  const name = e => e.target.closest?.('[data-name]')?.dataset.name;
  const say = e => { const value = name(e); if (value) e.currentTarget.closest('.mline').querySelector('.mline-cap').textContent = value; };
  const reset = e => e.currentTarget.closest('.mline').querySelector('.mline-cap').replaceChildren(...text());
  const dots = list(true);
  const caption = h('span', { class: 'mline-cap' }, text());
  for (const [type, run] of [['mouseover', say], ['focusin', say], ['mouseout', reset], ['focusout', reset]]) {
    dots.handlers = { ...dots.handlers, [type]: run };
    dots.addEventListener(type, relay);
  }
  const quantity = order?.qty == null ? 'Quantity not available' : withUnit(order.qty, order.uom, format(order.qty, 'number'));
  const title = h('span', { class: 'mline-title' }, h('b', {}, order?.product || 'Product not available'), ` · ${quantity}`);
  const where = [order?.reference || order?.number, typeof order?.customer === 'object' ? order.customer?.name : order?.customer].filter(Boolean).join(' · ');
  const open = onSelect
    ? h('button', { type: 'button', class: 'mline-open', onclick: () => onSelect(null) }, title, h('small', {}, where))
    : h('span', { class: 'mline-open' }, title, h('small', {}, where));
  return h('div', { class: 'mline compact', 'data-key': `line-${order?.id ?? ''}`, role: 'group', 'aria-label': `${order?.product || 'Order'} progress` },
    h('div', { class: 'mline-row' }, open, dots, h('span', { class: 'mline-stage' }, caption),
      finished ? h('span', { class: 'mline-due' }, order?.closed_at ? dueText(null, null, order.closed_at) : 'Finished',
        order?.value == null ? null : h('small', { class: 'mline-value' }, format(order.value, 'money', order.currency)))
        : h('span', { class: `mline-due${order?.days_left != null && order.days_left < 0 ? ' late' : ''}` }, dueText(order?.days_left, order?.due_date))));
}
