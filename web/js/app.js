// The shell: who is signed in, the frame around every screen, and alerts.
import { h, s, api, state, attempt, dialog, format, commandPalette, popover, resource } from './ui.js';
import { setLanguage, t } from './i18n.js';
import { loadPreferences, savePreference, photoFallback } from './ui.js';
import { signIn, choosePassword, changePassword, signOut } from './auth.js';
import { menu, dock, tabBar, areaTitle } from './nav.js';
import { navigate, refreshLive } from './router.js';
import { startLive, setUnread, unreadBadge, indicator } from './live.js';
import { openVisio, visioButton } from './visio.js';
import { createMenu } from './finance-forms.js';
import { icon as lineIcon } from './finance-kit.js';

async function notifications() {
  const n = await api('/notifications');
  dialog('Notifications', h('ul', { class: 'list' }, n.items.length ? n.items.map(i => h('li', {},
    h('a', { href: i.link || '#/', onclick: e => e.target.closest('dialog').close() }, i.title, h('small', {}, format(i.at, 'datetime'))),
    i.read_at ? null : h('span', { class: 'chip info' }, 'new'))) : h('li', { class: 'mute' }, 'Nothing new.')));
  await api('/notifications/read', { method: 'POST', body: {} });
  setUnread(0);
}

const brand = () => h('div', { class: 'brand' }, h('img', { class: 'dot', src: '/img/logo.png', alt: '' }), h('div', {}, h('b', {}, 'VISIO-IT'), h('small', {}, 'Beverage ERP')));

