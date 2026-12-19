'use strict';
// First-time setup of an empty system: roles, chart of accounts and one administrator.
// Usage: ERP_ADMIN_EMAIL=you@company.com ERP_ADMIN_PASSWORD=... npm run setup
const crypto = require('node:crypto');
const db = require('./db');
const rbac = require('./rbac');
const domain = require('./domain');
const auth = require('./auth');

db.open();
rbac.syncRoles();
domain.ensureChart();

if (db.val('SELECT COUNT(*) FROM users')) {
  console.log('Users already exist. Nothing to do.');
  process.exit(0);
}

const email = process.env.ERP_ADMIN_EMAIL || 'admin@brimworks.internal';
const password = process.env.ERP_ADMIN_PASSWORD || crypto.randomBytes(12).toString('base64url') + '7a';
auth.checkStrength(password);
db.tx(() => {
  const id = db.insert('users', { email, name: 'Administrator', password_hash: auth.hashPassword(password), must_change_password: 1 });
  // The first account needs full rights to create everyone else.
  db.run("INSERT INTO user_roles SELECT ?, id FROM roles WHERE key = 'managing_director'", id);
});
console.log(`Administrator created: ${email}`);
if (!process.env.ERP_ADMIN_PASSWORD) console.log(`Temporary password (shown once): ${password}`);
