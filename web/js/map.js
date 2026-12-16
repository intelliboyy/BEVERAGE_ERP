// The metro-style line map: one coloured route per filling line, with start and stop on the line itself.
import { s, h, empty, reducedMotion } from './ui.js';
import { lineColor } from './viz.js';

export const STATUS = { running: ['Running', 'good'], down: ['Stopped', 'bad'], ready: ['Ready to start', 'info'], planned: ['Planned', 'warn'], idle: ['Idle', ''] };

const WIDTH = 1000, GAP = 56, TOP = 62;
const STOPS = [300, 470, 640, 810];
const STAGES = ['Blend', 'Fill', 'Inspect', 'Pack'];
const CONTROL_X = 725;
const ICON = { go: 'M-4-6.5L7 0L-4 6.5Z', halt: 'M-5-5H5V5H-5Z' };

/** Makes an SVG group behave like a button. */
const button = (label, press) => ({
  role: 'button', tabindex: 0, 'aria-label': label,
  onclick: press,
  onkeydown: e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    press(e);
  }
});

function route(l, i, y, mid, count, { selected, onSelect }) {
  const color = lineColor(i);
  const y0 = mid + (i - (count - 1) / 2) * 9;
  const dy = Math.abs(y - y0);
  const d = `M50 ${y0}H100L${100 + dy} ${y}H${900 - dy}L900 ${y0}H950`;
  const running = l.status === 'running';
  const down = l.status === 'down';
  const chosen = l.id === selected;
  return s('g', {
    class: 'ml' + (chosen ? ' selected' : ''), 'data-key': `line-${l.id}`,
    opacity: running || down || chosen ? 1 : 0.45,
    ...button(`${l.name}: ${STATUS[l.status][0]}`, () => onSelect(l)),
    'aria-pressed': selected == null ? null : String(chosen)
  },
    s('path', { d, stroke: 'transparent', 'stroke-width': 28, fill: 'none' }),
    s('path', { d, stroke: color, 'stroke-width': chosen ? 11 : 7, fill: 'none', 'stroke-linejoin': 'round' }),
    // SMIL ignores CSS, so reduced motion is honoured here by leaving the trains out.
    s('g', { 'data-key': 'trains' }, running && !reducedMotion() ? [0, 1, 2, 3, 4].map(k => s('circle', { r: 4.5, fill: 'var(--card)', stroke: color, 'stroke-width': 3 },
      s('animateMotion', { dur: '9s', begin: `-${k * 1.8}s`, repeatCount: 'indefinite', path: d }))) : null),
    s('text', { x: 190, y: y - 12, class: 'mt' }, l.name),
    STOPS.map(x => s('circle', { cx: x, cy: y, r: 7, fill: 'var(--card)', stroke: 'var(--ink)', 'stroke-width': 3 })),
    s('g', { 'data-key': 'state' }, running ? null : [
      s('rect', { x: 500, y: y - 12, width: 110, height: 24, rx: 12, fill: down ? 'var(--red)' : 'var(--card)', stroke: down ? 'var(--red)' : 'var(--ink)', 'stroke-width': 2 }),
      s('text', { x: 555, y: y + 4, 'text-anchor': 'middle', class: 'mc', style: down ? 'fill:#fff' : null }, STATUS[l.status][0])
    ]));
}

function control(l, y, onToggle) {
  const kind = l.canStop ? 'halt' : 'go';
  const label = `${l.canStop ? 'Stop' : 'Start'} ${l.name}`;
  return s('g', { class: `ctl ${kind}`, 'data-key': `ctl-${l.id}`, transform: `translate(${CONTROL_X} ${y})`, ...button(label, () => onToggle(l)) },
    s('title', {}, label),
    s('circle', { r: 16, fill: kind === 'go' ? 'var(--green)' : 'var(--red)', stroke: 'var(--card)', 'stroke-width': 3 }),
    s('path', { d: ICON[kind], fill: '#fff' }));
}

/** `onToggle` adds a start or stop button to each line the user may control. */
export function lineMap(lines, { selected, onSelect, onToggle } = {}) {
  if (!lines.length) return empty('No production lines in your site.');
  const height = TOP + GAP * lines.length + 10;
  const mid = TOP + (GAP * (lines.length - 1)) / 2;
  const at = i => TOP + i * GAP;
  return h('div', { class: 'mapw' }, s('svg', { viewBox: `0 0 ${WIDTH} ${height}`, class: 'map', role: 'group', 'aria-label': 'Production lines' },
    STAGES.map((name, k) => [
      s('line', { x1: STOPS[k], x2: STOPS[k], y1: 34, y2: height - 6, stroke: 'var(--rule)' }),
      s('text', { x: STOPS[k], y: 24, 'text-anchor': 'middle', class: 'mh' }, name)
    ]),
    lines.map((l, i) => route(l, i, at(i), mid, lines.length, { selected, onSelect })),
    [[50, 'Syrup room'], [950, 'Warehouse']].map(([x, label]) => [
      s('rect', { x: x - 16, y: mid - 28, width: 32, height: 56, rx: 16, fill: 'var(--card)', stroke: 'var(--ink)', 'stroke-width': 3 }),
      s('text', { x, y: mid + 48, 'text-anchor': 'middle', class: 'mh' }, label)
    ]),
    onToggle ? lines.map((l, i) => (l.canStop || l.canStart ? control(l, at(i), onToggle) : null)) : null));
}
