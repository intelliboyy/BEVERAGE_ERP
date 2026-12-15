(function (BW) {
  'use strict';

  const { $, esc, fmt, dec, inr, cr, K } = BW.utils;
  const { now, addD, tday } = BW.clock;
  const { LN, SKUS, RECIPES, PACKS, INV, MTD, VAR, DRV, OEE13 } = BW.data;
  const { S } = BW.state;
  const { plantOEE, util } = BW.schedule;

  function stdCost(k) {
    const s = SKUS[k];
    const r = RECIPES[s.rec];
    const lpc = s.pack * s.ml / 1000;
    return (
      r.items.reduce((a, [c, q]) => a + q * INV[c][9], 0) / 1000 * lpc +
      PACKS[s.pk].reduce((a, [c, q]) => a + q * INV[c][9], 0) +
      LN(s.line).conv
    );
  }

  const todayCases = k =>
    S.invoices
      .filter(i => i.today)
      .reduce((a, i) => a + i.lines.filter(l => l.sku === k).reduce((x, l) => x + l.cases, 0), 0);

  function renderExec() {
    const mo = new Date(now()).toLocaleDateString('en-GB', { month: 'long' });
    const rows = Object.keys(SKUS).map(k => {
      const s = SKUS[k];
      const c = MTD[k] + todayCases(k);
      const std = stdCost(k);
      const act = std * (1 + VAR[k] / 100);
      return { k, s, c, rev: c * s.price, std, act, imp: c * (act - std) };
    });

    const rev = rows.reduce((a, r) => a + r.rev, 0);
    const stdT = rows.reduce((a, r) => a + r.c * r.std, 0);
    const actT = rows.reduce((a, r) => a + r.c * r.act, 0);
    const gm = 1 - actT / rev;
    const gs = 1 - stdT / rev;
    const top = [...rows].sort((a, b) => b.imp - a.imp);
    const cs = rows.reduce((a, r) => a + r.c, 0);

    $('#exHead').textContent = `${mo} gross margin is ${dec(gm * 100, 1)}%, ${dec((gs - gm) * 100, 1)} points under standard`;
    $('#exSub').textContent = `Most of the gap comes from ${DRV[top[0].k]} and ${DRV[top[1].k]} prices. Month to date, updated live as trucks dispatch.`;
    $('#exK').innerHTML = K([
      ['Net revenue, month to date', cr(rev), `${fmt(cs)} cases sold`],
      ['Gross margin', dec(gm * 100, 1) + '%', `standard ${dec(gs * 100, 1)}%`],
      ['Cost above standard', cr(actT - stdT), 'month to date'],
      ['On time in full, 30 days', '96.4%', 'target 95%']
    ]);

    const days = [...OEE13, Math.round(plantOEE() * 100)];
    $('#exOee').innerHTML =
      days
        .map((v, i) => {
          const h = Math.max(4, (v - 60) / 35 * 100);
          return `<div class="c${i === 13 ? ' t' : ''}" style="--h:${h}%"><div style="height:${h}%"></div><em>${v}</em><span>${i === 13 ? 'Now' : addD(tday(), i - 13).getDate()}</span></div>`;
        })
        .join('') + `<div class="tl" style="bottom:${(78 - 60) / 35 * 100}%"></div>`;

    const mx = Math.max(...rows.map(r => r.c));
    $('#exMix').innerHTML = [...rows]
      .sort((a, b) => b.c - a.c)
      .map(r => `<div class="br"><span>${esc(r.s.n)}</span><span class="bt"><span style="width:${r.c / mx * 100}%;background:${LN(r.s.line).c}"></span></span><b>${fmt(r.c)}</b></div>`)
      .join('');

    $('#exVar').innerHTML =
      `<thead><tr><th>Product</th><th class="n">Cases</th><th class="n">Standard</th><th class="n">Actual</th><th class="n">Variance</th><th class="n">Impact</th><th>Main driver</th></tr></thead>` +
      `<tbody>${top.map(r => `<tr><td>${esc(r.s.n)}</td><td class="n">${fmt(r.c)}</td><td class="n">${inr(r.std)}</td><td class="n">${inr(r.act)}</td><td class="n${VAR[r.k] > 2 ? ' neg' : ''}">${VAR[r.k] > 0 ? '+' : ''}${dec(VAR[r.k], 1)}%</td><td class="n">${r.imp < 0 ? '−' : ''}${inr(Math.abs(r.imp))}</td><td>${DRV[r.k]}</td></tr>`).join('')}</tbody>`;

    const u = util();
    $('#exUtil').innerHTML = K([
      ['Water', u.lit ? dec(u.ratio, 2) + ' L per L' : '–', 'target 1.70'],
      ['Energy', u.lit ? dec(u.kwhP, 0) + ' kWh' : '–', 'target 45 kWh'],
      ['CO₂', u.lit ? dec(u.co2P, 1) + ' kg' : '–', 'target 7.2 kg'],
      ['Effluent', u.lit ? dec(u.effP, 2) + ' m³' : '–', 'target 1.00 m³']
    ]);

    const out = Object.values(S.empties).reduce((a, e) => a + e.out, 0);
    $('#exWc').innerHTML = K([
      ['Raw material cover', '18 days', 'target 15'],
      ['Finished goods cover', '9 days', 'target 10'],
      ['Debtor days', '21', 'target 25'],
      ['Bottle deposits held', inr(out * 4), `${fmt(out)} bottles in trade at ₹4`]
    ]);
  }

  BW.views = BW.views || {};
  BW.views.executive = { stdCost, todayCases, renderExec };
})(window.BW = window.BW || {});
