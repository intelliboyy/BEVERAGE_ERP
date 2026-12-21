// Polls the server's change counter so that one person's action shows up for everyone else.
import { h, api, toast } from './ui.js';
import { t } from './i18n.js';

const EVERY_MS = 3000;
const label = document.createTextNode('Live');
export const indicator = h('span', { class: 'live', title: 'This screen updates by itself' }, h('i', { class: 'live-dot' }), label);
export const unreadBadge = h('span', { class: 'count', id: 'unread', hidden: true });

let rev = null;
let unread = null;
let onChange = async () => true;
let timer;
let checking = false;
let stopped = false;

export function setUnread(count) {
  unread = count;
  unreadBadge.textContent = count;
  unreadBadge.hidden = !count;
}

async function announce() {
  const { items } = await api('/notifications');
  if (items[0]) toast(items[0].title);
}

async function check() {
  const p = await api('/pulse');
  const fresh = unread != null && p.unread > unread;
  setUnread(p.unread);
  if (fresh) await announce();
  if (rev == null) rev = p.rev;
  // The counter is only marked as seen once the screen really shows the change.
  else if (p.rev !== rev && await onChange()) rev = p.rev;
}

function show(text, state) {
  label.data = t(text);
  state ? indicator.setAttribute('data-state', state) : indicator.removeAttribute('data-state');
}

async function tick() {
  if (checking || stopped) return;
  checking = true;
  clearTimeout(timer);
  if (!document.hidden) {
    try {
      await check();
      show('Live');
    } catch {
      show('Reconnecting', 'off');
    }
  }
  checking = false;
  if (!stopped) timer = setTimeout(tick, EVERY_MS);
}

/** Signing out ends the polling, so no request goes out with a session that is already closed. */
export function stopLive() {
  stopped = true;
  clearTimeout(timer);
}

export async function startLive(refresh) {
  onChange = refresh;
  addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
  await tick();
}
