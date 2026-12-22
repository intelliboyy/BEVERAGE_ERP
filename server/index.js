'use strict';
const db = require('./db');
const rbac = require('./rbac');
const domain = require('./domain');
const integrations = require('./integrations');
const jobs = require('./jobs');
const accounting = require('./accounting');
const visio = require('./visio');
const { createServer } = require('./app');

db.open();
rbac.syncRoles();
domain.ensureChart();
integrations.recover();

if (!db.val('SELECT COUNT(*) FROM users')) {
  console.log('No users yet. Run "npm run setup" (empty system) or "npm run seed" (company records) first.');
}

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '127.0.0.1';
createServer().listen(port, host, () => {
  console.log(`ERP running at http://${host}:${port}`);
  visio.warmup();
});

setInterval(() => integrations.work().catch(e => console.error('job worker', e)), 5000).unref();
jobs.daily();
const recurring = () => { try { accounting.runDue(); } catch (e) { console.error('Recurring items failed', e); } };
recurring();
setInterval(() => { jobs.daily(); recurring(); }, 3600e3).unref();
