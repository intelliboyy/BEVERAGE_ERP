'use strict';

const config = require('../../config/tax-cd.json');
const db = require('../db');
const { bad } = require('../core');

function compute({ buyer, lines = [], direction }) {
  const input = direction === 'input';
  const exported = !input && String(buyer.country).toUpperCase() !== 'CD';
  const parts = new Map();
  let subtotal = 0, excise = 0, tax = 0;
  const add = (code, rate, base, amount, account, group) => {
    const key = code + ':' + rate;
    const row = parts.get(key) || { code, label: (code === 'EXC' ? 'Excise duty' : 'VAT') + ' ' + rate + '%', rate, base: 0, amount: 0, account, group };
    row.base += base;
    row.amount += amount;
    parts.set(key, row);
  };
  const output = lines.map(line => {
    const item = line.item || (line.item_id && db.get('SELECT * FROM items WHERE id = ?', line.item_id)) || {};
    const kind = line.kind || item.kind;
    const category = String(line.category || item.category || '').toLowerCase().replaceAll(' ', '_');
    const vat = config.vat_classes[exported ? 'export' : config.item_types.classes[kind] || 'standard'];
    const rate = !exported && !input && kind === 'finished'
      ? Number(line.excise_rate ?? item.excise_rate ?? config.excise[category]?.rate ?? 0) : 0;
    if (!Number.isFinite(rate) || rate < 0) throw bad('Invalid excise rate');
    const amount = Number(line.amount || 0);
    const duty = Math.round(amount * rate / 100);
    const levy = Math.round((amount + duty) * vat.rate / 100);
    if (rate) add('EXC', rate, amount, duty, '2130', null);
    add('TVA', vat.rate, amount + duty, levy, input ? '1320' : '2120', vat.group);
    subtotal += amount;
    excise += duty;
    tax += levy;
    return { ...line, excise_rate: rate, excise: duty, gst_rate: vat.rate, tax: levy };
  });
  return { regime: 'drc_tva', currency: 'CDF', lines: output, breakdown: [...parts.values()], subtotal, excise, tax,
    total: subtotal + excise + tax, notes: exported ? ['Zero-rated export'] : [] };
}

module.exports = { compute };
