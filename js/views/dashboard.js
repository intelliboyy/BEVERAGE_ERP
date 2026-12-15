(function (BW) {
  'use strict';

  const { $, $$, esc, fmt, dec, reduce, chip } = BW.utils;
  const { CLK, now, hmMs, dayDiff, when, hm, dueTxt, T, mins } = BW.clock;
  const { LINES, LN, SKUS, INV, ASSET, REASONS } = BW.data;
  const { S } = BW.state;
  const { sched, made, endOf, info, ledger, openPO, plantOEE, util, tkOfLine } = BW.schedule;

  let dots = [];

  function drawMap() {
    const svg = $('#map');
    const W = Math.max($('#mapW').clientWidth, 760);
    const H = 300;
    const t = T();
    const yc = 177;
    const ys = [96, 150, 204, 258];
    const os = [-13.5, -4.5, 4.5, 13.5];
    const x0 = 40;
    const xa = 100;
    const xb = W - 100;
    const x5 = W - 40;
    const xs = [0, 1, 2, 3].map(k => 300 + k * (W - 300 - 210) / 3);
    const nm = ['Blend', 'Fill', 'Inspect', 'Pack'];

    let h = xs
      .map((x, k) => `<line x1="${x}" y1="62" x2="${x}" y2="${H - 12}" stroke="var(--rule)" stroke-width="1"/><text x="${x}" y="46" text-anchor="middle" class="mh">${nm[k]}</text>`)
      .join('');
    let dh = '';

    LINES.forEach((l, i) => {
      const y = ys[i];
      const y0 = yc + os[i];
      const dy = Math.abs(y - y0);
      const inf = info(l, t);
      const run = inf.st === 'running';
      h +=
        `<g class="ml" data-act="line" data-v="${l.id}" opacity="${run || inf.st === 'down' ? 1 : .4}">` +
        `<path id="mp${i}" d="M${x0} ${y0}H${xa}L${xa + dy} ${y}H${xb - dy}L${xb} ${y0}H${x5}" stroke="${l.c}" stroke-width="7" fill="none" stroke-linejoin="round"/>` +
        `<text x="${xa + 76}" y="${y - 14}" class="mt">${l.name}</text>` +
        xs.map(x => `<circle cx="${x}" cy="${y}" r="7" fill="var(--bg)" stroke="var(--ink)" stroke-width="3"/>`).join('');

      if (!run) {
        const lab = { down: 'Stopped', cip: 'CIP', mnt: 'Maintenance', idle: 'Idle' }[inf.st] || '';
        const cx = (xs[1] + xs[2]) / 2;
        const wd = lab.length * 7.8 + 24;
        const dn = inf.st === 'down';
        h += `<rect x="${cx - wd / 2}" y="${y - 13}" width="${wd}" height="26" rx="13" fill="${dn ? 'var(--red)' : 'var(--bg)'}" stroke="${dn ? 'var(--red)' : 'var(--ink)'}" stroke-width="2"/><text x="${cx}" y="${y + 5}" text-anchor="middle" class="mc${dn ? ' w' : ''}">${lab}</text>`;
      }
      h += '</g>';
      if (run) {
        for (let k = 0; k < 6; k++) {
          dh += `<circle class="dot" data-p="mp${i}" data-o="${k / 6}" r="4.5" cx="-20" cy="-20" fill="var(--bg)" stroke="${l.c}" stroke-width="3" pointer-events="none"/>`;
        }
      }
    });

    h +=
      `<rect x="${x0 - 16}" y="${yc - 26}" width="32" height="52" rx="16" fill="var(--bg)" stroke="var(--ink)" stroke-width="3"/>` +
      `<text x="${x0 - 16}" y="${yc + 50}" class="mh">Syrup room</text>` +
      `<rect x="${x5 - 16}" y="${yc - 26}" width="32" height="52" rx="16" fill="var(--bg)" stroke="var(--ink)" stroke-width="3"/>` +
      `<text x="${x5 + 16}" y="${yc + 50}" text-anchor="end" class="mh">Warehouse</text>`;

    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.style.width = W + 'px';
    svg.innerHTML = h + dh;

    dots = $$('.dot', svg).map(c => {
      const p = $('#' + c.dataset.p, svg);
      return { c, p, L: p.getTotalLength(), o: +c.dataset.o };
    });
    placeDots(performance.now());
  }

  function placeDots(ts) {
    const sp = CLK.paused ? 0 : Math.min(4, CLK.sp ** .35);
    dots.forEach(d => {
      const s = ((ts / 1000 * 40 * sp) + d.o * d.L) % d.L;
      const pt = d.p.getPointAtLength(s);
      d.c.setAttribute('cx', pt.x.toFixed(1));
      d.c.setAttribute('cy', pt.y.toFixed(1));
    });
  }

  let ftime = 0;
  let fl = performance.now();
  function loop(ts) {
    if (!CLK.paused) ftime += ts - fl;
    fl = ts;
    if (BW.getView && BW.getView() === 'dashboard' && !document.hidden && !reduce) placeDots(ftime);
    requestAnimationFrame(loop);
  }

  $('#lcards').innerHTML = LINES.map(l =>
    `<button class="lc" data-act="line" data-v="${l.id}">` +
    `<span class="lt"><i style="--c:${l.c}"></i>${l.name}</span>` +
    `<span id="st-${l.id}"></span>` +
    `<span class="sku" id="sk-${l.id}"></span>` +
    `<span class="pbar"><span id="br-${l.id}" style="background:${l.c}"></span></span>` +
    `<span class="nums"><span id="pr-${l.id}"></span><span id="sp-${l.id}"></span></span>` +
    `<span class="oe" id="oe-${l.id}"></span>` +
    `</button>`
  ).join('');

  function updDash() {
    const t = T();
    const tc = Math.min(t, 24);
    let mk = 0;
    let pl = 0;
    sched().forEach(b => {
      if (b.type !== 'wo' || b.start > tc) return;
      mk += made(b, tc);
      pl += b.qty * Math.max(0, Math.min(1, (tc - b.start) / b.dur));
    });

    $('#kCases').textContent = fmt(mk);
    $('#kCases2').textContent = `${pl ? Math.round(mk / pl * 100) : 100}% of the ${fmt(pl)} planned by now`;
    const u = util();
    $('#kWater').textContent = u.lit ? dec(u.ratio, 2) + ' L' : '–';
    $('#kOee').textContent = Math.round(plantOEE() * 100) + '%';

    LINES.forEach(l => {
      const i = info(l, t);
      const b = i.b;
      const d = S.down[l.id];
      $('#st-' + l.id).innerHTML = chip(i.st);
      $('#sk-' + l.id).textContent = b
        ? (b.type === 'wo' ? `${SKUS[b.sku].n}, ${b.id}` : `${b.label} until ${hm(b.start + b.dur)}`)
        : 'Nothing scheduled';
      const m = b && b.type === 'wo' ? made(b, t) : 0;
      $('#br-' + l.id).style.width = (b && b.type === 'wo' ? m / b.qty * 100 : 0) + '%';
      $('#pr-' + l.id).textContent = b && b.type === 'wo' ? `${fmt(m)} of ${fmt(b.qty)} cases` : '';
      $('#sp-' + l.id).textContent = i.st === 'running' ? `${fmt(i.speed)} a minute` : d ? `Stopped ${mins(d.since)} min` : '';
      $('#oe-' + l.id).textContent = `OEE ${Math.round(i.oee * 100)}%  ·  A ${Math.round(i.A * 100)}  P ${Math.round(i.P * 100)}  Q ${Math.round(i.Q * 100)}`;
    });
  }

  function alertList() {
    const a = [];
    const L = ledger();
    LINES.forEach(l => {
      const d = S.down[l.id];
      if (d && !d.minor) a.push(['bad', `${l.name} stopped ${mins(d.since)} min: ${d.reason}${d.ticket ? ', ' + d.ticket : ''}`, 'line', l.id]);
    });
    S.batches.filter(b => b.status === 'hold').forEach(b => a.push(['bad', `Lot ${b.lot} on QC hold: ${b.note}`, 'qb', b.lot]));
    const oos = S.samples.filter(s => !s.ok && now() - s.t < 2 * 36e5);
    if (oos.length) a.push(['bad', `${oos.length} in-line sample${oos.length > 1 ? 's' : ''} out of spec in the last 2 hours`, 'go', 'quality']);
    S.shortWO.forEach(w => {
      const left = w.codes.filter(c => L[c].av < 0 && !openPO(c));
      if (left.length) a.push(['bad', `${w.id} is short of ${left.map(c => INV[c][0]).join(', ')}`, 'go', 'planning:mrp']);
    });
    S.pos.filter(p => p.status === 'gate').forEach(p => a.push(['warn', `Truck for ${p.id} waiting at the gate: ${INV[p.code][0]}`, 'grn', p.id]));
    const low = Object.keys(INV).filter(c => INV[c][1] !== 'Utility' && L[c].on < INV[c][4] && !openPO(c));
    if (low.length) {
      a.push([
        'warn',
        `${low.length} item${low.length > 1 ? 's' : ''} below reorder point: ${low.slice(0, 3).map(c => INV[c][0]).join(', ')}${low.length > 3 ? ' and more' : ''}`,
        'filt',
        'low'
      ]);
    }
    S.tickets
      .filter(k => k.status === 'planned' && k.opened - now() < 24 * 36e5)
      .forEach(k =>
        a.push([
          'warn',
          `Preventive maintenance due on ${ASSET(k.asset)[2].toLowerCase()} in ${Math.max(0, Math.round((k.opened - now()) / 36e5))} h`,
          'go',
          'maint'
        ])
      );
    S.spares.filter(s => s[2] < s[3]).forEach(s => a.push(['warn', `Spare below minimum: ${s[0]}`, 'go', 'maint']));
    const pend = S.batches.filter(b => b.status === 'pending').length;
    if (pend) a.push(['warn', `${pend} lots in quarantine waiting for release`, 'go', 'quality']);
    S.orders.filter(o => o.status === 'short').forEach(o => a.push(['warn', `${o.id} for ${o.to} is only part allocated`, 'go', 'sales:orders']));
    S.orders.filter(o => o.status === 'new' && dayDiff(o.due) <= 0).forEach(o => a.push(['warn', `${o.id} is due today and not allocated`, 'go', 'sales:orders']));
    return a;
  }

  function renderAlerts(a = alertList()) {
    $('#alerts').innerHTML =
      a.map(([k, t, act, v]) => `<li><button class="al" data-act="${act}" data-v="${esc(v)}"><span class="chip ${k}">${k === 'bad' ? 'Act now' : 'Watch'}</span><span>${esc(t)}</span></button></li>`).join('') ||
      '<li class="sub">Nothing needs attention.</li>';
  }

  const LV = { bad: 'var(--red)', warn: 'var(--amber)', ok: 'var(--green)', info: 'var(--blue)' };

  function renderFeed() {
    $('#feed').innerHTML = S.feed
      .slice(0, 40)
      .map(f => `<li><time>${hmMs(f.t)}</time><i style="--k:${LV[f.lvl]}"></i><span>${esc(f.text)}</span></li>`)
      .join('');
  }

  const oCases = o => o.lines.reduce((s, l) => s + l.cases, 0);
  const oVal = o => o.lines.reduce((s, l) => s + l.cases * SKUS[l.sku].price, 0);

  function renderDue() {
    $('#due').innerHTML =
      S.orders
        .filter(o => o.status !== 'dispatched' && dayDiff(o.due) <= 1)
        .map(o => `<button class="due" data-act="go" data-v="sales:orders"><span><b>${o.id}</b> ${esc(o.to)}, ${esc(o.city)}</span><small>${fmt(oCases(o))} cases, due ${dueTxt(o.due).toLowerCase()}</small>${chip(o.status)}</button>`)
        .join('') || '<p class="sub">Everything due has shipped.</p>';
  }

  function showDash() {
    updDash();
    drawMap();
    renderAlerts();
    renderFeed();
    renderDue();
  }

  function openLine(id) {
    S.sel.line = id;
    renderLine();
    const d = $('#dlgLine');
    if (!d.open) d.showModal();
  }

  function renderLine() {
    const l = LN(S.sel.line);
    const t = T();
    const i = info(l, t);
    const b = i.b;
    const d = S.down[l.id];
    const nx = sched().find(x => x.line === l.id && x.start > t);

    let h = `<div class="dh"><h2>${l.name}</h2>${chip(i.st)}</div>`;
    if (b && b.type === 'wo') {
      const m = made(b, t);
      h +=
        `<p class="sub">${b.id} · ${esc(SKUS[b.sku].n)}</p>` +
        `<span class="pbar" style="margin-top:12px"><span style="width:${m / b.qty * 100}%;background:${l.c}"></span></span>` +
        `<dl class="facts"><div><dt>Packed</dt><dd>${fmt(m)} of ${fmt(b.qty)} cases</dd></div>` +
        `<div><dt>Speed now</dt><dd>${fmt(i.speed)} a minute</dd></div>` +
        `<div><dt>Rated</dt><dd>${fmt(l.rated / 60)} a minute</dd></div>` +
        `<div><dt>Expected end</dt><dd>${when(endOf(b))}</dd></div></dl>`;
    } else if (b) {
      h += `<p class="sub">${esc(b.label)} until ${when(b.start + b.dur)}</p>`;
    }

    h +=
      `<h3 style="font-size:18px;margin-top:14px">OEE ${Math.round(i.oee * 100)}% today</h3>` +
      `<div class="oee">${[['Availability', i.A], ['Performance', i.P], ['Quality', i.Q]].map(([n, v]) => `<div><span>${n}</span><span class="pbar"><span style="width:${v * 100}%;background:var(--ink)"></span></span><b>${Math.round(v * 100)}%</b></div>`).join('')}</div>`;

    if (d) {
      const k = tkOfLine(l.id);
      h += `<div class="stop"><b>Stopped ${mins(d.since)} min</b><p>${esc(d.reason)}.${k ? ` Ticket ${k.id}, ${k.tech ? k.tech + ' working on it' : 'waiting for a technician'}.` : ' Minor stop.'}</p><button class="btn pri" data-act="fix">Resolve and restart</button></div>`;
    } else if (i.st === 'running') {
      h += `<label class="fld">Reason for a stop<select id="lnR">${REASONS.map((r, k) => `<option value="${k}">${r[0]}</option>`).join('')}</select></label><div class="acts" style="margin-top:10px"><button class="btn" data-act="stop">Report stop</button></div>`;
    }

    if (nx) {
      h += `<p class="note" style="margin-top:14px">Next: ${nx.type === 'wo' ? esc(SKUS[nx.sku].n) + ', ' + fmt(nx.qty) + ' cases' : esc(nx.label)} at ${when(nx.start)}</p>`;
    }
    $('#lineBody').innerHTML = h + `<div class="acts" style="justify-content:flex-end"><button class="btn" data-act="close">Close</button></div>`;
  }

  BW.views = BW.views || {};
  BW.views.dashboard = {
    drawMap, placeDots, loop, updDash, alertList, renderAlerts, renderFeed,
    oCases, oVal, renderDue, showDash, openLine, renderLine
  };
})(window.BW = window.BW || {});
