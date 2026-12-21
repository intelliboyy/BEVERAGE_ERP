'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const tax = require('../server/tax');

test('DRC sales round each duty before adding it to the VAT base', () => {
  const lines = [5, 5, 100].map(amount => ({ amount, kind: 'finished', category: 'juice' }));
  const supply = { seller: { country: 'CD' }, buyer: { country: 'CD' }, lines };
  const r = tax.compute(supply);
  assert.equal(r.regime, 'drc_tva');
  assert.equal(r.currency, 'CDF');
  assert.deepEqual(r.lines.map(l => [l.excise_rate, l.excise, l.gst_rate, l.tax]), [[10,1,16,1], [10,1,16,1], [10,10,16,18]]);
  assert.deepEqual([r.subtotal, r.excise, r.tax, r.total], [110,12,20,142]);
  assert.deepEqual(r.breakdown.map(x => [x.code, x.account, x.base, x.amount]), [['EXC','2130',110,12], ['TVA','2120',122,20]]);
  assert.deepEqual(r.breakdown.map(x => x.label), ['Excise duty 10%', 'VAT 16%']);
  const mixed = tax.compute({ ...supply, lines: [
    { amount: 100, kind: 'finished', category: 'mineral water' },
    { amount: 100, kind: 'finished', category: 'sweetened drinks' }
  ] });
  assert.deepEqual(mixed.lines.map(l => l.excise), [5, 10]);
  assert.deepEqual(mixed.breakdown.filter(l => l.code === 'EXC').map(l => l.rate), [5, 10]);
  assert.equal(mixed.breakdown.find(l => l.code === 'TVA').group, null);
  const input = tax.compute({ ...supply, direction: 'input' });
  assert.equal(input.excise, 0);
  assert.equal(input.breakdown[0].account, '1320');
  for (const result of [
    tax.compute({ ...supply, buyer: { country: 'GB' } }),
    tax.compute({ ...supply, direction: 'input', seller: { country: 'GB' } })
  ]) assert.deepEqual([result.excise, result.tax, result.total], [0,0,110]);
  assert.equal(tax.compute({ ...supply, lines: [{ kind: 'raw', amount: 100, excise_rate: 10 }] }).excise, 0);
});

test('India GST splits intra-state tax with per-line rounding', () => {
  const result = tax.compute({
    seller: { country: 'IN', state: 'Maharashtra' },
    buyer: { country: 'IN', state: 'Maharashtra' },
    lines: [{ amount: 5, gst_rate: 18 }]
  });
  assert.equal(result.currency, 'INR');
  assert.deepEqual([result.excise, result.lines[0].excise_rate, result.lines[0].excise], [0, 0, 0]);
  assert.equal(result.lines[0].tax, 1);
  assert.deepEqual(result.breakdown.map(x => [x.code, x.amount]), [['CGST', 0], ['SGST', 1]]);
  assert.equal(result.total, 6);
});

test('India GST uses IGST inter-state', () => {
  const result = tax.compute({
    seller: { country: 'IN', state: 'Maharashtra' },
    buyer: { country: 'IN', state: 'Gujarat' },
    lines: [{ amount: 101, gst_rate: 18 }]
  });
  assert.equal(result.lines[0].tax, 18);
  assert.deepEqual(result.breakdown.map(x => x.code), ['IGST']);
  assert.equal(result.breakdown[0].account, '2100');
});

test('India GST exports to a foreign customer at zero tax', () => {
  const result = tax.compute({
    seller: { country: 'IN', state: 'Maharashtra' },
    buyer: { country: 'GB', state: 'England' },
    lines: [{ amount: 10000, gst_rate: 18 }]
  });
  assert.equal(result.tax, 0);
  assert.equal(result.breakdown[0].label, 'IGST 0% (export under LUT)');
  assert.deepEqual(result.notes, ['Supply meant for export under LUT without payment of IGST']);
});

test('UAE VAT covers domestic and export sales', () => {
  const seller = { country: 'AE', currency: 'AED', tax_id: 'TRN-1' };
  const domestic = tax.compute({ seller, buyer: { country: 'AE' }, lines: [{ amount: 10000 }] });
  assert.equal(domestic.currency, 'AED');
  assert.equal(domestic.tax, 500);
  assert.equal(domestic.breakdown[0].label, 'VAT 5%');
  const exportSale = tax.compute({ seller, buyer: { country: 'GB' }, lines: [{ amount: 10000 }] });
  assert.equal(exportSale.tax, 0);
  assert.deepEqual(exportSale.notes, ['Zero-rated export']);
  assert.throws(() => tax.compute({ seller: { country: 'AE' }, buyer: { country: 'AE' }, lines: [{ amount: 1 }] }), /TRN/);
});

test('input tax follows the receiving site and imports are customs-handled', () => {
  const result = tax.compute({
    direction: 'input',
    seller: { country: 'IN' },
    buyer: { country: 'AE', currency: 'AED', tax_id: 'TRN-1' },
    lines: [{ amount: 10000, gst_rate: 18 }]
  });
  assert.equal(result.regime, 'uae_vat');
  assert.equal(result.currency, 'AED');
  assert.equal(result.tax, 0);
  assert.deepEqual(result.notes, ['Import — tax handled at customs']);
});

test('UK VAT is standard-rated domestically and zero-rated on exports', () => {
  const seller = { country: 'GB', currency: 'GBP', tax_id: 'GB-1' };
  assert.equal(tax.compute({ seller, buyer: { country: 'GB' }, lines: [{ amount: 10000, gst_rate: 20 }] }).tax, 2000);
  assert.equal(tax.compute({ seller, buyer: { country: 'GB' }, lines: [{ amount: 10000, gst_rate: 5 }] }).tax, 2000);
  const exportSale = tax.compute({ seller, buyer: { country: 'IN' }, lines: [{ amount: 10000, gst_rate: 20 }] });
  assert.equal(exportSale.tax, 0);
  assert.deepEqual(exportSale.notes, ['Zero-rated export']);
});

test('tax rounds each line, not the invoice aggregate', () => {
  const result = tax.compute({
    seller: { country: 'GB' }, buyer: { country: 'GB' },
    lines: [{ amount: 5, gst_rate: 20 }, { amount: 5, gst_rate: 20 }]
  });
  assert.deepEqual(result.lines.map(x => x.tax), [1, 1]);
  assert.equal(result.tax, 2);
});

test('AE dispatch, currency settings and DRC invoice printing', async () => {
  const output = execFileSync(process.execPath, [path.join(__dirname, 'tax-e2e-worker.js')], { encoding: 'utf8' });
  assert.match(output, /AE and CD checks passed/);
});

test('browser money follows the signed-in base currency', async () => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: () => 'tab' } });
  try {
    const { format, short, state } = await import('../web/js/ui.js');
    assert.equal(format(1250000, 'money'), '₹12,50,000.00');
    assert.equal(short(1250000), '₹12.50 L');
    state.me = { base_currency: 'CDF' };
    assert.equal(format(1250000, 'money'), 'CDF 1,250,000');
    // Whole francs on screen; the cents stay in the books.
    assert.equal(format(130411.78, 'money'), 'CDF 130,412');
    assert.equal(format(0.4, 'money'), 'CDF 0');
    assert.equal(short(1250000), 'CDF 1.25 M');
  } finally {
    if (storage) Object.defineProperty(globalThis, 'sessionStorage', storage);
    else delete globalThis.sessionStorage;
  }
});
