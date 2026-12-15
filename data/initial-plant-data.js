(function (BW) {
  'use strict';

  const { sg3 } = BW.utils;
  const { DAY, T0, ws, addD, day0 } = BW.clock;
  const { INV, SKUS, RECIPES, DIST, ASSET, PMTASK } = BW.data;
  const { S, ids, lotCode } = BW.state;

  for (const c in INV) {
    S.stock[c] = INV[c][2];
    S.lot[c] = INV[c][6];
  }

  [
    ['CL300P', 'L1', -6, '02', 4200, 'avail', [['Deccan FMCG Partners, Pune', 2400, -4], ['Sahyadri Traders, Nashik', 1600, -3], ['Metro Modern Trade DC, Mumbai', 800, -2]]],
    ['CL300P', 'L1', -1, '03', 5000, 'q', []],
    ['SW500P', 'L1', -9, '01', 1100, 'avail', [['Metro Modern Trade DC, Mumbai', 2200, -7], ['Deccan FMCG Partners, Pune', 1200, -1]]],
    ['SW500P', 'L1', -1, '02', 3900, 'avail', []],
    ['LM330C', 'L2', -4, '01', 6800, 'avail', [['Vidarbha Beverages Depot, Nagpur', 3200, -3], ['Metro Modern Trade DC, Mumbai', 2000, -2]]],
    ['LM330C', 'L2', -1, '02', 11800, 'q', []],
    ['OR330C', 'L2', -3, '01', 5400, 'avail', [['Konkan Cool Drinks Agency, Ratnagiri', 1400, -2]]],
    ['MG200T', 'L3', -8, '01', 2900, 'avail', [['Konkan Cool Drinks Agency, Ratnagiri', 900, -6], ['Deccan FMCG Partners, Pune', 1500, -5]]],
    ['MG200T', 'L3', -1, '02', 3350, 'q', []],
    ['JJ250G', 'L4', -5, '01', 3600, 'avail', [['Sahyadri Traders, Nashik', 2100, -4], ['Vidarbha Beverages Depot, Nagpur', 1700, -2]]],
    ['JJ250G', 'L4', -1, '02', 2400, 'q', []]
  ].forEach(([sku, line, off, n, cases, status, sh], i) => {
    const made = addD(ws, off);
    S.fg.push({
      lot: lotCode(line, off, n),
      sku,
      line,
      made,
      cases,
      alloc: 0,
      status,
      bay: 'Bay ' + String.fromCharCode(65 + i % 4) + (3 + i),
      ships: sh.map(([to, c, d]) => ({
        to,
        cases: c,
        dn: 'DN-' + ids.dn++,
        date: addD(ws, d).getTime()
      }))
    });
  });

  [
    ['CL300P', 'L1', '03', { brix: 10.78, co2: 3.68, ph: 2.52, fill: 301.6 }, 'Pass', 'pending', ''],
    ['LM330C', 'L2', '02', { brix: 10.04, co2: 2.96, ph: 3.03, fill: 331.4 }, 'Pass', 'hold', 'Low CO₂ on 3 of 12 samples'],
    ['MG200T', 'L3', '02', { brix: 15.08, ph: 3.82, fill: 201.2 }, 'Pending', 'pending', 'Aseptic incubation, day 2 of 5'],
    ['JJ250G', 'L4', '02', { brix: 4.46, co2: 2.52, ph: 3.41, fill: 251.0 }, 'Pending', 'pending', 'Micro plates are read tomorrow'],
    ['SW500P', 'L1', '02', { brix: 0.02, co2: 4.06, ph: 4.82, fill: 502.0 }, 'Pass', 'released', '']
  ].forEach(([sku, line, n, r, micro, status, note]) => {
    const lot = lotCode(line, -1, n);
    const f = S.fg.find(x => x.lot === lot);
    S.batches.push({ lot, sku, line, cases: f.cases, made: f.made, r, micro, status, note, dev: null });
  });

  [
    ['SO-8838', 0, [['SW500P', 1200]], -1, 'dispatched'],
    ['SO-8841', 0, [['CL300P', 2400], ['SW500P', 800]], 0, 'new'],
    ['SO-8842', 1, [['LM330C', 3000], ['OR330C', 1500]], 0, 'new'],
    ['SO-8843', 2, [['JJ250G', 1200], ['CL300P', 1000]], 1, 'new'],
    ['SO-8844', 3, [['MG200T', 3600]], 1, 'new'],
    ['SO-8845', 4, [['CL300P', 3000], ['LM330C', 2000]], 2, 'new']
  ].forEach(([id, d, ls, off, status]) =>
    S.orders.push({
      id,
      to: DIST[d][0],
      city: DIST[d][1],
      lines: ls.map(([sku, cases]) => ({ sku, cases })),
      due: addD(day0, off).getTime(),
      status,
      alloc: [],
      short: [],
      dn: '',
      src: 'Distributor app'
    })
  );

  {
    const o = S.orders[0];
    const sw = S.fg.find(f => f.sku === 'SW500P' && f.ships.length);
    o.alloc = [{ sku: 'SW500P', lot: sw.lot, cases: 1200 }];
    o.dn = sw.ships.at(-1).dn;
    S.invoices.push({
      id: 'INV/26-27/1840',
      so: o.id,
      to: o.to,
      city: o.city,
      date: sw.ships.at(-1).date,
      lines: [{ sku: 'SW500P', cases: 1200 }],
      ewb: 'EWB-0839',
      dn: o.dn,
      veh: 'Truck T-03',
      today: false
    });
  }

  [
    ['PO-4458', 'CNE', 600000, -20 * 60, 'received'],
    ['PO-4462', 'SUG', 30000, 25, 'transit'],
    ['PO-4465', 'PF3', 250000, 190, 'transit'],
    ['PO-4466', 'CO2', 12000, 20 * 60, 'sent'],
    ['PO-4469', 'ORC', 400, 2 * 1440, 'sent']
  ].forEach(([id, code, qty, m, status]) =>
    S.pos.push({
      id,
      code,
      qty,
      eta: T0 + m * 6e4,
      status,
      recv: status === 'received' ? qty : 0,
      lot: status === 'received' ? S.lot[code] : '',
      made: T0 - 3 * DAY
    })
  );

  [
    ['MT-2291', 'A-203', 'Seamer jam', -6.2 * 24, 38, 'S. Khan'],
    ['MT-2294', 'A-102', 'Capper chuck fault', -5.1 * 24, 22, 'R. Patil'],
    ['MT-2298', 'A-402', 'Crowner jam', -3.8 * 24, 46, 'A. Dsouza'],
    ['MT-2301', 'A-301', 'UHT temperature trip', -2.6 * 24, 64, 'M. Iyer'],
    ['MT-2305', 'A-903', 'Compressor high temperature', -1.4 * 24, 31, 'S. Khan'],
    ['MT-2307', 'A-303', 'Straw applicator misfeed', -0.7 * 24, 18, 'R. Patil']
  ].forEach(([id, a, reason, h, mins, tech]) => {
    const o = T0 + h * 36e5;
    S.tickets.push({
      id,
      asset: a,
      line: ASSET(a)[1],
      type: 'Breakdown',
      reason,
      opened: o,
      closed: o + mins * 6e4,
      mins,
      tech,
      status: 'closed'
    });
  });

  S.tickets.push({ id: 'MT-2309', asset: 'A-903', line: 'UT', type: 'Inspection', reason: 'Oil analysis after high-temperature trip', opened: T0 - 50 * 6e4, tech: 'M. Iyer', status: 'progress' });
  S.tickets.push({ id: 'MT-2310', asset: 'A-402', line: 'L4', type: 'Preventive', reason: PMTASK['A-402'], opened: T0 + 20 * 36e5, tech: '', status: 'planned' });
  S.tickets.push({ id: 'MT-2311', asset: 'A-203', line: 'L2', type: 'Preventive', reason: PMTASK['A-203'], opened: T0 + 46 * 36e5, tech: '', status: 'planned' });

  S.devs.push({
    id: 'DV-0409',
    lot: lotCode('L1', -11, '01'),
    title: 'Best-before misprint on 40 cases',
    owner: 'QA, P. Nair',
    opened: addD(day0, -11).getTime(),
    due: addD(day0, -4).getTime(),
    status: 'closed',
    root: 'Date coder template not updated after changeover',
    capa: 'Coder check added to changeover checklist'
  });

  S.devs.push({
    id: 'DV-0410',
    lot: lotCode('L1', -6, '02'),
    title: 'Fill level low on filler head 14',
    owner: 'Production, K. Rao',
    opened: addD(day0, -6).getTime(),
    due: addD(day0, 1).getTime(),
    status: 'investigating',
    root: 'Worn valve seal suspected',
    capa: 'Seal replaced; monitor 5 days'
  });

  S.empties = {
    'Sahyadri Traders': { out: 14200, ret: 9800, rate: 94, brk: 1.1 },
    'Vidarbha Beverages Depot': { out: 12600, ret: 8300, rate: 89, brk: 1.6 },
    'Deccan FMCG Partners': { out: 8800, ret: 6100, rate: 95, brk: 0.9 },
    'Konkan Cool Drinks Agency': { out: 5600, ret: 3400, rate: 86, brk: 2.2 }
  };

  S.tanks = [
    { id: 'ST-01', n: 'Cola syrup', skus: ['CL300P'], lvl: 12400, cap: 20000, col: '#6b3417', ratio: .2, st: 'ok' },
    { id: 'ST-02', n: 'Lemon syrup', skus: ['LM330C'], lvl: 9600, cap: 20000, col: '#d9cf4a', ratio: .2, st: 'ok' },
    { id: 'ST-03', n: 'Orange syrup', skus: ['OR330C'], lvl: 7400, cap: 20000, col: '#ff8a1f', ratio: .2, st: 'ok' },
    { id: 'ST-04', n: 'Mango blend', skus: ['MG200T'], lvl: 9720, cap: 12000, col: '#ffb400', ratio: 1, st: 'ok' },
    { id: 'ST-05', n: 'Jaljeera base', skus: ['JJ250G'], lvl: 6100, cap: 10000, col: '#8a6a35', ratio: .25, st: 'ok' }
  ];

  Object.keys(SKUS).forEach(k => {
    const r = RECIPES[SKUS[k].rec];
    const ml = SKUS[k].ml;
    S.spc[k] = Array.from({ length: 24 }, (_, i) => ({
      t: T0 - (24 - i) * 36e5,
      brix: +(r.brix + sg3() * (r.brix ? .09 : .02) + (r.brix ? 0 : .04)).toFixed(2),
      co2: r.co2 ? +(r.co2 + sg3() * .1).toFixed(2) : null,
      fill: +(ml * 1.006 + sg3() * ml * .004).toFixed(1)
    }));
  });
  S.spc.CL300P[17].brix = 10.96;
})(window.BW = window.BW || {});
