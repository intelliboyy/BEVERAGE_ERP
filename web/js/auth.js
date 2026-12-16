// Sign-in, sign-out and password changes.
import { h, api, attempt, toast, dialog } from './ui.js';

const field = (label, props) => h('label', { class: 'fld' }, label, h('input', { required: true, ...props }));
const valueOf = f => f.lastChild.value;

function authScreen(title, fields, label, submit) {
  const error = h('p', { class: 'error', hidden: true });
  document.getElementById('root').replaceChildren(h('div', { class: 'auth' }, h('form', {
    class: 'card',
    onsubmit: async e => {
      e.preventDefault();
      try { await submit(); } catch (err) { error.textContent = err.message; error.hidden = false; }
    }
  }, h('h1', {}, title), fields, error, h('button', { class: 'btn pri' }, label))));
}

export function signIn(done) {
  const email = field('Email', { type: 'email', autocomplete: 'username' });
  const password = field('Password', { type: 'password', autocomplete: 'current-password' });
  authScreen('Brimworks ERP', [email, password], 'Sign in', async () => {
    await api('/auth/login', { method: 'POST', body: { email: valueOf(email), password: valueOf(password) } });
    await done();
  });
}

function passwordFields() {
  const current = field('Current password', { type: 'password', autocomplete: 'current-password' });
  const next = field('New password (10+ characters, letters and numbers)', { type: 'password', autocomplete: 'new-password', minlength: 10 });
  const save = () => api('/auth/password', { method: 'POST', body: { current: valueOf(current), next: valueOf(next) } });
  return { nodes: [current, next], save };
}

/** Shown instead of the app until a temporary password is replaced. */
export function choosePassword(done) {
  const p = passwordFields();
  authScreen('Choose a new password', p.nodes, 'Save password', async () => { await p.save(); await done(); });
}

export function changePassword() {
  const p = passwordFields();
  dialog('Change password', h('div', { class: 'form' }, p.nodes), async () => { await p.save(); toast('Password changed'); });
}

export const signOut = () => attempt(async () => {
  await api('/auth/logout', { method: 'POST', body: {} });
  location.hash = '';
  location.reload();
});
