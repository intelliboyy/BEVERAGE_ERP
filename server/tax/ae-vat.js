'use strict';

const { bad } = require('../core');
const roundTax = (base, rate) => Math.round(base * rate / 100);

function compute({ seller, buyer, lines = [], direction }) {
  if (!seller.tax_id && !seller.gstin) throw bad('UAE seller TRN is required');
  const exportSupply = String(buyer.country || '').toUpperCase() !== 'AE';
  const rate = exportSupply ? 0 : 5;
  const output = lines.map(line => ({ ...line, tax: roundTax(Number(line.amount || 0), rate) }));
  const subtotal = output.reduce((sum, line) => sum + Number(line.amount || 0), 0);
  const tax = output.reduce((sum, line) => sum + line.tax, 0);
  return {
    regime: 'uae_vat', currency: seller.currency || 'AED', lines: output,
    breakdown: [{ code: 'VAT', label: `VAT ${rate}%`, rate, base: subtotal, amount: tax, account: direction === 'input' ? '1310' : '2110' }],
    subtotal, tax, total: subtotal + tax,
    notes: exportSupply ? ['Zero-rated export'] : []
  };
}

module.exports = { compute };
