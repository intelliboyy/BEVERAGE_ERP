(function (BW) {
  'use strict';

  const { $, esc, fmt, dec, chip } = BW.utils;
  const { now, addD, tday, dS, ymd, T, at, hm, when, shiftOf, dueTxt } = BW.clock;
  const { LINES, LN, SKUS, INV, MPS3, CIPTXT, LOAD7, PA, PF, CAP, MX } = BW.data;
  const { S } = BW.state;
  const { sched, made, endOf, stat, reqFor, ledger, tabs, openPO } = BW.schedule;

  const SPAN = 36;
  let gScr = false;
  let woP = null;

  function renderPlanning() {
    const tb = S.tab.planning;
    tabs('#plTabs', 'planning', [
      ['schedule', 'Schedule'],
      ['mrp', 'Material plan (MRP)'],
      ['capacity', 'Capacity and forecast']
    ]);
    ['schedule', 'mrp', 'capacity'].forEach(k => ($('#pl-' + k).hidden = k !== tb));
    if (tb === 'schedule') renderProd();
    else if (tb === 'mrp') renderMrp();
    else {
      renderFc();
      renderLoad();
    }
  }

  function renderGantt() {
    const t = T();
    const bl = sched();
    const sh = `<div class="gsh"><span></span><div>${[[0, 8, 'A'], [8, 16, 'B'], [16, 24, 'C'], [24, 32, 'A'], [32, 36, 'B']]
      .map(([a, b, s]) => `<span style="left:${a / SPAN * 100}%;width:${(b - a) / SPAN * 100}%">Shift ${s}${a % 24 === 0 ? ', ' + dS(at(a)) : ''}</span>`)
      .join('')}</div></div>`;
    const ax = `<div class="gax"><span></span>${Array.from({ length: 18 }, (_, k) => `<span>${hm(k * 2)}</span>`).join('')}</div>`;
    const rows = LINES.map(l =>
      `<div class="grow"><div class="glab"><i style="background:${l.c}"></i>${l.short}</div><div class="gtr">` +
      bl
        .filter(b => b.line === l.id && b.start < SPAN)
        .map(b => {
          const st = stat(b, t);
          const txt = b.type === 'wo' ? `${SKUS[b.sku].s} · ${fmt(b.qty)}` : b.label;
          return `<button class="blk ${b.type} ${st}${S.sel.wo === b.id ? ' sel' : ''}" data-act="wo" data-v="${b.id}" style="left:${b.start / SPAN * 100}%;width:${Math.min(b.dur, SPAN - b.start) / SPAN * 100}%;--c:${l.c};--tc:${l.tc}" title="${esc(txt + ', ' + hm(b.start) + ' to ' + hm(b.start + b.dur))}">${esc(txt)}</button>`;
        })
        .join('') +
      `<span class="now" style="left:${t / SPAN * 100}%"></span></div></div>`
    ).join('');
    $('#gantt').innerHTML = sh + ax + rows;
  }

  function renderWo() {
    const t = T();
    const bl = sched();
    let b =
      bl.find(x => x.id === S.sel.wo) ||
      bl.find(x => x.type === 'wo' && ['running', 'down'].includes(stat(x, t))) ||
      bl.find(x => x.type === 'wo');
    S.sel.wo = b.id;
    const l = LN(b.line);

    if (b.type !== 'wo') {
      $('#woD').innerHTML =
        `<div class="dh"><div><h3>${esc(b.label)}</h3><p class="sub">${l.name} · ${when(b.start)} to ${when(b.start + b.dur)} · ${dec(b.dur, 1)} hours</p></div>${chip(stat(b, t) === 'running' ? b.type : stat(b, t))}</div>` +
        `<p>${CIPTXT[b.type]}</p>`;
      return;
    }

    const s = SKUS[b.sku];
    const st = stat(b, t);
    const m = made(b, t);
    const left = Math.max(0, b.qty - m);
    const req = reqFor(b.sku, left);
    const L = ledger();

    $('#woD').innerHTML =
      `<div class="dh"><div><h3>${b.id} · ${esc(s.n)}</h3><p class="sub">${l.name} · shift ${shiftOf(b.start)} start · batch lot ${b.line}-${ymd(at(b.start))}</p></div>${chip(st)}</div>` +
      `<dl class="facts"><div><dt>Planned</dt><dd>${fmt(b.qty)} cases</dd></div><div><dt>Packed</dt><dd>${fmt(m)} cases</dd></div><div><dt>Liquid</dt><dd>${fmt(b.qty * s.pack * s.ml / 1000)} L</dd></div><div><dt>Start</dt><dd>${when(b.start)}</dd></div><div><dt>End</dt><dd>${when(endOf(b))}</dd></div><div><dt>Run time</dt><dd>${dec(b.dur, 1)} hours</dd></div></dl>` +
      `<span class="pbar"><span style="width:${m / b.qty * 100}%;background:${l.c}"></span></span>` +
      `<h3 style="font-size:18px;margin-top:20px">${left > 0 ? `Materials still to issue for ${fmt(left)} cases` : 'All materials issued'}</h3>` +
      (left > 0
        ? `<div class="scroll"><table style="margin-top:8px"><thead><tr><th>Component</th><th class="n">To issue</th><th class="n">On hand</th></tr></thead><tbody>${Object.entries(req).map(([c, q]) => {
            const v = INV[c];
            return `<tr><td>${esc(v[0])}</td><td class="n">${fmt(q)} ${v[3]}</td><td class="n">${c === 'WTR' ? 'Plant supply' : fmt(L[c].on) + ' ' + v[3]}</td></tr>`;
          }).join('')}</tbody></table></div>`
        : '');
  }

  function renderWoT() {
    const t = T();
    $('#woT').innerHTML =
      `<thead><tr><th>Work order</th><th>Product</th><th>Line</th><th class="n">Cases</th><th>Start</th><th>End</th><th>Status</th></tr></thead>` +
      `<tbody>${sched()
        .filter(b => b.type === 'wo')
        .sort((a, b) => a.start - b.start)
        .map(b => `<tr data-act="wo" data-v="${b.id}" class="${S.sel.wo === b.id ? 'sel' : ''}"><td><b>${b.id}</b></td><td>${esc(SKUS[b.sku].n)}</td><td>${b.line}</td><td class="n">${fmt(b.qty)}</td><td>${when(b.start)}</td><td>${when(endOf(b))}</td><td>${chip(stat(b, t))}</td></tr>`)
        .join('')}</tbody>`;
  }

  function renderProd() {
    renderGantt();
    renderWo();
    renderWoT();
    if (!gScr) {
      gScr = true;
      const g = $('#gw');
      requestAnimationFrame(() => {
        g.scrollLeft = Math.max(0, 84 + (g.scrollWidth - 84) * T() / SPAN - g.clientWidth / 3);
      });
    }
  }

  $('#woSku').innerHTML = Object.entries(SKUS)
    .map(([c, v]) => `<option value="${c}">${esc(v.n)}</option>`)
    .join('');

  function woPlan() {
    const sku = $('#woSku').value;
    const q = Math.max(0, Math.round(+$('#woQty').value || 0));
    const s = SKUS[sku];
    const l = LN(s.line);
    const bl = sched().filter(b => b.line === l.id);
    const last = bl.at(-1);
    const lw = [...bl].reverse().find(b => b.type === 'wo');
    const co = last.type === 'wo' && lw.sku === sku ? 0 : 1;
    const start = last.start + last.dur + co;
    const dur = q * s.pack / (l.rated * .85);
    const req = reqFor(sku, q);
    const L = ledger();
    const short = [];

    const rows = Object.entries(req)
      .map(([c, n]) => {
        const v = INV[c];
        if (c === 'WTR') return `<tr><td>${esc(v[0])}</td><td class="n">${fmt(n)} L</td><td class="n">Plant supply</td><td><span class="chip ok">OK</span></td></tr>`;
        const av = L[c].av;
        const sh = n > av;
        const po = openPO(c);
        if (sh) short.push(c);
        return `<tr><td>${esc(v[0])}</td><td class="n">${fmt(n)} ${v[3]}</td><td class="n${av < 0 ? ' neg' : ''}">${fmt(av)} ${v[3]}</td><td>${sh ? (po ? `<span class="chip info">${po.id}</span>` : `<span class="chip bad">Short ${fmt(n - Math.max(av, 0))} ${v[3]}</span>`) : '<span class="chip ok">OK</span>'}</td></tr>`;
      })
      .join('');

    $('#woLine').innerHTML = `Runs on <b>${l.name}</b>${co ? ' after a 1-hour changeover' : ''}, ${when(start)} to ${when(start + dur)}, ${dec(dur, 1)} hours.`;
    $('#woChk').innerHTML = `<thead><tr><th>Component</th><th class="n">Needed</th><th class="n">Free stock</th><th>Check</th></tr></thead><tbody>${rows}</tbody>`;
    $('#woPo').hidden = !short.filter(c => !openPO(c)).length;
    $('#woMsg').textContent =
      q < 100
        ? 'Enter at least 100 cases.'
        : short.length
          ? `${short.length} component${short.length > 1 ? 's are' : ' is'} short. You can still release; the order stays flagged until stock arrives.`
          : 'Every component is covered by free stock.';
    woP = { sku, q, l, short };
  }

  function mrp() {
    const L = ledger();
    const g = {};
    Object.entries(MPS3).forEach(([k, q]) => {
      const r = reqFor(k, q);
      for (const c in r) g[c] = (g[c] || 0) + r[c];
    });
    return Object.keys(INV)
      .filter(c => INV[c][1] !== 'Utility')
      .map(c => {
        const v = INV[c];
        const gross = Math.max(0, L[c].res) + (g[c] || 0);
        const on = L[c].on;
        const oo = S.pos
          .filter(p => p.code === c && ['sent', 'transit', 'gate'].includes(p.status))
          .reduce((s, p) => s + p.qty, 0);
        const proj = on + oo - gross;
        const net = Math.max(0, v[4] * .5 - proj);
        const sug = net > 0 ? Math.ceil(net / v[11]) * v[11] : 0;
        const daily = gross / 3.5;
        const cover = daily > 0 ? (on + oo - v[4] * .5) / daily : 99;
        const by = addD(tday(), Math.floor(cover) - v[10]);
        return { c, v, gross, on, oo, proj, sug, cover, by, late: sug > 0 && by < tday() };
      })
      .sort((a, b) => (b.sug > 0) - (a.sug > 0) || a.cover - b.cover);
  }

  function renderMrp() {
    const m = mrp();
    const n = m.filter(x => x.sug > 0).length;
    const late = m.filter(x => x.late).length;
    $('#mrpHead').textContent = n
      ? `${n} material${n > 1 ? 's' : ''} need ordering${late ? `, ${late} already inside supplier lead time` : ''}`
      : 'Every material is covered for the next two days';
    $('#poAll').disabled = !n;
    $('#mrpT').innerHTML =
      `<thead><tr><th>Material</th><th class="n">Gross need</th><th class="n">On hand</th><th class="n">On order</th><th class="n">Projected</th><th class="n">Suggested</th><th>Order by</th><th></th></tr></thead>` +
      `<tbody>${m
        .map(x =>
          `<tr id="mrp-${x.c}"><td><b>${esc(x.v[0])}</b><span class="code">${esc(x.v[8])}, lead time ${x.v[10]} days</span></td>` +
          `<td class="n">${fmt(x.gross)} ${x.v[3]}</td><td class="n">${fmt(x.on)}</td><td class="n">${fmt(x.oo)}</td>` +
          `<td class="n${x.proj < x.v[4] * .5 ? ' neg' : ''}">${fmt(x.proj)}</td><td class="n">${x.sug ? fmt(x.sug) + ' ' + x.v[3] : ''}</td>` +
          `<td>${x.sug ? (x.late ? '<span class="chip bad">Late, expedite</span>' : dueTxt(x.by)) : '<span class="chip ok">Covered</span>'}</td>` +
          `<td>${x.sug ? `<button class="btn sm pri" data-act="mrppo" data-v="${x.c}">Create PO</button>` : ''}</td></tr>`
        )
        .join('')}</tbody>`;
    const mx = Math.max(...Object.values(MPS3));
    $('#mpsB').innerHTML = Object.entries(MPS3)
      .map(([k, q]) => `<div class="br"><span>${esc(SKUS[k].n)}</span><span class="bt"><span style="width:${q / mx * 100}%;background:${LN(SKUS[k].line).c}"></span></span><b>${fmt(q)} cases</b></div>`)
      .join('');
  }

  function renderFc() {
    const n0 = new Date(now());
    const m = [];
    for (let k = -11; k <= 6; k++) {
      const d = new Date(n0.getFullYear(), n0.getMonth() + k, 1);
      m.push({ d, f: k >= 0, v: k < 0 ? PA[d.getMonth()] : PF[d.getMonth()] });
    }
    const mn = d => d.toLocaleDateString('en-GB', { month: 'short' });
    const my = d => d.toLocaleDateString('en-GB', { month: 'short', year: 'numeric' });
    const A = m.filter(x => !x.f);
    const F = m.filter(x => x.f);
    const over = F.filter(x => x.v > CAP);

    if (over.length) {
      const p = over.map(x => Math.round((x.v - CAP) / CAP * 100));
      const lo = Math.min(...p);
      const hi = Math.max(...p);
      const ex = over.reduce((s, x) => s + x.v - CAP, 0);
      const sp = F.slice(0, F.indexOf(over[0])).filter(x => CAP - x.v > .1);
      const idle = sp.reduce((s, x) => s + CAP - x.v, 0);
      $('#fHead').textContent = `${mn(over[0].d)}${over.length > 1 ? '–' + mn(over.at(-1).d) : ''} ${over.at(-1).d.getFullYear()} demand runs ${lo === hi ? lo : lo + '–' + hi}% above plant capacity`;
      $('#fNote').textContent = sp.length
        ? `Pre-build about ${dec(ex, 2)} M cases ${sp.length > 1 ? `between ${mn(sp[0].d)} and ${mn(sp.at(-1).d)}` : 'in ' + mn(sp[0].d)}, when ${dec(idle, 2)} M cases of capacity sit idle. Cans keep 12 months, PET and cartons 6 to 9.`
        : `The peak needs ${dec(ex, 2)} M cases more than the plant can make. Plan a third shift on Line 2 or a co-packer.`;
    } else {
      $('#fHead').textContent = `Forecast demand stays within plant capacity through ${my(F.at(-1).d)}`;
      $('#fNote').textContent = 'No pre-build needed on the current forecast.';
    }

    $('#fgl').innerHTML =
      `<div style="grid-column:span ${A.length}">Actual, ${my(A[0].d)} to ${my(A.at(-1).d)}</div>` +
      `<div style="grid-column:span ${F.length}">Forecast, ${my(F[0].d)} to ${my(F.at(-1).d)}</div>`;

    $('#fc').innerHTML =
      m
        .map(x => `<div class="fcol${x.f ? ' f' : ''}" title="${my(x.d)}: ${dec(x.v, 2)} M cases"><div class="fb" style="height:${x.v / MX * 100}%"><i style="height:${x.v > CAP ? (x.v - CAP) / x.v * 100 : 0}%"></i></div><span class="fl"><b>${mn(x.d)}</b><em>${mn(x.d)[0]}</em></span></div>`)
        .join('') +
      `<div class="cap" style="bottom:${CAP / MX * 100}%"><span>Capacity ${dec(CAP, 2)} M cases a month</span></div>`;
  }

  function renderLoad() {
    $('#loadB').innerHTML = LOAD7
      .map(([id, h]) => {
        const l = LN(id);
        const p = h / 154 * 100;
        return `<div class="br"><span>${l.name}</span><span class="bt"><span style="width:${p}%;background:${p > 92 ? 'var(--red)' : 'var(--ink)'}"></span></span><b>${Math.round(p)}%, ${h} of 154 h</b></div>`;
      })
      .join('');
  }

  BW.views = BW.views || {};
  BW.views.planning = {
    SPAN,
    renderPlanning, renderGantt, renderWo, renderWoT, renderProd,
    woPlan, getWoP: () => woP,
    mrp, renderMrp, renderFc, renderLoad
  };
})(window.BW = window.BW || {});
