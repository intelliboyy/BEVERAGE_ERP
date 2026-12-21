// Sign-in, sign-out and password changes.
import { h, api, attempt, toast, dialog, newTabSession } from './ui.js';

const field = (label, props) => h('label', { class: 'fld' }, label, h('input', { required: true, ...props }));
const valueOf = f => f.querySelector('input').value;

/** A password field with a button to check what was typed. */
function secret(label, props) {
  const input = h('input', { type: 'password', required: true, ...props });
  const toggle = h('button', {
    type: 'button', class: 'peek', 'aria-pressed': 'false',
    onclick: () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      toggle.textContent = show ? 'Hide' : 'Show';
      toggle.setAttribute('aria-pressed', String(show));
    }
  }, 'Show');
  return h('label', { class: 'fld' }, label, h('span', { class: 'secret' }, input, toggle));
}

function authScreen({ title, subtitle, fields, label, submit, foot }) {
  const error = h('p', { class: 'error', role: 'alert', hidden: true });
  const button = h('button', { class: 'btn pri' }, label);
  const form = h('form', {
    class: 'card',
    onsubmit: async e => {
      e.preventDefault();
      error.hidden = true;
      button.disabled = true;
      button.classList.add('busy');
      try { await submit(); } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
        form.classList.remove('shake');
        requestAnimationFrame(() => form.classList.add('shake'));
      }
      button.disabled = false;
      button.classList.remove('busy');
    }
  }, h('img', { class: 'appicon', src: '/img/wordmark.svg', alt: '' }), h('div', {}, h('h1', {}, title), h('p', { class: 'mute' }, subtitle)), fields, error, button);
  document.getElementById('root').replaceChildren(h('div', { class: 'auth' }, form, foot ? h('p', { class: 'foot' }, foot) : null));
}

export function signIn(done) {
  const email = field('Email', { type: 'email', autocomplete: 'username', inputmode: 'email', autocapitalize: 'none', placeholder: 'name@company.com' });
  const password = secret('Password', { autocomplete: 'current-password' });
  authScreen({
    title: 'Sign in to VISIO-IT', subtitle: 'Brimworks Beverages SARL · Kinshasa and Lubumbashi', fields: [email, password], label: 'Sign in',
    foot: 'Forgotten your password? Ask your administrator.',
    submit: async () => {
      newTabSession();
      await api('/auth/login', { method: 'POST', body: { email: valueOf(email), password: valueOf(password) } });
      await done();
    }
  });
}

function passwordFields() {
  const current = secret('Current password', { autocomplete: 'current-password' });
  const next = secret('New password (10+ characters, letters and numbers)', { autocomplete: 'new-password', minlength: 10 });
  const save = () => api('/auth/password', { method: 'POST', body: { current: valueOf(current), next: valueOf(next) } });
  return { nodes: [current, next], save };
}

/** Shown instead of the app until a temporary password is replaced. */
export function choosePassword(done) {
  const p = passwordFields();
  authScreen({
    title: 'Choose a new password', subtitle: 'Your temporary password has to be replaced first', fields: p.nodes, label: 'Save password',
    submit: async () => { await p.save(); await done(); }
  });
}

export function changePassword() {
  const p = passwordFields();
  dialog('Change password', h('div', { class: 'form' }, p.nodes), async () => { await p.save(); toast('Password changed'); });
}

export const signOut = () => attempt(async () => {
  (await import('./live.js')).stopLive();
  await api('/auth/logout', { method: 'POST', body: {} });
  // Clearing the address quietly: a hash change would draw the old page once more with a session that is already closed.
  history.replaceState(null, '', location.pathname);
  location.reload();
});
