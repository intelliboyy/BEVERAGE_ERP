// Users and roles.
import { h, api, state, attempt, toast, table, dialog, chip, nice, short, head, card } from './ui.js';
import { fieldSet } from './fields.js';

const picker = (value, options) => h('select', { value }, options.map(o => h('option', { value: o }, o === '*' ? 'all' : nice(o))));
const labelled = pairs => pairs.map(([label, control]) => h('label', { class: 'fld' }, label, control));

/* ---------- users ---------- */

/** Per-user allow and deny rows. `read` returns those with a permission filled in. */
function exceptions(existing) {
  const controls = [];
  const rows = h('div', { class: 'lines' });
  const add = (o = { permission: '', effect: 'deny', scope: 'org' }) => {
    const c = { permission: h('input', { value: o.permission, placeholder: 'sales.invoices.view' }), effect: picker(o.effect, ['deny', 'allow']), scope: picker(o.scope, ['org', 'site', 'department', 'team', 'self']) };
    controls.push(c);
    rows.append(h('div', { class: 'line' }, labelled([['Permission', c.permission], ['Effect', c.effect], ['Scope', c.scope]]), h('span')));
  };
  existing.forEach(add);
  return {
    node: h('div', {}, h('p', { class: 'mute' }, 'Personal exceptions (clear the permission to remove one)'), rows, h('button', { type: 'button', class: 'btn sm', onclick: () => add() }, 'Add exception')),
    read: () => controls.filter(c => c.permission.value.trim()).map(c => ({ permission: c.permission.value.trim(), effect: c.effect.value, scope: c.scope.value }))
  };
}

async function editUser(user, roleList, refresh) {
  const form = await fieldSet([
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'email', label: 'Email', type: 'email', required: true },
    { name: 'password', label: user ? 'New temporary password' : 'Temporary password', type: 'text', required: !user },
    { name: 'site_id', label: 'Site', type: 'ref', to: 'sites' },
    { name: 'department_id', label: 'Department', type: 'ref', to: 'departments' },
    { name: 'manager_id', label: 'Reports to', type: 'ref', to: 'people' },
    { name: 'active', label: 'Active', type: 'bool' }
  ], user || { active: true });
  const boxes = roleList.map(r => h('label', {}, h('input', { type: 'checkbox', value: r.key, checked: user?.roles.includes(r.key) }), ' ', r.name));
  const extra = state.me.can.manageRoles ? exceptions(user?.overrides || []) : null;
  dialog(user ? `Edit ${user.name}` : 'New user', h('div', {}, form.node,
    h('p', { class: 'mute' }, 'Roles'), h('div', { class: 'form' }, boxes), extra?.node), async () => {
    const body = form.read();
    if (!body.password) delete body.password;
    // Nobody changes their own access.
    if (user?.id !== state.me.user.id) {
      body.roles = boxes.map(b => b.firstChild).filter(c => c.checked).map(c => c.value);
      if (extra) body.overrides = extra.read();
    }
    await api(`/admin/users${user ? '/' + user.id : ''}`, { method: user ? 'PATCH' : 'POST', body });
    toast('User saved');
    await refresh();
  });
}

export async function users(ctx) {
  const [list, roles] = await Promise.all([api('/admin/users'), state.me.can.roles ? api('/admin/roles') : { roles: [] }]);
  const edit = u => attempt(() => editUser(u, roles.roles, ctx.refresh));
  return [
    head('Users', null, state.me.can.createUsers ? h('button', { class: 'btn pri', onclick: () => edit() }, 'New user') : null),
    card(null, table([
      { key: 'name', label: 'Name' }, { key: 'email', label: 'Email' },
      { key: 'roles', label: 'Roles', render: u => u.roles.map(nice).join(', ') },
      { key: 'site', label: 'Site' }, { key: 'department', label: 'Department' },
      { key: 'active', label: 'Status', render: u => chip(u.active ? 'ok' : 'blocked') },
      { key: 'x', label: '', render: u => h('button', { class: 'btn sm', onclick: () => edit(u) }, 'Edit') }
    ], list))
  ];
}

/* ---------- roles ---------- */

/** The permission rows of a role: module, feature, action and data scope. */
function grants(meta, existing) {
  const list = [];
  const rows = h('div', { class: 'lines' });
  const add = (g = { permission: 'sales.*.view', scope: 'site' }) => {
    const [m, r, a] = g.permission.split('.');
    const features = module => ['*', ...(meta.modules[module] || [])];
    const module = picker(m, ['*', ...Object.keys(meta.modules)]);
    const feature = picker(r, features(m));
    module.addEventListener('change', () => feature.replaceChildren(...features(module.value).map(o => h('option', { value: o }, o === '*' ? 'all' : nice(o)))));
    const action = picker(a, ['*', ...meta.actions]);
    const scope = picker(g.scope, meta.scopes);
    const entry = { read: () => ({ permission: `${module.value}.${feature.value}.${action.value}`, scope: scope.value }) };
    const node = h('div', { class: 'line' }, labelled([['Module', module], ['Feature', feature], ['Action', action], ['Data scope', scope]]),
      h('button', { type: 'button', class: 'btn sm danger', onclick: () => { list.splice(list.indexOf(entry), 1); node.remove(); } }, 'Remove'));
    list.push(entry);
    rows.append(node);
  };
  existing.forEach(add);
  return {
    node: h('div', {}, h('p', { class: 'mute' }, 'Permissions'), rows, h('button', { type: 'button', class: 'btn sm', onclick: () => add() }, 'Add permission')),
    read: () => list.map(e => e.read())
  };
}

