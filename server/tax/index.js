'use strict';

const db = require('../db');
const INDIA = 'IN';

const regimes = new Map();

function countryOf(party) {
  return String(party?.country || INDIA).toUpperCase();
}

function regimeFor(seller) {
  const country = countryOf(seller);
  return country === 'CD' ? 'drc_tva' : country === 'AE' ? 'uae_vat' : country === 'GB' || country === 'UK' ? 'uk_vat' : 'india_gst';
}

function currencyFor(country) {
  return country === 'CD' ? 'CDF' : country === 'AE' ? 'AED' : country === 'GB' || country === 'UK' ? 'GBP' : 'INR';
}

function normalizeParty(party) {
  const p = party || {};
  return {
    ...(p.registration || {}), ...p,
    country: p.country || p.registration?.country,
    tax_id: p.tax_id || p.registration?.tax_id || p.registration?.vat_number,
    state: p.state || p.address?.state
  };
}

function register(name, adapter) {
  regimes.set(name, adapter);
  return adapter;
}

register('drc_tva', require('./cd-tva'));
register('india_gst', require('./in-gst'));
register('uae_vat', require('./ae-vat'));
register('uk_vat', require('./gb-vat'));

function compute(input) {
  const seller = normalizeParty(input.seller);
  const buyer = normalizeParty(input.buyer);
  const jurisdiction = input.direction === 'input' ? buyer : seller;
  const regime = input.regime || regimeFor(jurisdiction);
  const adapter = regimes.get(regime);
  if (!adapter) throw new Error(`Unknown tax regime: ${regime}`);
  // Legacy CRUD copies all enumerable tax fields into its line tables.
  const legacyStorage = regime !== 'drc_tva' && input.lines?.some(l => l.item_id != null)
    && !db.val("SELECT 1 FROM pragma_table_info('so_lines') WHERE name = 'excise'");
  const zeroExcise = legacyStorage ? {} : { excise_rate: 0, excise: 0 };
  if (input.direction === 'input' && countryOf(seller) !== countryOf(buyer)) {
    const subtotal = (input.lines || []).reduce((sum, line) => sum + Number(line.amount || 0), 0);
    const account = regime === 'india_gst' ? '1300' : regime === 'drc_tva' ? '1320' : '1310';
    return {
      regime, currency: buyer.currency || currencyFor(countryOf(buyer)),
      lines: (input.lines || []).map(line => ({ ...line, tax: 0, ...zeroExcise, ...(regime === 'drc_tva' && { gst_rate: 0 }) })),
      breakdown: [{ code: 'IMPORT', label: 'Import — tax handled at customs', rate: 0, base: subtotal, amount: 0, account }],
      subtotal, excise: 0, tax: 0, total: subtotal, notes: ['Import — tax handled at customs']
    };
  }
  const result = adapter.compute({ ...input, seller, buyer, regime });
  if (result.excise == null) {
    result.excise = 0;
    result.lines = result.lines.map(line => ({ ...line, ...zeroExcise }));
  }
  return result;
}

module.exports = { regimes, register, regimeFor, compute };
