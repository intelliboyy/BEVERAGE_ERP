(function (BW) {
  'use strict';

  const { $, esc, fmt, ST, chip } = BW.utils;
  const { now, addD, day0, dY } = BW.clock;
  const { SKUS, INV } = BW.data;
  const { S } = BW.state;
  const { ledger, openPO } = BW.schedule;

  function renderTanks() {
    const L = ledger();
    const list = [
      ...S.tanks.map(k => [k.id, k.n, k.lvl / k.cap * 100, k.cap, 'L', k.col, k.st === 'batch' ? 'Batching' : '']),
      ['TW-1', 'Treated water', 72 + 4 * Math.sin(now() / 36e5), 250000, 'L', '#5aa0ff', ''],
      ['CO₂', 'Bulk CO₂', L.CO2.on / 20000 * 100, 20000, 'kg', '#9ba4b3', '']
    ];
    $('#tanks').innerHTML = list
      .map(t => {
        const lv = Math.max(0, Math.min(100, t[2]));
        return `<div class="tank"><div class="tk"><span style="height:${lv}%;background:${t[5]}"></span>${t[6] ? `<em>${t[6]}</em>` : ''}</div><b>${t[0]}</b><span>${t[1]}</span><small>${Math.round(lv)}%, ${fmt(lv / 100 * t[3])} ${t[4]}</small></div>`;
      })
      .join('');
  }

  function renderInv() {
    renderTanks();
    $('#iFilt').innerHTML = [
      ['all', 'All materials'],
      ['raw', 'Raw materials'],
      ['pack', 'Packaging'],
      ['low', 'Below reorder'],
      ['fg', 'Finished goods']
    ]
      .map(([k, n]) => `<button class="pill" data-act="filt" data-v="${k}" aria-pressed="${S.sel.filt === k}">${n}</button>`)
      .join('');
    renderInvT();
  }

  function renderInvT() {
    const L = ledger();
    const f = S.sel.filt;
    const q = $('#iS').value.trim().toLowerCase();

    if (f === 'fg') {
      const rows = S.fg
        .filter(x => !q || (x.lot + ' ' + SKUS[x.sku].n).toLowerCase().includes(q))
        .sort((a, b) => a.sku.localeCompare(b.sku) || a.made - b.made);
      $('#iT').innerHTML =
        `<thead><tr><th>Product</th><th>Lot</th><th class="n">Free cases</th><th class="n">Allocated</th><th>Status</th><th>Best before</th><th>Location</th></tr></thead>` +
        `<tbody>${rows.map(x => `<tr><td>${esc(SKUS[x.sku].n)}</td><td><b>${x.lot}</b></td><td class="n">${fmt(x.cases)}</td><td class="n">${fmt(x.alloc)}</td><td>${chip(x.status)}</td><td>${dY(addD(x.made, SKUS[x.sku].life))}</td><td>${x.bay}</td></tr>`).join('')}</tbody>`;
      return;
    }

    const rows = Object.entries(INV).filter(([c, v]) =>
      v[1] !== 'Utility' &&
      (f === 'all' || (f === 'raw' && v[1] === 'Raw') || (f === 'pack' && v[1] === 'Pack') || (f === 'low' && L[c].on < v[4])) &&
      (!q || (v[0] + ' ' + S.lot[c] + ' ' + v[8]).toLowerCase().includes(q))
    );

    $('#iT').innerHTML =
      `<thead><tr><th>Item</th><th>Latest lot</th><th class="n">On hand</th><th class="n">Reserved</th><th class="n">Free</th><th class="n">Reorder at</th><th>Expiry</th><th>Supply</th></tr></thead>` +
      `<tbody>${rows.map(([c, v]) => {
        const x = L[c];
        const low = x.on < v[4];
        const po = openPO(c);
        return `<tr id="inv-${c}"><td><b>${esc(v[0])}</b><span class="code">${esc(v[5])}, ${esc(v[8])}</span></td><td>${S.lot[c]}</td><td class="n">${fmt(x.on)} ${v[3]}</td><td class="n">${fmt(x.res)}</td><td class="n${x.av < 0 ? ' neg' : ''}">${fmt(x.av)}</td><td class="n">${fmt(v[4])}</td><td>${v[7] ? dY(addD(day0, v[7])) : 'None'}</td><td>${po ? `<span class="chip info">${po.id}, ${ST[po.status][0].toLowerCase()}</span>` : low ? `<button class="btn sm" data-act="po" data-v="${c}">Raise PO</button>` : '<span class="chip ok">Stocked</span>'}</td></tr>`;
      }).join('') || '<tr><td colspan="8" class="sub">No items match.</td></tr>'}</tbody>`;
  }

  BW.views = BW.views || {};
  BW.views.inventory = { renderTanks, renderInv, renderInvT };
})(window.BW = window.BW || {});
