'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const data = require('./metro-data.js');
const { STAGES } = require('../server/stages.js');

data.installDom();
const memory = new Map();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: k => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)), removeItem: k => memory.delete(k) } });
globalThis.document.documentElement = { dataset: {} };
const field = input => { Object.defineProperty(input, 'value', { value: input.attrs.value ?? '', writable: true }); return input; };
const setup = async () => {
  const ui = await import('../web/js/ui.js');
  const i18n = await import('../web/js/i18n.js');
  ui.state.me = { csrf: 'x', base_currency: 'CDF', user: { id: 7, name: 'Finance Head', roles: [] }, can: {} };
  return { ui, i18n };
};

test('French covers the twelve stages, the menus and the freight page', async () => {
  const { i18n } = await setup();
  i18n.setLanguage('fr');
  const nav = fs.readFileSync('web/js/nav.js', 'utf8');
  const labels = [...nav.matchAll(/(?:screen|area|records|report)\([^)]*?'([A-Z][^']+)'/g)].map(m => m[1]);
  for (const text of [...STAGES.map(s => s.label), ...labels, 'Freight & Dispatch', 'Live tracking', 'Preview']) {
    assert.ok(text in require('../config/fr.json'), text + ' has no French');
  }
  assert.equal(i18n.t('3 open orders'), '3 commandes ouvertes');
  assert.equal(i18n.t('Unknown text'), 'Unknown text');
  i18n.setLanguage('en');
  assert.equal(i18n.t('Dispatch'), 'Dispatch');
});

test('the browser dictionary is the config/fr.json file', async () => {
  const { i18n } = await setup();
  const fr = require('../config/fr.json');
  i18n.setLanguage('fr');
  for (const [en, label] of Object.entries(fr)) assert.equal(i18n.t(en), label);
});

test('language and currency persist per user', async () => {
  const { ui } = await setup();
  ui.loadPreferences();
  assert.deepEqual([ui.state.lang, ui.state.currency], ['en', 'CDF']);
  ui.savePreference('lang', 'fr');
  ui.savePreference('currency', 'USD');
  ui.savePreference('currency', 'EUR');
  ui.state.lang = 'en'; ui.state.currency = null;
  ui.loadPreferences();
  assert.deepEqual([ui.state.lang, ui.state.currency], ['fr', 'USD']);
  ui.state.me.user.id = 8;
  ui.loadPreferences();
  assert.deepEqual([ui.state.lang, ui.state.currency], ['en', 'CDF']);
});

test('currency conversion shows every figure and an unedited input keeps its stored value', async () => {
  const { ui } = await setup();
  ui.state.usdRate = 2800;
  ui.state.currency = 'USD';
  assert.match(ui.format(28000, 'money', 'CDF'), /10\.00/);
  assert.match(ui.short(28000000, 'CDF'), /^USD 10\.00 K$/);
  const input = field(ui.moneyInput(123457));
  assert.equal(input.readBase(), 123457);
  input.value = '1.00';
  assert.equal(Math.round(input.readBase()), 2800);
  ui.state.currency = 'INR';
  assert.equal(field(ui.moneyInput(0.37)).readBase(), 0.37);
  ui.state.currency = 'CDF';
  assert.equal(field(ui.moneyInput(1 / 3)).readBase(), 1 / 3);
});

test('amounts in forms are typed in the currency on screen and an untouched one saves what it was', async () => {
  const { ui } = await setup();
  const { fieldSet } = await import('../web/js/fields.js');
  ui.state.usdRate = 2800;
  ui.state.currency = 'USD';
  const fields = [{ name: 'amount', label: 'Amount', type: 'number', money: true, required: true }, { name: 'price', label: 'Price', type: 'money' }];
  const form = await fieldSet(fields, { amount: 25536240, price: 1645 });
  for (const name of ['amount', 'price']) field(form.control(name));
  assert.equal(form.control('amount').value, '9120.09');
  assert.deepEqual(form.read(), { amount: 25536240, price: 1645 });
  form.control('price').value = '2.00';
  assert.equal(Math.round(form.read().price), 5600);
  ui.state.currency = 'CDF';
});

test('no duplicate or oversized photographs', () => {
  const root = 'web/img';
  assert.deepEqual(fs.readdirSync(root).filter(f => /^(people|vehicles)-/.test(f)), []);
  for (const dir of ['people', 'vehicles']) for (const f of fs.readdirSync(`${root}/${dir}`)) {
    assert.ok(fs.statSync(`${root}/${dir}/${f}`).size < 80 * 1024, f);
    assert.ok(fs.readFileSync(`${root}/CREDITS.md`, 'utf8').includes(`${dir}/${f}`), f + ' needs a credit');
  }
});
