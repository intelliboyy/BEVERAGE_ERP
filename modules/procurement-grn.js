(function (BW) {
  'use strict';

  const { $, esc, fmt, dec, inr, cr, chip, K } = BW.utils;
  const { hmMs, dayDiff, whenMs } = BW.clock;
  const { INV, IQC, SUPS } = BW.data;
  const { S } = BW.state;
  const { inSpec } = BW.sim;

  function renderProcure() {
    const open = S.pos.filter(p => !['received', 'rejected'].includes(p.status));
    const val = open.reduce((a, p) => a + p.qty * INV[p.code][9], 0);
    const inb = S.pos
      .filter(p => ['transit', 'gate'].includes(p.status) || (p.got && dayDiff(p.got) === 0))
      .sort((a, b) => (a.got || a.eta) - (b.got || b.eta));
    const gate = S.pos.filter(p => p.status === 'gate').length;

    $('#pK').innerHTML = K([
      ['Open purchase orders', cr(val), open.length + ' orders'],
      ['Trucks today', fmt(inb.length), 'in transit, at the gate or received'],
      ['At the gate now', fmt(gate), gate ? 'goods receipt pending' : 'gate is clear'],
      ['Supplier on time, 90 days', '93.1%', 'target 95%']
    ]);

    $('#inb').innerHTML =
      inb
        .map(p => {
          const v = INV[p.code];
          return `<li><time>${hmMs(p.got || p.eta)}</time><div><b>${p.id} · ${esc(v[0])}</b><span style="display:block">${fmt(p.qty)} ${v[3]} from ${esc(v[8])}${p.status === 'transit' ? ', expected ' + whenMs(p.eta) : p.status === 'received' ? ', lot ' + p.lot : ''}</span></div><div>${p.status === 'gate' ? `<button class="btn sm pri" data-act="grn" data-v="${p.id}">Record receipt</button>` : chip(p.status)}</div></li>`;
        })
        .join('') || '<li><span>No trucks expected today.</span></li>';

    $('#poT').innerHTML =
      `<thead><tr><th>Order</th><th>Material</th><th class="n">Quantity</th><th class="n">Value</th><th>Supplier</th><th>Expected</th><th>Status</th><th></th></tr></thead>` +
      `<tbody>${[...S.pos]
        .sort((a, b) => b.id.localeCompare(a.id))
        .map(p => {
          const v = INV[p.code];
          return `<tr id="po-${p.id}"><td><b>${p.id}</b></td><td>${esc(v[0])}</td><td class="n">${fmt(p.qty)} ${v[3]}</td><td class="n">${inr(p.qty * v[9])}</td><td>${esc(v[8])}</td><td>${p.status === 'received' ? 'Lot ' + p.lot : whenMs(p.eta)}</td><td>${chip(p.status)}</td><td>${p.status === 'sent' ? `<button class="btn sm" data-act="ship" data-v="${p.id}">Mark shipped</button>` : p.status === 'gate' ? `<button class="btn sm pri" data-act="grn" data-v="${p.id}">Record receipt</button>` : ''}</td></tr>`;
        })
        .join('')}</tbody>`;

    $('#supT').innerHTML =
      `<thead><tr><th>Supplier</th><th>Supplies</th><th class="n">On time</th><th class="n">Rejected</th><th class="n">Price vs contract</th><th>Rating</th></tr></thead>` +
      `<tbody>${SUPS.map(s => `<tr><td><b>${s[0]}</b></td><td>${s[1]}</td><td class="n${s[2] < 90 ? ' neg' : ''}">${s[2]}%</td><td class="n">${dec(s[3], 1)}%</td><td class="n${s[4] > 2 ? ' neg' : ''}">${s[4] > 0 ? '+' : ''}${dec(s[4], 1)}%</td><td><span class="chip ${s[5] === 'A' ? 'ok' : 'warn'}">${s[5]}</span></td></tr>`).join('')}</tbody>`;
  }

  function openGrn(id) {
    const p = S.pos.find(x => x.id === id);
    if (!p || p.status === 'received') return;
    S.sel.grn = id;
    const v = INV[p.code];
    const cs = IQC[p.code] || IQC._;
    $('#grnH').textContent = `Goods receipt for ${p.id}`;
    $('#grnS').textContent = `${v[0]} from ${v[8]}. Ordered ${fmt(p.qty)} ${v[3]}.`;
    $('#grnQ').value = p.qty;
    $('#grnC').innerHTML = cs
      .map(([n, u, lo, hi, def], i) =>
        lo == null
          ? `<label class="ck"><span class="cn">${n}</span><select id="g-${i}"><option${def === 'Pass' ? ' selected' : ''}>Pass</option><option>Fail</option></select><span class="cs">Must pass</span><span class="cr" id="gr-${i}"></span></label>`
          : `<label class="ck"><span class="cn">${n}</span><input id="g-${i}" type="number" step="0.01" value="${def}" inputmode="decimal"><span class="cs">${lo} to ${hi} ${u}</span><span class="cr" id="gr-${i}"></span></label>`
      )
      .join('');
    grnEval();
    if (!$('#dlgGrn').open) $('#dlgGrn').showModal();
  }

  function grnEval() {
    const p = S.pos.find(x => x.id === S.sel.grn);
    const cs = IQC[p.code] || IQC._;
    let ok = true;
    cs.forEach(([, , lo, hi], i) => {
      const el = $('#g-' + i);
      const pass = lo == null ? el.value === 'Pass' : inSpec(parseFloat(el.value), lo, hi);
      ok = ok && pass;
      $('#gr-' + i).innerHTML = pass ? '<span class="chip ok">Pass</span>' : '<span class="chip bad">Fail</span>';
    });
    ok = ok && +$('#grnQ').value > 0;
    $('#grnOk').disabled = !ok;
    $('#grnMsg').textContent = ok
      ? 'All checks pass. Accepting posts the stock and creates a new lot.'
      : 'A failed check blocks acceptance. Reject the load or re-test.';
    return ok;
  }

  BW.views = BW.views || {};
  BW.views.procurement = { renderProcure, openGrn, grnEval };
})(window.BW = window.BW || {});
