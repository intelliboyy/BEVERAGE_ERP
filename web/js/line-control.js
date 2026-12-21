// The control panel for one line: start, stop, work-order steps and breakdown reports.
import { h, api, attempt, toast, dialog, format, chip, resource } from './ui.js';
import { runAction } from './fields.js';
import { vzRing } from './viz.js';
import { STATUS } from './map.js';

export const badge = status => h('span', { class: `chip ${STATUS[status][1]}` }, STATUS[status][0]);

const post = (path, body) => api(path, { method: 'POST', body });
const field = (label, control) => h('label', { class: 'fld' }, label, control);

function stopLine(line, refresh) {
  const reason = h('input', { required: true, maxlength: 200, placeholder: 'Why is it stopping?' });
  dialog(`Stop ${line.name}`, h('div', { class: 'form' }, field('Reason', reason)), async () => {
    await post(`/lines/${line.id}/stop`, { reason: reason.value });
    toast(`${line.name} stopped`);
    await refresh();
  }, 'Stop line');
}

function startLine(line, refresh) {
  const send = async body => {
    await post(`/lines/${line.id}/start`, body);
    toast(`${line.name} started`);
    await refresh();
  };
  if (!line.needsResolution) return attempt(() => send({}));
  const resolution = h('textarea', { required: true, maxlength: 500 });
  dialog(`Start ${line.name}`, h('div', {}, line.issue ? h('p', { class: 'mute' }, line.issue) : null, field('What was done to fix it?', resolution)),
    () => send({ resolution: resolution.value }), 'Start line');
}

/** Stops a running line, or starts one that can start. */
export const toggleLine = (line, refresh) => (line.canStop ? stopLine(line, refresh) : startLine(line, refresh));

export const startStop = (line, refresh) => [
  line.canStart ? h('button', { class: 'btn go', 'data-key': 'start', onclick: e => { e.stopPropagation(); startLine(line, refresh); } }, 'Start line') : null,
  line.canStop ? h('button', { class: 'btn halt', 'data-key': 'stop', onclick: e => { e.stopPropagation(); stopLine(line, refresh); } }, 'Stop line') : null
];

function reportBreakdown(line, machines, refresh) {
  const asset = h('select', { required: true }, machines.map(x => h('option', { value: x.id }, x.name)));
  const issue = h('input', { required: true, placeholder: 'What happened?' });
  dialog(`Report a breakdown on ${line.name}`, h('div', { class: 'form' }, field('Machine', asset), field('Fault', issue)), async () => {
    await post('/r/tickets', { asset_id: asset.value, site_id: line.site_id, type: 'breakdown', issue: issue.value });
    toast('Breakdown logged and maintenance ticket raised');
    await refresh();
  }, 'Report breakdown');
}

/** The line's current work order, with the steps this user may take on it. */
export async function workOrder(line) {
  if (!line?.wo || !resource('work_orders')?.can.view) return null;
  return api(`/r/work_orders/${line.wo.id}`);
}

export function linePanel(line, detail, assets, refresh) {
  const machines = assets.filter(x => x.line_id === line.id);
  // "Start line" already starts the released order, so it is not offered twice.
  const steps = (detail?.actions || []).filter(a => a.key !== 'cancel' && !(a.key === 'start' && line.canStart));
  const step = a => attempt(() => runAction('work_orders', detail.record, a, refresh));

  return h('section', { class: 'card linepanel', 'data-key': `panel-${line.id}`, 'aria-label': `${line.name} controls` },
    h('h2', {}, line.name, badge(line.status)),
    h('div', { class: 'lp-job' },
      h('div', {}, h('b', {}, line.wo?.product || 'No work scheduled'),
        line.wo ? h('span', { class: 'mute' }, `${line.wo.number} · ${format(line.wo.qty, 'number')} cases planned`) : h('span', { class: 'mute' }, 'Nothing is planned on this line yet.')),
      line.wo ? h('dl', { class: 'lp-stats' }, h('dt', {}, 'Made so far'), h('dd', {}, format(line.wo.good || 0, 'number')), h('dt', {}, 'Machines'), h('dd', {}, format(machines.length, 'number'))) : null,
      line.wo ? vzRing(line.wo.qty ? ((line.wo.good || 0) / line.wo.qty) * 100 : 0, 'var(--viz-1)', 'Current order done') : null),
    line.issue ? h('p', {}, h('span', { class: 'chip bad', style: 'white-space:normal' }, line.issue)) : null,
    h('div', { class: 'lc-acts' },
      startStop(line, refresh),
      steps.map(a => h('button', { class: 'btn', 'data-key': `act-${a.key}`, onclick: () => step(a) }, a.label)),
      resource('tickets')?.can.create && machines.length
        ? h('button', { class: 'btn danger', 'data-key': 'breakdown', onclick: () => reportBreakdown(line, machines, refresh) }, 'Report breakdown') : null,
      line.ticket ? h('a', { class: 'btn', 'data-key': 'ticket', href: `#/r/tickets/${line.ticket}` }, 'Open ticket') : null,
      line.wo ? h('a', { class: 'btn', 'data-key': 'wo', href: `#/r/work_orders/${line.wo.id}` }, 'Open work order') : null),
    line.queue.length ? h('div', {}, h('h3', {}, 'Next on this line'), h('ul', { class: 'list' }, line.queue.map(q => h('li', { 'data-key': `q-${q.id}` },
      h('a', { href: `#/r/work_orders/${q.id}` }, q.product, h('small', {}, `${q.number} · ${format(q.qty, 'number')} cases · ${q.date}`)), chip(q.status))))) : null);
}
