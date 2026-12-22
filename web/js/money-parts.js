// Drawing for the money pages: the amount blocks, stacked bar, progress track, phase line, waterfall, ledger and profit chart.
// Everything here takes figures and returns nodes; no page data is read and nothing is sent.
import { h, s, empty, format, short } from './ui.js';
import { icon, plain } from './finance-kit.js';
import { t } from './i18n.js';

const CENT = 0.005;
export const some = value => Math.abs(Number(value) || 0) >= CENT;
export const exact = value => format(value, 'money');
/** A rounded amount such as "CDF 41.83 B". It is a finished text node: passed as text, its decimals would be read as a whole-franc amount and rounded away. */
export const brief = value => plain(short(value).replace(/\.00(?= |$)/, ''));
const sum = (rows, pick) => rows.reduce((total, row) => total + (Number(pick(row)) || 0), 0);

/** A folded part. Whether it is open is kept with the page, because a redraw would close it. */
export function fold(ctx, key, title, ...children) {
  const open = (ctx.state.moneyOpen ??= {});
  return h('details', { class: 'mf-fold', 'data-key': `fold-${key}`, open: Boolean(open[key]), ontoggle: e => { open[key] = e.currentTarget.open; } }, h('summary', {}, title), h('div', { class: 'mf-fold-body' }, children));
}

export const box = (key, title, ...children) => h('section', { class: 'mf-box', 'data-key': `box-${key}` }, h('h3', {}, title), children);

/* ---------- what an amount is made of ---------- */

const KIND = { net: 'Amount', tax: 'Tax', charge: 'Charge', good: 'Money in', loss: 'Loss' };
const parts = lines => lines.filter(line => line.kind !== 'total');
const totalOf = lines => lines.find(line => line.kind === 'total');

/** The coloured shares of the bar. Costs taken out of sales leave the profit as the last share. */
function shares(lines) {
  const whole = parts(lines).filter(line => some(line.amount));
  const out = whole.filter(line => line.amount < 0);
  if (!out.length) return { shares: whole, mark: null };
  const start = sum(whole.filter(line => line.amount > 0), line => line.amount), left = start - sum(out, line => -line.amount);
  const cut = out.map(line => ({ ...line, amount: -line.amount }));
  const last = totalOf(lines);
  return left >= 0 ? { shares: some(left) ? [...cut, { ...last, amount: left, kind: last.rest || 'good' }] : cut, mark: null } : { shares: cut, mark: start / (start - left) * 100 };
}

function bar(lines) {
  const drawn = shares(lines);
  const said = drawn.shares.map(line => `${line.label}: ${exact(line.amount)}`).join(', ');
  return h('div', { class: 'mf-bar', role: 'img', 'aria-label': said },
    drawn.shares.map(line => h('i', { class: `is-${line.kind}`, style: `flex-grow:${line.amount}`, title: `${line.label}: ${exact(line.amount)}` })),
    drawn.mark == null ? null : h('b', { style: `left:${drawn.mark}%`, title: 'Sales end here' }));
}

const block = (line, sign) => h('li', { class: `mf-block is-${line.kind}`, 'data-key': line.label },
  sign ? h('span', { class: 'mf-sign', 'aria-label': { '+': 'plus', '−': 'minus', '=': 'equals' }[sign] }, sign) : null,
  h('div', { class: 'mf-amount' }, h('span', { class: 'mf-label' }, line.kind === 'total' ? null : h('i', { 'aria-hidden': 'true' }), line.label),
    h('b', { title: exact(line.amount) }, brief(line.kind === 'total' ? line.amount : Math.abs(line.amount))),
    line.note ? h('small', {}, line.note) : line.kind === 'total' ? null : h('small', { class: 'mute' }, line.amount < 0 && line.kind === 'charge' ? 'Cost' : KIND[line.kind])));

/** Amount + each tax + each charge = total, as joined blocks with their shares under them. Empty parts are named, not drawn. */
export function amountFlow(lines) {
  const full = parts(lines).filter(line => some(line.amount)), none = parts(lines).filter(line => !some(line.amount)), total = totalOf(lines);
  if (!full.length || !total) return null;
  return h('div', { class: 'mf-sum' },
    h('ol', { class: 'mf-blocks' }, full.map((line, i) => block(line, i ? (line.amount < 0 ? '−' : '+') : null)), block(total, '=')),
    bar(lines),
    none.length ? h('p', { class: 'mf-none mute' }, 'None for this order: ', none.map((line, i) => [i ? ', ' : null, line.label])) : null);
}

