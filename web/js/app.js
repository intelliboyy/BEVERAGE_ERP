// The shell: who is signed in, the frame around every screen, and alerts.
import { h, api, state, attempt, dialog, format } from './ui.js';
import { signIn, choosePassword, changePassword, signOut } from './auth.js';
import { menu, dock } from './nav.js';
import { navigate, refreshLive } from './router.js';
import { startLive, setUnread, unreadBadge, indicator } from './live.js';

async function notifications() {
  const n = await api('/notifications');
  dialog('Notifications', h('ul', { class: 'list' }, n.items.length ? n.items.map(i => h('li', {},
    h('a', { href: i.link || '#/', onclick: e => e.target.closest('dialog').close() }, i.title, h('small', {}, format(i.at, 'datetime'))),
    i.read_at ? null : h('span', { class: 'chip info' }, 'new'))) : h('li', { class: 'mute' }, 'Nothing new.')));
  await api('/notifications/read', { method: 'POST', body: {} });
  setUnread(0);
}

const brand = () => h('div', { class: 'brand' }, h('span', { class: 'dot' }), h('div', {}, h('b', {}, 'Brimworks'), h('small', {}, 'Beverage ERP')));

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
        h('span', { class: 'who mute' }, new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })),
        indicator,
        h('button', { class: 'btn sm', onclick: () => attempt(notifications) }, 'Alerts', unreadBadge),
        h('span', { class: 'account desk-only' }, account())),
      h('main', {})),
    h('div', { class: 'scrim', onclick: toggle }),
    dock(toggle));
  document.getElementById('root').replaceChildren(app);
}

async function start() {
  state.me = null;
  try { state.me = await api('/me'); } catch { return signIn(start); }
  if (state.me.user.must_change_password) return choosePassword(start);
  shell();
  // Read the change counter before the first screen loads, so nothing slips between the two.
  await startLive(refreshLive);
  await navigate();
}

start();
