(function (BW) {
  'use strict';

  const { $, esc, fmt, ST } = BW.utils;
  const { ymd, T, at, when, shiftOf, mins } = BW.clock;
  const { LINES, LN, SKUS, RECIPES, REASONS, CHECK } = BW.data;
  const { S } = BW.state;
  const { sched, made, info, tkOfLine } = BW.schedule;

  function renderFloor() {
    const id = S.sel.floor;
    const l = LN(id);
    const t = T();
    const i = info(l, t);
    const b = i.b;
    const d = S.down[id];

    $('#flLines').innerHTML = LINES.map(
      x => `<button class="pill" data-act="fline" data-v="${x.id}" aria-pressed="${x.id === id}">${x.name}</button>`
    ).join('');

    const wo = b && b.type === 'wo' ? b : null;
    const s = wo ? SKUS[wo.sku] : null;
    const nx = sched().find(x => x.line === id && x.type === 'wo' && x.start > t);
    const stc = { running: '#00a05a', down: '#e6261f', cip: '#9a6a00', mnt: '#0a5cff', idle: '#5a6170' }[i.st] || '#5a6170';

    let h =
      `<div class="fh"><div><span>${l.name} · Shift ${shiftOf(t)}</span><b>${wo ? esc(s.n) : b ? esc(b.label) : 'No work scheduled'}</b><span>${wo ? wo.id + ' · lot ' + wo.line + '-' + ymd(at(wo.start)) : ''}</span></div>` +
      `<span class="stt" id="flSt" style="--k:${stc}">${ST[i.st][0]}</span></div>`;

    if (wo) {
      h +=
        `<div class="fgr"><div><span>Cases packed</span><div class="big" id="flC">0</div><span id="flOf"></span><span class="pbar"><span id="flB" style="background:${l.c}"></span></span></div>` +
        `<div><span>Speed, per minute</span><div class="big2" id="flS">0</div><span>rated ${fmt(l.rated / 60)}</span><span class="pbar"><span id="flSB" style="background:#eef1f5"></span></span></div></div>`;
    }

    if (d) {
      const k = tkOfLine(id);
      h +=
        `<div class="stopi"><b style="font-size:20px">Stopped ${mins(d.since)} min: ${esc(d.reason)}</b>` +
        `<span style="color:#c9cfd9">${k ? `Maintenance ticket ${k.id}${k.tech ? ', ' + k.tech + ' on the way' : ', waiting for a technician'}` : 'Minor stop, no ticket needed'}</span>` +
        `<button class="xb go" data-act="flgo">Restart line</button></div>`;
    } else if (i.st === 'running') {
      h += S.flStop
        ? `<div class="stopi"><b style="font-size:20px">Why is the line stopping?</b><div class="rgrid">${REASONS.map((r, k) => `<button data-act="flr" data-v="${k}">${r[0]}</button>`).join('')}</div><button class="gb" data-act="flx">Cancel</button></div>`
        : `<button class="xb stop" data-act="flstop">Stop the line</button>`;
    } else if (b) {
      h += `<p style="font-size:18px;margin:0">${esc(b.label)} until ${when(b.start + b.dur)}.</p>`;
    }

    const key = id + (nx ? nx.id : '');
    const done = S.check[key] || [];
    h +=
      `<div class="flg"><div><h3>${nx ? `Changeover checklist for ${esc(SKUS[nx.sku].s)} at ${when(nx.start)}` : 'Changeover checklist'}</h3>` +
      `<div class="cl">${CHECK.map((c, k) => `<label><input type="checkbox" data-ck="${k}" data-key="${key}"${done.includes(k) ? ' checked' : ''}> ${c}</label>`).join('')}</div>` +
      `<span id="flCk" style="color:#9ba4b3">${done.length} of ${CHECK.length} done</span></div>` +
      `<div><h3>Log a QC sample</h3>${wo
        ? `<div class="sq"><label>Brix<input id="fsB" type="number" step="0.01" value="${RECIPES[s.rec].brix}" inputmode="decimal"></label>${RECIPES[s.rec].co2 ? `<label>CO₂ vol<input id="fsC" type="number" step="0.01" value="${RECIPES[s.rec].co2}" inputmode="decimal"></label>` : ''}<label>Fill ml<input id="fsF" type="number" step="0.1" value="${(s.ml * 1.006).toFixed(1)}" inputmode="decimal"></label></div><button class="gb" data-act="flsample">Log sample</button>`
        : '<p style="margin:0;color:#9ba4b3">No product running.</p>'}<h3 style="margin-top:8px">Shift handover note</h3><textarea id="flN" placeholder="What the next shift needs to know">${esc(S.notes[id] || '')}</textarea><button class="gb" data-act="flnote">Save note</button></div></div>`;

    $('#flScr').innerHTML = h;
    updFloor();
  }

  function updFloor() {
    const id = S.sel.floor;
    const l = LN(id);
    const t = T();
    const i = info(l, t);
    const b = i.b;
    if (!$('#flSt')) return;
    if ($('#flSt').textContent !== ST[i.st][0]) {
      renderFloor();
      return;
    }
    if (b && b.type === 'wo' && $('#flC')) {
      const m = made(b, t);
      $('#flC').textContent = fmt(m);
      $('#flOf').textContent = `of ${fmt(b.qty)} cases, ${Math.round(m / b.qty * 100)}%`;
      $('#flB').style.width = m / b.qty * 100 + '%';
      $('#flS').textContent = fmt(i.speed);
      $('#flSB').style.width = i.speed / (l.rated / 60) * 100 + '%';
    }
  }

  BW.views = BW.views || {};
  BW.views.floor = { renderFloor, updFloor };
})(window.BW = window.BW || {});