const icon = name => {
  const props = { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
  if (name === 'bell') return s('svg', props, s('path', { d: 'M6.5 10.5a5.5 5.5 0 0 1 11 0c0 6 2.2 6.2 2.2 7H4.3c0-.8 2.2-1 2.2-7Z' }), s('path', { d: 'M9.6 20h4.8' }));
  if (name === 'chevron') return s('svg', props, s('path', { d: 'm8 5 7 7-7 7' }));
  if (name === 'sun') return s('svg', props, s('circle', { cx: 12, cy: 12, r: 3.5 }), s('path', { d: 'M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4' }));
  return s('svg', props, s('path', { d: 'M20 15.4A8.5 8.5 0 0 1 8.6 4a8.6 8.6 0 1 0 11.4 11.4Z' }));
};

const theme = () => {
  const button = h('button', { class: 'icon-btn toolbar-icon', type: 'button', title: 'Toggle appearance', 'aria-label': 'Toggle appearance', onclick: () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next; localStorage.setItem('brimworks-theme', next);
    button.replaceChildren(icon(next === 'dark' ? 'sun' : 'moon'));
  } }, icon(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon'));
  return button;
};

const accountMenu = e => popover(e.currentTarget, h('div', { class: 'account-menu' }, h('b', {}, state.me.user.name), h('small', {}, state.me.user.roles.map(r => r.name).join(' · ')), h('button', { class: 'btn sm', onclick: changePassword }, 'Change password'), h('button', { class: 'btn sm danger', onclick: signOut }, 'Sign out')));

/** The toolbar names the area. It stays quiet when the page's own heading already says the same. */
let area = '';
function toolbar({ route = '/' } = {}) {
  const target = document.getElementById('toolbar-segments');
  if (target) {
    const segments = tabBar(route);
    target.replaceChildren(...(segments ? [segments] : []));
  }
  const label = document.getElementById('toolbar-title');
  area = t(areaTitle(route));
  if (label) label.textContent = t(area);
}

function dedupe() {
  const label = document.getElementById('toolbar-title');
  const heading = document.querySelector('main h1')?.textContent.trim().toLowerCase();
  if (label) label.hidden = Boolean(heading) && heading === area.toLowerCase();
}

function preference(key, label, choices) {
  return h('select', { class: 'shell-choice', 'aria-label': label, title: label, value: state[key], onchange: e => {
    savePreference(key, e.target.value);
    location.reload();
  } }, choices.map(([value, name]) => h('option', { value }, name)));
}

function profile() {
  const user = state.me.user;
  const employee = user.employee || {};
  const roles = user.roles.map(r => r.name).join(' · ');
  const rows = [['Employee number', employee.code], ['Role', roles], ['Plant', employee.site], ['Department', employee.department], ['Start date', format(employee.join_date, 'date')]];
  return h('div', { class: 'profile' },
    h('button', { class: 'account-trigger', type: 'button', onclick: accountMenu, 'aria-label': user.name, 'aria-describedby': 'profile-card' },
      h('span', { class: 'who-name' }, document.createTextNode(user.name)), h('small', { class: 'who-role' }, roles), icon('chevron')),
    h('section', { class: 'profile-card', id: 'profile-card', role: 'tooltip' },
      h('img', { alt: '', src: user.photo || '/img/people/1.jpg', onerror: photoFallback }),
      h('b', {}, document.createTextNode(user.name)), h('dl', {}, rows.map(([label, v]) => [h('dt', {}, label), h('dd', {}, document.createTextNode(v ?? '–'))]))));
}
function shell() {
  const toggle = () => app.classList.toggle('open');
  const account = () => [
    h('button', { class: 'btn sm', onclick: changePassword }, state.me.user.name),
    h('button', { class: 'btn sm', onclick: signOut }, 'Sign out')];
  const app = h('div', { class: 'app' },
    h('aside', { class: 'side' }, brand(), menu(), h('div', { class: 'account phone-only' }, account())),
    h('div', {},
      h('header', { class: 'top' },
        h('div', { class: 'phone-only' }, brand()),
        h('div', { class: 'toolbar-title' }, h('b', { id: 'toolbar-title' }, 'VISIO-IT'), h('span', { id: 'toolbar-segments' })),
        indicator,
        h('button', { class: 'search-btn', type: 'button', onclick: commandPalette }, 'Search', h('kbd', {}, '⌘K')),
        // Anyone can add an expense from here; Finance also creates estimates, invoices, income and payments.
        h('button', { class: 'btn pri create-btn', type: 'button', 'aria-label': 'Create', 'aria-haspopup': 'menu', onclick: e => createMenu(e.currentTarget) }, lineIcon('plus', 14), 'Create'),
        visioButton(openVisio),
        preference('lang', 'Language', [['en', 'US English'], ['fr', 'Français']]),
        preference('currency', 'Currency', ['USD', 'INR', 'CDF'].map(v => [v, v])),
        theme(),
        h('button', { class: 'icon-btn toolbar-icon', title: 'Notifications', 'aria-label': 'Notifications', onclick: () => attempt(notifications) }, icon('bell'), unreadBadge),
        profile()),
      h('main', {})),
    h('div', { class: 'scrim', onclick: toggle }),
    dock(toggle));
  document.getElementById('root').replaceChildren(app);
}

async function start() {
  document.documentElement.dataset.theme = localStorage.getItem('brimworks-theme') || '';
  state.me = null;
  try { state.me = await api('/me'); } catch { return signIn(start); }
  loadPreferences();
  setLanguage(state.lang);
  indicator.title = t('This screen updates by itself');
  const settings = await api('/settings/currency').catch(() => null);
  state.usdRate = Number(settings?.usd_rate) || 2800;
  if (state.me.user.must_change_password) return choosePassword(start);
  shell();
  // The order screens offer "Recipe" only to people who may write recipes; the recipe view says so.
  if (resource('bom_lines')?.can.view) api('/recipes').then(d => { state.me.can.recipeCreate = Boolean(d.canEdit); }, () => {});
  // Read the change counter before the first screen loads, so nothing slips between the two.
  await startLive(refreshLive);
  await navigate();
}

addEventListener('erp:route', e => toolbar(e.detail));
addEventListener('erp:shown', dedupe);
addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); commandPalette(); }
});

start();
