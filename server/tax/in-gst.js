'use strict';

const roundTax = (base, rate) => Math.round(base * Number(rate || 0) / 100);
const accountFor = input => input.direction === 'input' ? '1300' : '2100';

function compute({ seller, buyer, lines = [], direction }) {
  const currency = seller.currency || 'INR';
  if (String(buyer.country || 'IN').toUpperCase() !== 'IN') {
    const subtotal = lines.reduce((sum, line) => sum + Number(line.amount || 0), 0);
    return {
      regime: 'india_gst', currency, lines: lines.map(line => ({ ...line, tax: 0 })),
      breakdown: [{ code: 'IGST', label: 'IGST 0% (export under LUT)', rate: 0, base: subtotal, amount: 0, account: accountFor({ direction }) }],
      subtotal, tax: 0, total: subtotal, notes: ['Supply meant for export under LUT without payment of IGST']
    };
  }
  const intra = String(seller.state || '') === String(buyer.state || '');
  const output = lines.map(line => {
    const rate = Number(line.gst_rate ?? line.taxRate ?? line.tax_rate ?? 0);
    return { ...line, tax: roundTax(line.amount, rate), _rate: rate };
  });
  const subtotal = output.reduce((sum, line) => sum + Number(line.amount || 0), 0);
  const tax = output.reduce((sum, line) => sum + line.tax, 0);
  const account = accountFor({ direction });
  const parts = new Map();
  const add = (code, label, rate, base, amount) => {
    const key = `${code}:${rate}`;
    const row = parts.get(key) || { code, label, rate, base: 0, amount: 0, account };
    row.base += base;
    row.amount += amount;
    parts.set(key, row);
  };
  for (const line of output) {
    const rate = line._rate;
    if (intra) {
      const cgst = Math.floor(line.tax / 2);
      add('CGST', 'CGST', rate / 2, line.amount, cgst);
      add('SGST', 'SGST', rate / 2, line.amount, line.tax - cgst);
    } else {
      add('IGST', 'IGST', rate, line.amount, line.tax);
    }
  }
  return {
    regime: 'india_gst', currency, lines: output.map(({ _rate, ...line }) => line),
    breakdown: [...parts.values()], subtotal, tax, total: subtotal + tax, notes: []
  };
}

module.exports = { compute };