/** The same parts as a small table: exact figures and each part's share. */
export function exactTable(lines) {
  const total = totalOf(lines), base = Math.max(Math.abs(total?.amount || 0), ...parts(lines).map(line => Math.abs(line.amount)));
  return h('table', { class: 'mf-exact' }, h('thead', {}, h('tr', {}, ['Part', 'Kind', 'Amount', 'Share'].map((label, i) => h('th', { scope: 'col', class: i > 1 ? 'num' : null }, label)))),
    h('tbody', {}, lines.map(line => h('tr', { class: line.kind === 'total' ? 'is-total' : null }, h('th', { scope: 'row' }, line.label, line.note ? h('small', { class: 'mute' }, line.note) : null), h('td', {}, line.kind === 'total' ? 'Total' : line.amount < 0 && line.kind === 'charge' ? 'Cost' : KIND[line.kind]),
      h('td', { class: 'num' }, exact(line.amount)), h('td', { class: 'num' }, base ? format(Math.abs(line.amount) / base * 100, 'percent') : '–')))));
}

/** Label, colour mark, note and amount in rows; a strong row is a result. */
export const ledger = rows => h('dl', { class: 'mf-ledger' }, rows.map(row => h('div', { class: row.strong ? 'is-strong' : null, 'data-key': row.label },
  h('dt', {}, row.kind ? h('i', { class: `is-${row.kind}`, 'aria-hidden': 'true' }) : null, h('span', {}, row.label, row.note ? h('small', { class: 'mute' }, row.note) : null)), h('dd', { title: exact(row.amount) }, exact(row.amount)))));

/* ---------- progress ---------- */

/** rows: [label, amount, 'planned' | 'committed' | 'actual' | 'paid']. All bars share one scale. */
export function track(rows) {
  const shown = rows.filter(([, amount]) => amount != null);
  const top = Math.max(...shown.map(([, amount]) => Math.abs(amount)), 0);
  if (shown.length < 2 || !some(top)) return null;
  return h('ol', { class: 'mf-track', 'aria-label': 'Progress of the money' }, shown.map(([label, amount, step]) => h('li', { 'data-key': label }, h('span', {}, label),
    h('span', { class: 'mf-rail', 'aria-hidden': 'true' }, some(amount) ? h('i', { class: `is-${step}`, style: `width:${Math.abs(amount) / top * 100}%` }) : null), h('b', { title: exact(amount) }, brief(amount)))));
}

const LOOK = { done: ['check', 'Done'], now: [null, 'In progress'], over: ['alert', 'Over budget'], none: [null, 'Nothing yet'] };
/** The phases as one line. `here` is the phase of the open step, `shown` the one on view. With `figures` each phase carries its planned and actual amount. */
export const phaseLine = (phases, { here = null, shown = null, figures = null, word, pick }) => h('ol', { class: `mf-line${figures ? ' has-figures' : ''}`, 'aria-label': 'Money of this order, phase by phase' }, phases.map(phase => {
  const [mark, label] = LOOK[phase.state] || LOOK.none, pair = figures?.(phase);
  return h('li', { class: `is-${phase.state}`, 'data-key': phase.key }, h('button', { type: 'button', 'aria-pressed': String(shown === phase.key), onclick: () => pick(phase.key) },
    h('span', { class: 'mf-dot', 'aria-hidden': 'true' }, mark ? icon(mark, 12) : null), h('span', { class: 'mf-name' }, phase.label), h('small', {}, here === phase.key ? 'This step' : word?.(phase) || label),
    pair?.length ? h('span', { class: 'mf-pair' }, pair.map(([name, amount]) => h('span', {}, h('small', {}, name), h('b', { title: exact(amount) }, brief(amount))))) : null));
}));

/** steps: [label, amount, compared with, note]. The bar under each amount says how much of the step before it is reached. */
export const pipeline = steps => h('ol', { class: 'mf-pipe' }, steps.map(([label, amount, base, note]) => {
  const share = base ? Math.min(100, Math.abs(amount) / base * 100) : 0;
  return h('li', { 'data-key': label, class: some(amount) ? null : 'is-empty' }, h('span', {}, label), h('b', { title: exact(amount) }, brief(amount)), h('span', { class: 'mf-rail', 'aria-hidden': 'true' }, share ? h('i', { class: share >= 100 ? 'is-paid' : 'is-actual', style: `width:${share}%` }) : null), h('small', { class: 'mute' }, note));
}));

/* ---------- sales down to profit ---------- */

export function waterfall(lines) {
  const total = totalOf(lines), rows = [];
  let level = 0;
  for (const line of parts(lines).filter(part => some(part.amount))) { rows.push({ ...line, from: level, to: level + line.amount }); level += line.amount; }
  rows.push({ ...total, from: 0, to: total.amount, kind: total.amount < 0 ? 'loss' : 'good' });
  const low = Math.min(0, ...rows.map(row => row.to)), high = Math.max(0, ...rows.map(row => row.to)), span = high - low || 1;
  return h('ol', { class: 'mf-fall' }, rows.map(row => h('li', { 'data-key': row.label, class: row.kind === 'good' || row.kind === 'loss' ? 'is-end' : null },
    h('span', {}, row.label, row.note ? h('small', { class: 'mute' }, row.note) : null),
    h('span', { class: 'mf-rail', 'aria-hidden': 'true' }, h('i', { class: `is-${row.kind}`, style: `left:${(Math.min(row.from, row.to) - low) / span * 100}%;width:${Math.abs(row.to - row.from) / span * 100}%` })),
    h('b', { title: exact(row.amount) }, brief(row.amount)))));
}

