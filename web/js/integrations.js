// Connections to other systems, and what has passed through them.
import { h, api, state, attempt, toast, table, dialog, chip, nice, format, head, card, empty } from './ui.js';
import { fieldSet } from './fields.js';
import { meters } from './viz.js';

const fieldsFor = (categories, i) => [
  { name: 'name', label: 'Name', type: 'text', required: true },
  { name: 'category', label: 'System type', type: 'select', options: categories, required: true },
  { name: 'base_url', label: 'Endpoint URL', type: 'text' },
  { name: 'auth_type', label: 'Authentication', type: 'select', options: ['none', 'bearer', 'api_key', 'basic'] },
  { name: 'auth_header', label: 'API key header', type: 'text' },
  { name: 'secret', label: i?.has_secret ? 'Credential (blank keeps current)' : 'Credential', type: 'text' },
  { name: 'signing_secret', label: i?.has_signing_secret ? 'Signing secret (blank keeps current)' : 'Signing secret', type: 'text' },
  { name: 'pull_path', label: 'Customer pull path', type: 'text' },
  { name: 'active', label: 'Active', type: 'bool' }
];

async function edit(d, i, refresh) {
  const form = await fieldSet(fieldsFor(d.categories, i), i ? { ...i } : {});
  for (const el of form.node.querySelectorAll('[name=secret],[name=signing_secret]')) { el.type = 'password'; el.autocomplete = 'new-password'; }
  const selected = new Set((i?.events || '').split(',').filter(Boolean));
  const boxes = d.events.map(e => h('label', {}, h('input', { type: 'checkbox', value: e, checked: selected.has(e) }), ' ', e));
  const mapping = h('textarea', { value: JSON.stringify(i?.mapping || {}, null, 2), spellcheck: 'false' });
  dialog(i ? `Edit ${i.name}` : 'Connect a system', h('div', {}, form.node,
    h('p', { class: 'mute' }, 'Send these events'), h('div', { class: 'form' }, boxes),
    h('label', { class: 'fld' }, 'Field mapping (JSON: event → {their field: our field})', mapping)), async () => {
    const body = { ...form.read(), events: boxes.map(b => b.firstChild).filter(c => c.checked).map(c => c.value), mapping: mapping.value, version: i?.version };
    await api(`/integrations${i ? '/' + i.id : ''}`, { method: i ? 'PATCH' : 'POST', body });
    toast('Connector saved');
    await refresh();
  });
}

function connector(d, i, refresh) {
  const command = (cmd, label) => h('button', {
    class: `btn sm ${cmd === 'delete' ? 'danger' : ''}`, onclick: () => (cmd !== 'delete' || confirm(`Delete ${i.name}?`)) && attempt(async () => {
      await api(`/integrations/${i.id}/${cmd}`, { method: 'POST', body: {} });
      toast(`${label}: queued`);
      // The job runs in the background; look again once it has had a moment.
      setTimeout(refresh, 1200);
    })
  }, label);
  return h('section', { class: 'card', 'data-key': `int-${i.id}` }, h('h2', {}, i.name),
    h('p', {}, chip(i.active ? (i.failed_jobs ? 'failed' : 'ok') : 'pending'), ' ', nice(i.category), ' · ', i.active ? 'active' : 'inactive'),
    h('p', { class: 'mute' }, i.base_url || 'Inbound only', h('br'), `Inbound URL: /api/hooks/${i.id}`, h('br'), i.last_sync_at ? `Last sync ${format(i.last_sync_at, 'datetime')}` : 'Never synced'),
    meters([{ label: 'Succeeded', value: i.health.ok || 0 }, { label: 'Failed', value: i.health.failed || 0 }, { label: 'Waiting', value: i.queued }]),
    state.me.can.manageIntegrations ? h('div', { class: 'acts' },
      h('button', { class: 'btn sm', onclick: () => attempt(() => edit(d, i, refresh)) }, 'Configure'),
      command('test', 'Send test'),
      i.pull_path ? command('sync', 'Sync now') : null,
      i.failed_jobs ? command('retry', `Retry ${i.failed_jobs} failed`) : null,
      command('delete', 'Delete')) : null);
}

export async function integrations(ctx) {
  const d = await api('/integrations');
  return [
    head('Integrations', null, state.me.can.manageIntegrations ? h('button', { class: 'btn pri', onclick: () => attempt(() => edit(d, null, ctx.refresh)) }, 'Connect a system') : null),
    h('div', { class: 'grid' }, d.items.length ? d.items.map(i => connector(d, i, ctx.refresh)) : empty('No systems are connected yet.')),
    card('Recent activity', table([{ key: 'at', label: 'When', type: 'datetime' }, { key: 'integration', label: 'System' }, { key: 'direction', label: 'Direction' }, { key: 'event', label: 'Event' }, { key: 'status', label: 'Result' }, { key: 'http_status', label: 'HTTP' }, { key: 'message', label: 'Detail' }], d.logs))
  ];
}