async function editRole(meta, role, refresh) {
  const form = await fieldSet([
    ...(role ? [] : [{ name: 'key', label: 'Key (lower_case)', type: 'text', required: true }]),
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'level', label: 'Level (1 is highest)', type: 'number', required: true },
    { name: 'approval_limit', label: 'Approval limit (₹)', type: 'money' },
    { name: 'inherits', label: 'Inherits from', type: 'select', options: ['', ...meta.roles.filter(r => r.id !== role?.id).map(r => r.key)] },
    { name: 'description', label: 'Description', type: 'textarea' }
  ], role || { level: 7, approval_limit: 0 });
  const permissions = grants(meta, role?.grants || []);
  dialog(role ? `Edit ${role.name}` : 'New role', h('div', {}, form.node, permissions.node), async () => {
    await api(`/admin/roles${role ? '/' + role.id : ''}`, { method: role ? 'PATCH' : 'POST', body: { ...form.read(), grants: permissions.read() } });
    toast('Role saved. It applies from the next request.');
    await refresh();
  });
}

export async function roles(ctx) {
  const d = await api('/admin/roles');
  const manage = state.me.can.manageRoles;
  const edit = role => attempt(() => editRole(d, role, ctx.refresh));
  const remove = r => confirm(`Delete ${r.name}?`) && attempt(async () => { await api(`/admin/roles/${r.id}`, { method: 'DELETE' }); await ctx.refresh(); });
  return [
    head('Roles', null, manage ? h('button', { class: 'btn pri', onclick: () => edit() }, 'New role') : null),
    h('div', { class: 'grid' }, d.roles.map(r => h('section', { class: 'card', 'data-key': `role-${r.id}` },
      h('h2', {}, r.name, h('span', { class: 'chip info' }, `level ${r.level}`)),
      r.description ? h('p', { class: 'mute' }, r.description) : null,
      h('p', {}, `${r.grants.length} permissions · approves up to ${short(r.approval_limit)}`),
      manage ? h('div', { class: 'acts' }, h('button', { class: 'btn sm', onclick: () => edit(r) }, 'Edit'),
        r.is_system ? null : h('button', { class: 'btn sm danger', onclick: () => remove(r) }, 'Delete')) : null)))
  ];
}

/* ---------- approval rules ---------- */

async function editRule(rule, choices, refresh) {
  const select = (value, none) => h('select', { value }, none ? h('option', { value: '' }, none) : null, choices.map(c => h('option', { value: c.key }, c.name)));
  const first = select(rule.first_role);
  const second = select(rule.second_role, 'No second step');
  const skip = h('input', { type: 'number', min: 0, step: 'any', value: rule.skip_below });
  dialog(rule.label, h('div', {}, h('div', { class: 'form' }, labelled([['First approval', first], ['Second approval', second],
    ...(rule.amount ? [['Skip the first step under (₹, 0 = never)', skip]] : [])])),
    h('p', { class: 'mute' }, 'Applies to requests sent from now on. Nobody can approve their own request.')), async () => {
    await api(`/approval-rules/${rule.key}`, { method: 'POST', body: { first_role: first.value, second_role: second.value, skip_below: skip.value } });
    toast('Rule saved');
    await refresh();
  });
}

export async function approvalRules(ctx) {
  const d = await api('/approval-rules');
  const name = key => d.roles.find(r => r.key === key)?.name || key;
  const step = (text, kind) => h('li', { class: kind }, text);
  return [
    head('Approval rules', 'Who decides each kind of request. Purchase orders are always raised by the Managing Director.'),
    h('div', { class: 'grid' }, d.rules.map(r => h('section', { class: 'card rule', 'data-key': `rule-${r.key}` },
      h('h2', {}, r.label, h('button', { class: 'btn sm', onclick: () => editRule(r, d.roles, ctx.refresh) }, 'Edit')),
      h('ol', { class: 'chain' }, step('Raised', 'start'), step(name(r.first_role)), r.second_role ? step(name(r.second_role)) : null),
      r.skip_below ? h('p', { class: 'mute' }, `Under ${short(r.skip_below)} goes straight to ${name(r.second_role)}`) : null)))
  ];
}
