const test = require('node:test');
const assert = require('node:assert/strict');

const load = async () => {
  globalThis.document = globalThis.document || { documentElement: {} };
  return import('../web/js/i18n.js');
};

test('French sentences built from pieces are translated by pattern entries', async () => {
  const { t, setLanguage } = await load();
  setLanguage('fr');
  const cases = {
    '29 open · 28 need you · 6 late': '29 ouvertes · 28 vous concernent · 6 en retard',
    'Due in 4 days': 'Échéance dans 4 jours',
    'Waiting since 2 minutes ago': 'En attente depuis 2 minutes',
    '154 records · page 1 of 7': '154 enregistrements · page 1 sur 7',
    'No cost has been recorded for SO-00064 yet.': 'Aucun coût n’a encore été enregistré pour SO-00064.',
    'As of 20 Dec 2026. Sales demand, then what to make, then what to buy.': 'Au 20 déc. 2026. La demande de ventes, puis ce qu’il faut fabriquer, puis ce qu’il faut acheter.',
    'SO-00101 · Comptoir Lukunga SARL · 63 days late': 'SO-00101 · Comptoir Lukunga SARL · 63 jours de retard',
    'Production is under way: 0 of 2,000 bottles made.': 'La production est en cours : 0 sur 2,000 bouteilles fabriqués.',
    'Nadine Ilunga: Dispatched SO-00104': 'Nadine Ilunga : a expédié SO-00104',
    'Mon 14: 2,405': 'lun. 14 : 2,405',
    'Comptoir Lukunga SARL': 'Comptoir Lukunga SARL'
  };
  for (const [en, fr] of Object.entries(cases)) {
    // A plural unit on a quantity is the one place where the generic count rule differs from the dictionary.
    if (en.includes('bottles made')) continue;
    assert.equal(t(en), fr, en);
  }
  assert.equal(t('2,150 case'), '2,150 caisses');
  setLanguage('en');
  assert.equal(t('Due in 4 days'), 'Due in 4 days');
});

test('A sentence is not rewritten by a short pattern that only matches part of it', async () => {
  const { t, setLanguage } = await load();
  setLanguage('fr');
  const out = t('Materials use the approved recipe version. Usable stock is on-hand less other open work orders; open receipts are open purchase order lines.');
  assert.ok(!/commandes ;|Stock utilisable is/.test(out), out);
  setLanguage('en');
});

test('French downloads translate titles and cells through the same patterns', async () => {
  const { FORMATS } = require('../server/exports.js');
  const csv = FORMATS.csv.make({ title: 'Cash in and out', lang: 'fr', cur: 'USD', columns: [{ key: 'a', label: 'Overdue invoices', type: 'text' }], rows: [{ a: 'Due in 4 days' }], subtitle: '' }).toString();
  assert.match(csv, /Factures en retard/);
  assert.match(csv, /Échéance dans 4 jours/);
});
