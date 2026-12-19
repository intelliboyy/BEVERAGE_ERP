'use strict';

const db = require('./db');
const rbac = require('./rbac');
const { bad, audit, conflict } = require('./core');
const config = require('../config/currencies.json');

const hasSettings = () => db.val("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'");
const setting = key => hasSettings() ? db.val('SELECT value FROM settings WHERE key = ?', key) : null;
const base = () => setting('base_currency') || 'INR';
function usdRate() {
  const value = Number(setting('usd_rate') ?? config.usd_rate.value);
  if (!Number.isFinite(value) || value <= 0) throw bad('No exchange rate is set for USD');
  return value;
}

function rate(currency = base()) {
  const code = String(currency).toUpperCase();
  const book = base();
  if (code === book) return 1;
  if (book === 'CDF' && code === 'USD') return usdRate();
  const inr = c => c === 'CDF' ? config.usd_to_inr.value / usdRate() : c === 'USD' ? config.usd_to_inr.value : config.rates_to_inr[c];
  const value = inr(code) / inr(book);
  if (!Number.isFinite(value) || value <= 0) throw bad('No exchange rate is set for ' + code);
  return value;
}

const toBase = (amount, fxRate = 1) => Math.round(Number(amount || 0) * Number(fxRate));
const settingsView = () => ({ base_currency: base(), usd_rate: usdRate() });

function saveSettings(ctx, body) {
  rbac.require(ctx.user, 'finance.accounts.edit');
  return db.tx(() => {
    if (!hasSettings()) throw conflict('Currency settings are unavailable');
    const current = settingsView();
    const currency = body.base_currency ?? current.base_currency;
    const usd = Number(body.usd_rate ?? current.usd_rate);
    if (!['INR', 'CDF'].includes(currency)) throw bad('Unsupported base currency');
    if (!Number.isFinite(usd) || usd <= 0) throw bad('Enter a positive USD exchange rate');
    if (currency !== current.base_currency && db.val('SELECT 1 FROM journals LIMIT 1')) {
      throw conflict('Base currency is fixed after the first journal entry');
    }
    const next = { base_currency: currency, usd_rate: usd };
    for (const [key, value] of Object.entries(next)) {
      if (value === current[key]) continue;
      db.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
    }
    if (currency !== current.base_currency || usd !== current.usd_rate) audit(ctx, 'update', 'settings', null, next);
    return next;
  });
}

const cdf = amount => 'CDF ' + Number(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
module.exports = { base, rate, usdRate, toBase, settingsView, saveSettings, cdf };
