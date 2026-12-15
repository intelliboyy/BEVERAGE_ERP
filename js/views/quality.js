(function (BW) {
  'use strict';

  const { $, esc, fmt, dec, chip, toast } = BW.utils;
  const { now, addD, tday, dS, dY, hmMs } = BW.clock;
  const { SKUS, RECIPES } = BW.data;
  const { S, ids, feed } = BW.state;
  const { specs, inSpec } = BW.sim;

  const curBatch = () => S.batches.find(x => x.lot === S.sel.batch) || S.batches[0];

  function release(b) {
    b.status = 'released';
    const f = S.fg.find(x => x.lot === b.lot);
    if (f && f.status !== 'blocked') f.status = 'avail';
    feed('qc', `${b.lot} released: ${fmt(b.cases)} cases now available to sell`, 'ok');
    toast(`${b.lot} released`);
  }

  function openDev(b, title, root, capa) {
    const id = 'DV-0' + ids.dv++;
    S.devs.unshift({
      id,
      lot: b.lot,
      title,
      owner: 'QA, P. Nair',
      opened: now(),
      due: addD(tday(), 7).getTime(),
      status: 'investigating',
      root,
      capa
    });
    b.dev = id;
    feed('qc', `${id} opened on ${b.lot}: ${title}`, 'warn');
    return id;
  }

  function renderQ() {
    S.sel.batch = curBatch().lot;
    $('#qList').innerHTML = S.batches
      .map(b => `<button class="qi${b.lot === S.sel.batch ? ' sel' : ''}" data-act="batch" data-v="${b.lot}"><b>${b.lot}</b><span>${esc(SKUS[b.sku].n)}, ${fmt(b.cases)} cases</span>${chip(b.status)}</button>`)
      .join('');
    renderQD();
    renderDevs();
    renderSamp();
    renderSpcCtl();
    drawSpc();
  }

  function renderQD() {
    const b = curBatch();
    const dis = b.status === 'released' ? ' disabled' : '';
    $('#qDetail').innerHTML =
      `<div class="dh"><div><h3>${b.lot}</h3><p class="sub">${esc(SKUS[b.sku].n)} · ${fmt(b.cases)} cases · made ${dY(b.made)}${b.dev ? ' · ' + b.dev : ''}</p></div>${chip(b.status)}</div>` +
      `<div class="checks">${specs(b.sku).map(([k, n, u, lo, hi, d]) => `<label class="ck"><span class="cn">${n}</span><input id="q-${k}" data-k="${k}" type="number" step="${d === 1 ? '0.1' : '0.01'}" value="${b.r[k]}" inputmode="decimal"${dis}><span class="cs">${dec(lo, d)} to ${dec(hi, d)} ${u}</span><span class="cr" id="qr-${k}"></span></label>`).join('')}` +
      `<label class="ck"><span class="cn">Micro</span><select id="q-micro"${dis}>${['Pending', 'Pass', 'Fail'].map(o => `<option${o === b.micro ? ' selected' : ''}>${o}</option>`).join('')}</select><span class="cs">Under 10 cfu/ml, no yeast or mould</span><span class="cr" id="qr-micro"></span></label></div>` +
      `<p class="note" id="qNote"></p><div class="acts"><button class="btn pri" data-act="rel" id="qRel">Release lot</button><button class="btn" data-act="hold" id="qHold">Place on hold</button>${b.status === 'hold' && !b.dev ? '<button class="btn" data-act="devnew">Open deviation</button>' : ''}<button class="btn" data-act="trace" data-v="${b.lot}">Trace this lot</button></div>`;
    qEval();
  }

  function qEval() {
    const b = curBatch();
    let all = true;
    specs(b.sku).forEach(([k, , , lo, hi]) => {
      const ok = inSpec(b.r[k], lo, hi);
      all = all && ok;
      $('#qr-' + k).innerHTML = ok ? '<span class="chip ok">In spec</span>' : '<span class="chip bad">Out of spec</span>';
    });
    $('#qr-micro').innerHTML =
      b.micro === 'Pass'
        ? '<span class="chip ok">Clear</span>'
        : b.micro === 'Fail'
          ? '<span class="chip bad">Failed</span>'
          : '<span class="chip warn">Incubating</span>';
    const rel = b.status === 'released';
    $('#qRel').disabled = rel || !all || b.micro !== 'Pass';
    $('#qRel').textContent = rel ? 'Released' : 'Release lot';
    $('#qHold').disabled = rel || b.status === 'hold';
    $('#qNote').textContent = rel
      ? 'Released to available stock.'
      : !all
        ? 'Out-of-spec readings block release.' + (b.note ? ' ' + b.note + '.' : '')
        : b.micro !== 'Pass'
          ? (b.micro === 'Fail' ? 'Micro failed. Hold the lot and open a deviation.' : 'Release waits for micro. ' + b.note + '.')
          : 'Every check passes. Ready to release.' + (b.note ? ' ' + b.note + '.' : '');
  }

  function renderDevs() {
    $('#devT').innerHTML =
      `<thead><tr><th>Deviation</th><th>Issue</th><th>Root cause and CAPA</th><th>Status</th><th></th></tr></thead>` +
      `<tbody>${S.devs.map(d => `<tr><td><b>${d.id}</b><span class="code">${d.lot}</span></td><td>${esc(d.title)}<span class="code">${esc(d.owner)}, due ${dS(new Date(d.due))}</span></td><td>${esc(d.root)}<span class="code">${esc(d.capa)}</span></td><td>${chip(d.status)}</td><td>${d.status !== 'closed' ? `<button class="btn sm" data-act="devclose" data-v="${d.id}">Close</button>` : ''}</td></tr>`).join('')}</tbody>`;
  }

  function renderSamp() {
    $('#sampT').innerHTML =
      `<thead><tr><th>Time</th><th>Line</th><th>Product</th><th class="n">Brix</th><th class="n">CO₂</th><th class="n">Fill</th><th>Result</th></tr></thead>` +
      `<tbody>${S.samples
        .slice(0, 10)
        .map(s => `<tr><td>${hmMs(s.t)}<span class="code">${s.src}</span></td><td>${s.line}</td><td>${SKUS[s.sku].s}</td><td class="n">${dec(s.brix, 2)}</td><td class="n">${s.co2 == null ? '–' : dec(s.co2, 2)}</td><td class="n">${dec(s.fill, 1)}</td><td>${s.ok ? '<span class="chip ok">In spec</span>' : '<span class="chip bad">Out</span>'}</td></tr>`)
        .join('') || '<tr><td colspan="7" class="sub">Samples arrive every hour from each running line. Speed up the plant to see them.</td></tr>'}</tbody>`;
  }

  function renderSpcCtl() {
    const r = RECIPES[SKUS[S.sel.spcSku].rec];
    $('#spcSku').innerHTML = Object.entries(SKUS)
      .map(([k, v]) => `<button class="pill" data-act="spcsku" data-v="${k}" aria-pressed="${k === S.sel.spcSku}">${v.s}</button>`)
      .join('');
    $('#spcPar').innerHTML = [['brix', 'Brix'], ...(r.co2 ? [['co2', 'CO₂']] : []), ['fill', 'Fill volume']]
      .map(([k, n]) => `<button class="pill" data-act="spcpar" data-v="${k}" aria-pressed="${k === S.sel.spcPar}">${n}</button>`)
      .join('');
  }

  function drawSpc() {
    const sku = S.sel.spcSku;
    const sp = specs(sku).find(x => x[0] === S.sel.spcPar) || specs(sku)[0];
    const [k, nm, u, lo, hi, d] = sp;
    const data = S.spc[sku].slice(-24).filter(x => x[k] != null);
    const svg = $('#spc');
    const W = Math.max(300, $('#spcW').clientWidth);
    const H = 230;
    if (!data.length) return;

    const span = hi - lo;
    const vals = data.map(x => x[k]);
    const ymin = Math.min(lo - span * .5, ...vals);
    const ymax = Math.max(hi + span * .5, ...vals);
    const pl = 6;
    const pr = 150;
    const pt = 14;
    const pb = 30;
    const N = Math.max(1, data.length - 1);
    const x = i => pl + i * (W - pl - pr) / N;
    const y = v => pt + (ymax - v) / (ymax - ymin) * (H - pt - pb);
    const tg = (lo + hi) / 2;

    $('#spcH').textContent = `Control chart: ${nm}, ${SKUS[sku].n}, last ${data.length} samples`;
    let h = `<rect x="${pl}" y="${y(hi)}" width="${W - pl - pr}" height="${y(lo) - y(hi)}" fill="var(--soft)"/>`;
    [[hi, 'Upper limit', 'var(--red)'], [tg, 'Target', 'var(--mute)'], [lo, 'Lower limit', 'var(--red)']].forEach(([v, l, c], i) => {
      h += `<line x1="${pl}" x2="${W - pr}" y1="${y(v)}" y2="${y(v)}" stroke="${c}" stroke-width="1.5" stroke-dasharray="${i === 1 ? '0' : '6 4'}"/><text x="${W - pr + 8}" y="${y(v) + 4}">${l} ${dec(v, d)}</text>`;
    });
    h +=
      `<polyline points="${data.map((v, i) => x(i) + ',' + y(v[k])).join(' ')}" fill="none" stroke="var(--blue)" stroke-width="2.5"/>` +
      data
        .map((v, i) => {
          const bad = !inSpec(v[k], lo, hi);
          const near = !bad && (v[k] > hi - span * .15 || v[k] < lo + span * .15);
          return `<circle cx="${x(i)}" cy="${y(v[k])}" r="${bad || near ? 6 : 4}" fill="${bad ? 'var(--red)' : near ? 'var(--amber)' : 'var(--bg)'}" stroke="${bad || near ? 'var(--ink)' : 'var(--blue)'}" stroke-width="2"><title>${hmMs(v.t)}: ${v[k]} ${u}</title></circle>`;
        })
        .join('');
    [0, Math.floor(N / 2), N].forEach((i, j) => {
      h += `<text x="${x(i)}" y="${H - 8}" text-anchor="${j === 0 ? 'start' : j === 2 ? 'end' : 'middle'}">${hmMs(data[i].t)}</text>`;
    });
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.innerHTML = h;
  }

  BW.views = BW.views || {};
  BW.views.quality = {
    curBatch, release, openDev,
    renderQ, renderQD, qEval, renderDevs, renderSamp, renderSpcCtl, drawSpc
  };
})(window.BW = window.BW || {});
