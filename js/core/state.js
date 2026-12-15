(function (BW) {
  'use strict';

  const { now, ws, addD, ymd } = BW.clock;
  const { SPARES } = BW.data;

  const S = {
    ver: 0,
    down: {},
    lost: {},
    lostBase: { L1: .3, L2: .15, L3: .5, L4: .6 },
    extra: { L1: [], L2: [], L3: [], L4: [] },
    stock: {},
    lot: {},
    pos: [],
    shortWO: [],
    batches: [],
    fg: [],
    orders: [],
    tickets: [],
    devs: [],
    samples: [],
    spc: {},
    feed: [],
    invoices: [],
    empties: {},
    tanks: [],
    check: {},
    notes: {},
    spares: SPARES.map(s => [...s]),
    rand: true,
    flStop: false,
    sel: {
      wo: null,
      sku: 'CL300P',
      batch: null,
      filt: 'all',
      lot: null,
      line: null,
      spcSku: 'CL300P',
      spcPar: 'brix',
      floor: 'L4',
      grn: null,
      inv: null
    },
    tab: { planning: 'schedule', sales: 'orders' }
  };

  const ids = {
    dn: 5101,
    so: 8846,
    po: 4471,
    tk: 2312,
    dv: 411,
    inv: 1841,
    sy: 412
  };

  function feed(kind, text, lvl = 'info', t = now()) {
    S.feed.push({ t, kind, text, lvl });
    S.feed.sort((a, b) => b.t - a.t);
    if (S.feed.length > 150) S.feed.length = 150;
  }

  const lotCode = (line, off, n) => `${line}-${ymd(addD(ws, off))}-${n}`;

  BW.state = { S, ids, feed, lotCode };
})(window.BW = window.BW || {});
