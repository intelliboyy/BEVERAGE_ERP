'use strict';
const crypto = require('node:crypto');
const db = require('./db');
const rbac = require('./rbac');
const { ApiError, bad, audit } = require('./core');

const SESSION_IDLE = 2 * 3600e3;
const SESSION_MAX = 12 * 3600e3;
const MAX_ATTEMPTS = 5;
const LOCK_MS = 15 * 60e3;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

function verifyPassword(password, stored) {
  const [, salt, hash] = stored.split('$');
  const got = crypto.scryptSync(password, Buffer.from(salt, 'hex'), 64);
  return crypto.timingSafeEqual(got, Buffer.from(hash, 'hex'));
}

function checkStrength(password) {
  if (typeof password !== 'string' || password.length < 10 || !/[a-z]/i.test(password) || !/\d/.test(password)) {
    throw bad('Password needs at least 10 characters with letters and numbers');
  }
}

const DUMMY = hashPassword(crypto.randomBytes(8).toString('hex'));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

function login(email, password, ip) {
  const user = db.get('SELECT * FROM users WHERE email = ?', String(email || ''));
  const locked = user && user.locked_until > Date.now();
  // Always run scrypt so response time does not reveal whether the account exists.
  const ok = verifyPassword(String(password || ''), user ? user.password_hash : DUMMY);
  if (!user || !user.active || locked || !ok) {
    if (user && !locked) {
      const attempts = user.failed_attempts + 1;
      db.update('users', user.id, attempts >= MAX_ATTEMPTS ? { failed_attempts: 0, locked_until: Date.now() + LOCK_MS } : { failed_attempts: attempts });
    }
    audit({ ip }, 'login_failed', 'users', user?.id);
    throw new ApiError(401, 'bad_credentials', 'Email or password is wrong, or the account is temporarily locked');
  }
  db.update('users', user.id, { failed_attempts: 0, locked_until: 0 });
  const token = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(24).toString('base64url');
  db.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
  db.insert('sessions', { token_hash: sha(token), user_id: user.id, csrf, expires_at: Date.now() + SESSION_MAX, last_seen: Date.now() });
  audit({ ip, user }, 'login', 'users', user.id);
  return { token, csrf, maxAge: SESSION_MAX / 1000 };
}

function sessionFor(token) {
  if (!token) return null;
  const s = db.get('SELECT * FROM sessions WHERE token_hash = ?', sha(token));
  if (!s || s.expires_at < Date.now() || s.last_seen + SESSION_IDLE < Date.now()) return null;
  const user = db.get('SELECT id, email, name, site_id, department_id, manager_id, active, must_change_password, photo FROM users WHERE id = ?', s.user_id);
  if (!user || !user.active) return null;
  db.run('UPDATE sessions SET last_seen = ? WHERE token_hash = ?', Date.now(), s.token_hash);
  return { csrf: s.csrf, hash: s.token_hash, user: rbac.load(user) };
}

const logout = token => token && db.run('DELETE FROM sessions WHERE token_hash = ?', sha(token));

function changePassword(ctx, current, next) {
  const row = db.get('SELECT password_hash FROM users WHERE id = ?', ctx.user.id);
  if (!verifyPassword(String(current || ''), row.password_hash)) throw bad('Current password is wrong');
  checkStrength(next);
  db.update('users', ctx.user.id, { password_hash: hashPassword(next), must_change_password: 0 });
  db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', ctx.user.id, ctx.sessionHash);
  audit(ctx, 'password_changed', 'users', ctx.user.id);
}

module.exports = { SESSION_MAX, hashPassword, verifyPassword, checkStrength, login, logout, sessionFor, changePassword };
