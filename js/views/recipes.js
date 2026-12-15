(function (BW) {
  'use strict';

  const { $, esc, fmt, dec, inr, chip, K } = BW.utils;
  const { LN, SKUS, RECIPES, PACKS, INV } = BW.data;
  const { S } = BW.state;
  const { ledger } = BW.schedule;

  function renderRecipe() {
    const sku = S.sel.sku;
    const s = SKUS[sku];
    const r = RECIPES[s.rec];
    const Lt = Math.max(0, +$('#rL').value || 0);
    const k = Lt / 1000;
    const cases = Lt * 1000 / (s.ml * s.pack);
    const L = ledger();
    const lpc = s.pack * s.ml / 1000;

    $('#rSkus').innerHTML = Object.entries(SKUS)
      .map(([c, v]) => `<button class="pill" data-act="sku" data-v="${c}" aria-pressed="${c === sku}">${esc(v.n)}</button>`)
      .join('');

    $('#rTg').innerHTML = [
      ['Brix', r.brix ? dec(r.brix, 1) + ' °Bx' : '0 °Bx'],
      ['CO₂', r.co2 ? dec(r.co2, 1) + ' vol' : 'Still'],
      ['pH', dec(r.ph, 1)],
      ['This batch fills', fmt(Math.floor(cases)) + ' cases']
    ]
      .map(([a, b]) => `<div><span>${a}</span><b>${b}</b></div>`)
      .join('');

    $('#rSteps').innerHTML = r.steps.map(x => `<div class="step">${x}</div>`).join('');

    $('#rLiq').innerHTML =
      `<thead><tr><th>Ingredient</th><th class="n">Per 1,000 L</th><th class="n">This batch</th><th class="n">Free stock</th></tr></thead>` +
      `<tbody>${r.items.map(([c, q]) => {
        const v = INV[c];
        const n = q * k;
        const av = L[c].av;
        return `<tr><td>${esc(v[0])}<span class="code">${c === 'WTR' ? 'From water treatment' : 'Lot ' + S.lot[c]}</span></td><td class="n">${dec(q, q < 10 ? 2 : 0)} ${v[3]}</td><td class="n">${dec(n, n < 100 ? 1 : 0)} ${v[3]}</td><td class="n${c !== 'WTR' && av < n ? ' neg' : ''}">${c === 'WTR' ? 'Plant supply' : fmt(av) + ' ' + v[3]}</td></tr>`;
      }).join('')}</tbody>`;

    $('#rPk').innerHTML =
      `<thead><tr><th>Component</th><th class="n">Per case</th><th class="n">This batch</th><th class="n">Free stock</th></tr></thead>` +
      `<tbody>${PACKS[s.pk].map(([c, q]) => {
        const v = INV[c];
        const n = q * Math.floor(cases);
        const av = L[c].av;
        return `<tr><td>${esc(v[0])}<span class="code">Lot ${S.lot[c]}</span></td><td class="n">${q < 1 ? dec(q, 3) : fmt(q)} ${v[3]}</td><td class="n">${fmt(n)} ${v[3]}</td><td class="n${av < n ? ' neg' : ''}">${fmt(av)} ${v[3]}</td></tr>`;
      }).join('')}${s.pk === 'glass' ? '<tr><td colspan="4" class="note">Returnable bottles come from the float and are not costed per case.</td></tr>' : ''}</tbody>`;

    const liq = r.items.reduce((a, [c, q]) => a + q * INV[c][9], 0) / 1000 * lpc;
    const pk = PACKS[s.pk].reduce((a, [c, q]) => a + q * INV[c][9], 0);
    const conv = LN(s.line).conv;
    const tot = liq + pk + conv;

    $('#rCost').innerHTML = K([
      ['Liquid', inr(liq), 'per case'],
      ['Packaging', inr(pk), 'per case'],
      ['Conversion', inr(conv), 'labour, energy, overhead'],
      ['Margin at list price', Math.round((1 - tot / s.price) * 100) + '%', `list ${inr(s.price)} a case`]
    ]);

    const q = c => (r.items.find(x => x[0] === c) || [0, 0])[1];
    const add = q('SUG') / 10;
    const sug = add + q('MPP') * .14 / 10;
    const na = q('BKS') * .38 * 100 + q('SBZ') * .16 * 100 + q('MIN') * .2 * 100;

    $('#rNut').innerHTML = K([
      ['Energy', fmt(sug * 4) + ' kcal'],
      ['Total sugars', dec(sug, 1) + ' g'],
      ['Added sugar', dec(add, 1) + ' g'],
      ['Sodium', fmt(na) + ' mg']
    ]);

    $('#rReg').innerHTML = [
      ['HSN code', s.hsn],
      ['GST', s.gst + '%'],
      ['Shelf life', Math.round(s.life / 30) + ' months'],
      ['Pack', `${s.pack} × ${s.ml} ml`],
      ['Line', LN(s.line).name]
    ]
      .map(([a, b]) => `<div><dt>${a}</dt><dd>${b}</dd></div>`)
      .join('');

    $('#rVer').innerHTML = r.ver
      .map(([v, st, n]) => `<li><b>${v}</b>${chip(st.startsWith('Current') ? 'released' : 'done').replace(/>[^<]+</, '>' + st + '<')} <span class="code">${esc(n)}</span></li>`)
      .join('');
  }

  BW.views = BW.views || {};
  BW.views.recipes = { renderRecipe };
})(window.BW = window.BW || {});
