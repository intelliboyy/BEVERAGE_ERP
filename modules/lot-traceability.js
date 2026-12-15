(function (BW) {
  'use strict';

  const { $, esc, fmt, ST, chip, toast } = BW.utils;
  const { addD, ymd, dS, dY } = BW.clock;
  const { LN, SKUS, RECIPES, PACKS, INV } = BW.data;
  const { S, feed } = BW.state;

  function blockLot(lot) {
    const f = S.fg.find(x => x.lot === lot);
    if (!f) return;
    f.status = 'blocked';
    feed('qc', `${lot} blocked for mock recall: ${fmt(f.cases + f.alloc)} cases held in the warehouse`, 'bad');
    toast(`${lot} blocked`);
  }

  function copyList(lot) {
    const f = S.fg.find(x => x.lot === lot);
    const txt =
      `Recall notice, lot ${f.lot} (${SKUS[f.sku].n})\n` +
      f.ships.map(x => `${x.to}: ${x.cases} cases, ${x.dn}, ${dS(new Date(x.date))}`).join('\n');
    navigator.clipboard
      .writeText(txt)
      .then(() => toast('Distributor list copied'), () => toast('Copy was blocked here. Select the list on screen instead.'));
  }

  function renderTrace() {
    if (!S.sel.lot) S.sel.lot = S.fg[0].lot;
    $('#tLot').value = S.sel.lot;
    $('#tChips').innerHTML = S.fg
      .map(f => `<button class="pill" data-act="lot" data-v="${f.lot}" aria-pressed="${f.lot === S.sel.lot}">${f.lot}</button>`)
      .join('');
    traceOut();
  }

  function traceOut() {
    const f = S.fg.find(x => x.lot.toLowerCase() === S.sel.lot.toLowerCase());
    if (!f) {
      $('#tOut').innerHTML = '<p class="sub" style="margin-top:20px">No finished lot has that code. Pick one of the lots above.</p>';
      return;
    }

    const s = SKUS[f.sku];
    const r = RECIPES[s.rec];
    const l = LN(f.line);
    const b = S.batches.find(x => x.lot === f.lot);

    const ins = [
      [`Syrup batch SY-${ymd(f.made)}-${f.line.slice(1)}`, `Blended ${dS(f.made)}, released by QA`],
      ...r.items.map(([c]) =>
        c === 'WTR'
          ? ['Treated water', `Log WT-${ymd(f.made)}, chlorine and TDS in limit`]
          : [INV[c][0], `Lot ${INV[c][6]}, ${INV[c][8]}`]
      ),
      ...PACKS[s.pk].map(([c]) => [INV[c][0], `Lot ${INV[c][6]}, ${INV[c][8]}`])
    ];

    const shipped = f.ships.reduce((a, x) => a + x.cases, 0);
    const wh = f.cases + f.alloc;
    const dist = [...new Set(f.ships.map(x => x.to))];
    const outs = [
      ...f.ships.map(x => [x.to, `${fmt(x.cases)} cases on ${x.dn}, ${dS(new Date(x.date))}`]),
      ...(f.alloc ? [['Allocated, still in our warehouse', `${fmt(f.alloc)} cases picked for open orders`]] : []),
      ...(f.cases ? [['Free stock in our warehouse', `${fmt(f.cases)} cases, ${f.bay}`]] : [])
    ];

    $('#tOut').innerHTML =
      `<div class="tr3"><div><h3>Made from</h3><ul class="tl" style="--c:${l.c}">${ins.map(([a, b]) => `<li><b>${esc(a)}</b><span>${esc(b)}</span></li>`).join('')}</ul></div>` +
      `<div class="lotc"><span>Finished lot</span><b>${f.lot}</b><span>${esc(s.n)}</span><span>${l.name}, made ${dY(f.made)}</span><span>Best before ${dY(addD(f.made, s.life))}</span>${chip(f.status)}${b ? `<button class="lnk" data-act="qb" data-v="${f.lot}">QC record: ${ST[b.status][0]}</button>` : ''}</div>` +
      `<div><h3>Went to</h3><ul class="tl" style="--c:${l.c}">${outs.map(([a, b]) => `<li><b>${esc(a)}</b><span>${esc(b)}</span></li>`).join('')}</ul></div></div>` +
      `<div id="recall"><h2>Mock recall</h2><div class="kpis"><div><span>Cases produced</span><b>${fmt(shipped + wh)}</b></div><div><span>Still in our warehouse</span><b>${fmt(wh)}</b></div><div><span>Shipped</span><b>${fmt(shipped)}</b><small>${dist.length} distributor${dist.length === 1 ? '' : 's'} to notify</small></div><div><span>Status</span><b>${ST[f.status][0]}</b></div></div>` +
      `<div class="acts">${f.status === 'blocked' ? '<span class="chip bad">Lot blocked in the warehouse</span>' : `<button class="btn pri" data-act="block" data-v="${f.lot}">Block lot in warehouse</button>`}<button class="btn" id="cpBtn" data-act="copy" data-v="${f.lot}"${dist.length ? '' : ' disabled'}>Copy distributor list</button></div></div>`;
  }

  BW.views = BW.views || {};
  BW.views.traceability = { blockLot, copyList, renderTrace, traceOut };
})(window.BW = window.BW || {});
