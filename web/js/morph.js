// Updates a live DOM tree to match a freshly built one, keeping scroll, focus and running
// animations. Elements with `data-key` are matched by key, everything else by position.
import { relay } from './ui.js';

const keyOf = node => (node.nodeType === 1 ? node.getAttribute('data-key') : null);

function flash(el) {
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1600);
}

function syncElement(from, to, highlight) {
  for (const { name } of [...from.attributes]) if (!to.hasAttribute(name)) from.removeAttribute(name);
  for (const { name, value } of to.attributes) if (from.getAttribute(name) !== value) from.setAttribute(name, value);
  from.handlers = to.handlers;
  for (const type in to.handlers) from.addEventListener(type, relay);

  if (from.tagName === 'TEXTAREA' || (from.tagName === 'INPUT' && from.type !== 'file')) {
    // Never overwrite what someone is typing.
    if (from !== document.activeElement && from.value !== to.value) from.value = to.value;
    from.checked = to.checked;
    return;
  }
  // Read before the options move across.
  const selected = from.tagName === 'SELECT' ? to.value : null;
  patch(from, to, highlight);
  if (selected != null && from.value !== selected) from.value = selected;
}

/** Makes the children of `from` match those of `to`. With `highlight`, changed text flashes. */
export function patch(from, to, highlight) {
  const keyed = new Map([...from.childNodes].filter(keyOf).map(n => [keyOf(n), n]));
  const next = [...to.childNodes];
  next.forEach((node, i) => {
    const current = from.childNodes[i] || null;
    const key = keyOf(node);
    let match = null;
    if (key) {
      match = keyed.get(key);
      keyed.delete(key);
      if (match?.nodeName !== node.nodeName) match = null;
    } else if (current && !keyOf(current) && current.nodeName === node.nodeName) match = current;

    if (!match) return from.insertBefore(node, current);
    if (match !== current) from.insertBefore(match, current);
    if (match.nodeType === 1) syncElement(match, node, highlight);
    else if (match.data !== node.data) {
      match.data = node.data;
      if (highlight && from instanceof HTMLElement) flash(from);
    }
  });
  while (from.childNodes.length > next.length) from.lastChild.remove();
}
