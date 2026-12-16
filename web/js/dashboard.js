// The landing screen: figures, charts and to-do lists for the signed-in person.
import { h, api, state, attempt, format, short, chip, head, card, empty } from './ui.js';
import { columns, area, bars, donut, meters } from './viz.js';
import { lineMap } from './map.js';
import { onePlant } from './plant-switch.js';

const WIDE = ['Revenue, last 14 days', 'Good units produced, last 14 days', 'Stock against reorder point'];

function chart(c) {
  const money = c.format === 'money';
  const body = c.type === 'trend' ? (money ? area(c.data, true) : columns(c.data))
    : c.type === 'donut' ? donut(c.data, money)
      : c.type === 'stock' ? meters(c.data, money)
        : bars(c.data, money);
  const el = card(c.title, body);
  if (WIDE.includes(c.title)) el.classList.add('wide');
  return el;
}

const kpi = k => h(k.link ? 'a' : 'div', { class: `card kpi ${k.tone || ''}`, href: k.link },
  h('span', {}, k.label),
  h('b', { title: k.format === 'money' ? format(k.value, 'money') : null }, k.format === 'money' ? short(k.value) : format(k.value, k.format)),
  k.hint ? h('small', {}, k.hint) : null);

const list = l => h('section', { class: 'card' }, h('h2', {}, l.title, h('a', { href: `#/r/${l.link}` }, 'View all')),
  h('ul', { class: 'list' }, l.rows.length
    ? l.rows.map(r => h('li', { 'data-key': `${l.link}-${r.id}` }, h('a', { href: `#/r/${l.link}/${r.id}` }, r.title, h('small', {}, r.sub)), chip(r.status)))
    : h('li', { class: 'mute' }, 'All clear.')));

function attendance(clock, refresh) {
  const punch = () => attempt(async () => { await api('/clock', { method: 'POST', body: {} }); await refresh(); });
  return card('Attendance',
    empty(clock.check_in ? `Checked in at ${clock.check_in}${clock.check_out ? `, out at ${clock.check_out}` : ''}` : 'You have not checked in today.'),
    clock.check_out ? null : h('button', { class: 'btn pri', onclick: punch }, clock.check_in ? 'Check out' : 'Check in'));
}

export async function dashboard(ctx) {
  const d = await api('/dashboard');
  const plant = onePlant(d.lines, ctx.refresh);
  const charts = d.charts.filter(c => c.data.length && !(c.title === 'Where the money goes' && c.data.length < 2));
  return [
    head(`Hello, ${state.me.user.name.split(' ')[0]}`, null, h('span', { class: 'mute' }, state.me.user.roles.map(r => r.name).join(', '))),
    h('div', { class: 'kpis' }, d.kpis.map(kpi)),
    d.lines.length ? h('section', { class: 'card gapb' }, h('h2', {}, 'Plant right now', h('a', { href: '#/plant' }, 'Open plant live')),
      plant.switcher,
      lineMap(plant.lines, { onSelect: l => (location.hash = `#/plant?line=${l.id}`) })) : null,
    h('div', { class: 'grid dash' }, charts.map(chart)),
    h('div', { class: 'grid' }, d.clock ? attendance(d.clock, ctx.refresh) : null, d.lists.map(list))
  ];
}
