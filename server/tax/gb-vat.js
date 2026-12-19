'use strict';

const roundTax = (base, rate) => Math.round(base * rate / 100);

function compute({ seller, buyer, lines = [], direction }) {
  const exportSupply = String(buyer.country || '').toUpperCase() !== 'GB';
  const output = lines.map(line => {
    // Beverages are standard-rated here; do not reuse the legacy Indian item rate.
    const rate = exportSupply ? 0 : 20;
    return { ...line, gst_rate: rate, tax: roundTax(Number(line.amount || 0), rate), _rate: rate };
  });
  const subtotal = output.reduce((sum, line) => sum + Number(line.amount || 0), 0);
  const tax = output.reduce((sum, line) => sum + line.tax, 0);
  const parts = new Map();
  for (const line of output) {
    const rate = line._rate;
    const key = String(rate);
    const row = parts.get(key) || { code: 'VAT', label: `VAT ${rate}%`, rate, base: 0, amount: 0, account: direction === 'input' ? '1310' : '2110' };
    row.base += Number(line.amount || 0);
    row.amount += line.tax;
    parts.set(key, row);
  }
  return {
    regime: 'uk_vat', currency: seller.currency || 'GBP',
    lines: output.map(({ _rate, ...line }) => line), breakdown: [...parts.values()], subtotal, tax,
    total: subtotal + tax, notes: exportSupply ? ['Zero-rated export'] : []
  };
}

module.exports = { compute };