/* ---------- money in and out ---------- */

export function cashList(moves) {
  if (!moves.length) return empty('No money has come in or gone out yet.');
  const top = Math.max(...moves.map(move => Math.max(move.in, move.out)));
  return h('div', { class: 'mf-cash-wrap' }, h('table', { class: 'mf-cash' }, h('thead', {}, h('tr', {}, ['Date', 'Payment', 'Out and in', 'Amount', 'Balance'].map((label, i) => h('th', { scope: 'col', class: i > 2 ? 'num' : null }, label)))),
    h('tbody', {}, moves.map((move, i) => { const amount = move.in - move.out; return h('tr', { 'data-key': `${move.href}-${i}` }, h('td', {}, format(move.date, 'date')), h('td', {}, move.href ? h('a', { href: move.href }, plain(move.label)) : plain(move.label)),
      h('td', { class: 'mf-both', 'aria-hidden': 'true' }, h('span', {}, h('i', { class: amount < 0 ? 'is-out' : 'is-in', style: `width:${Math.abs(amount) / top * 50}%` }))),
      h('td', { class: 'num' }, amount > 0 ? '+' : '', exact(amount)), h('td', { class: 'num', 'data-label': t('Balance') }, exact(move.balance))); }))));
}

/* ---------- profit of every order ---------- */

const W = 1000, H = 190, TOP = 22, FOOT = 8;
/** A scale most orders fit in: the few far larger ones run off it and are named instead. */
function fairReach(values) {
  const sorted = values.map(Math.abs).sort((a, b) => a - b);
  const usual = sorted[Math.floor((sorted.length - 1) * 0.9)] || 0;
  return Math.max(sorted.at(-1) > usual * 4 ? usual * 1.15 : sorted.at(-1), 1);
}

/** One stem per order, oldest on the left. Pointing at a stem names the order; the table under the chart carries every figure. */
export function profitChart(rows) {
  const data = [...rows].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const reach = fairReach(data.map(row => row.profit)), up = data.some(row => row.profit > 0) ? reach : 0, down = Math.max(0, ...data.map(row => -Math.max(row.profit, -reach)));
  const y = value => TOP + (up - Math.max(-down, Math.min(up, value))) / (up + down || 1) * (H - TOP - FOOT);
  const x = i => (i + 0.5) * W / data.length;
  const beyond = data.filter(row => Math.abs(row.profit) > reach), losing = data.filter(row => row.profit < 0).length;
  const say = row => `${row.number}, ${row.customer}: ${exact(row.profit)}`;
  const first = 'Point at an order to read its profit.';
  const readout = h('p', { class: 'mf-readout mute' }, first), cursor = s('line', { class: 'mf-cursor', y1: 0, y2: H, x1: -9, x2: -9 });
  const point = e => {
    const area = e.currentTarget.getBoundingClientRect(), i = Math.max(0, Math.min(data.length - 1, Math.floor((e.clientX - area.left) / area.width * data.length)));
    e.currentTarget.closest('.mf-chart').querySelector('.mf-readout').replaceChildren(plain(say(data[i])));
    const line = e.currentTarget.querySelector('.mf-cursor'); line.setAttribute('x1', x(i)); line.setAttribute('x2', x(i));
  };
  return h('div', { class: 'mf-chart' },
    h('div', { class: 'mf-chart-key' }, h('span', {}, h('i', { class: 'is-good' }), 'Profit'), h('span', {}, h('i', { class: 'is-loss' }), 'Loss'), beyond.length ? h('span', {}, h('i', { class: 'is-beyond' }), 'Larger than the chart') : null, readout),
    h('div', { class: 'mf-plot' }, h('span', { class: 'mf-top' }, brief(up)), down ? h('span', { class: 'mf-low' }, brief(-down)) : null, h('span', { class: 'mf-zero', style: `top:${y(0) / H * 100}%` }, '0'),
      s('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': `Profit of ${data.length} orders. ${losing} lose money.`, onpointermove: point, onpointerdown: point },
        s('line', { class: 'mf-axis', x1: 0, x2: W, y1: y(0), y2: y(0) }), cursor,
        data.map((row, i) => s('g', { class: row.profit < 0 ? 'is-loss' : Math.abs(row.profit) > reach ? 'is-beyond' : 'is-good', 'data-key': row.id },
          s('line', { x1: x(i), x2: x(i), y1: y(0), y2: y(row.profit) }), s('line', { class: 'mf-head', x1: x(i), x2: x(i), y1: y(row.profit), y2: y(row.profit) + 0.01 }))))),
    beyond.length ? h('p', { class: 'mf-beyond' }, 'Larger than the chart: ', beyond.map((row, i) => [i ? ' · ' : null, h('a', { href: `#/money/${row.id}` }, plain(row.number)), ' ', h('b', {}, brief(row.profit))])) : null);
}
