(function (BW) {
  'use strict';

  const { $, esc, fmt, dec, chip, K } = BW.utils;
  const { T, whenMs } = BW.clock;
  const { LINES, LN, ASSETS, ASSET, PMTASK } = BW.data;
  const { S } = BW.state;
  const { hrsLeft } = BW.schedule;

  function renderMaint() {
    const bd = S.tickets.filter(k => k.type === 'Breakdown');
    const cl = bd.filter(k => k.status === 'closed');
    const run = 560 + Math.max(0, T()) * 4;
    const mtbf = run / Math.max(1, bd.length);
    const mttr = cl.reduce((a, k) => a + k.mins, 0) / Math.max(1, cl.length);
    const open = S.tickets.filter(k => ['open', 'progress'].includes(k.status)).length;

    $('#mK').innerHTML = K([
      ['Mean time between failures', dec(mtbf, 0) + ' h', 'last 7 days, all lines'],
      ['Mean time to repair', dec(mttr, 0) + ' min', 'target 30 min'],
      ['Preventive work on time', '94%', 'last 30 days'],
      ['Open work orders', fmt(open), open ? 'being worked' : 'none open']
    ]);

    const ord = { open: 0, progress: 1, planned: 2, closed: 3 };
    const list = [...S.tickets].sort(
      (a, b) => ord[a.status] - ord[b.status] || (a.status === 'closed' ? b.closed - a.closed : a.opened - b.opened)
    );
    const shown = [...list.filter(k => k.status !== 'closed'), ...list.filter(k => k.status === 'closed').slice(0, 5)];

    $('#tkT').innerHTML =
      `<thead><tr><th>Work order</th><th>Asset</th><th>Type</th><th>Issue</th><th>Opened</th><th>Technician</th><th>Status</th><th></th></tr></thead>` +
      `<tbody>${shown.map(k => {
        const a = ASSET(k.asset);
        return `<tr id="tk-${k.id}"><td><b>${k.id}</b></td><td>${esc(a[2])}<span class="code">${a[0]}, ${a[1] === 'UT' ? 'Utilities' : LN(a[1]).name}</span></td><td>${k.type}</td><td>${esc(k.reason)}</td><td>${k.status === 'planned' ? 'Due ' + whenMs(k.opened) : whenMs(k.opened)}</td><td>${k.tech || '–'}</td><td>${chip(k.status)}${k.status === 'closed' ? `<span class="code">${k.mins} min</span>` : ''}</td><td>${k.status === 'open' ? `<button class="btn sm pri" data-act="assign" data-v="${k.id}">Assign</button>` : k.status === 'progress' ? `<button class="btn sm" data-act="tclose" data-v="${k.id}">Close</button>` : k.status === 'planned' ? `<button class="btn sm" data-act="tstart" data-v="${k.id}">Start now</button>` : ''}</td></tr>`;
      }).join('')}</tbody>`;

    const grp = [...LINES.map(l => [l.id, l.name, l.c]), ['UT', 'Utilities', 'var(--mute)']];
    $('#assets').innerHTML = grp
      .map(([id, n, c]) =>
        `<div class="agrp"><b><i style="background:${c}"></i>${n}</b><div class="atiles">${ASSETS.filter(a => a[1] === id)
          .map(a => {
            const dn = S.tickets.some(k => k.asset === a[0] && k.type === 'Breakdown' && k.status !== 'closed');
            const hl = hrsLeft(a);
            const hc = dn ? 'var(--red)' : a[3] < 80 ? 'var(--red)' : a[3] < 88 ? 'var(--amber)' : 'var(--green)';
            return `<div class="at"><b>${esc(a[2])}</b><small>${a[0]}${dn ? ' · <span class="neg">breakdown open</span>' : ''}</small><span class="pbar"><span style="width:${dn ? 15 : a[3]}%;background:${hc}"></span></span><small>Health ${dn ? 'down' : a[3] + '%'} · ${hl < 0 ? 'PM overdue' : 'PM in ' + Math.round(hl) + ' h'}</small></div>`;
          })
          .join('')}</div></div>`
      )
      .join('');

    const pm = ASSETS.filter(a => hrsLeft(a) < 72).sort((a, b) => a[4] - b[4]);
    $('#pmT').innerHTML =
      `<thead><tr><th>Asset</th><th>Task</th><th>Due in</th><th></th></tr></thead>` +
      `<tbody>${pm.map(a => {
        const k = S.tickets.find(x => x.asset === a[0] && x.type === 'Preventive' && x.status !== 'closed');
        return `<tr><td><b>${esc(a[2])}</b><span class="code">${a[0]}</span></td><td>${esc(PMTASK[a[0]] || 'Routine service')}</td><td>${Math.max(0, Math.round(hrsLeft(a)))} h</td><td>${k ? `<span class="chip info">${k.id}</span>` : `<button class="btn sm" data-act="pmplan" data-v="${a[0]}">Plan</button>`}</td></tr>`;
      }).join('')}</tbody>`;

    $('#spT').innerHTML =
      `<thead><tr><th>Part</th><th>For</th><th class="n">On hand</th><th class="n">Minimum</th><th></th></tr></thead>` +
      `<tbody>${S.spares.map((s, i) => `<tr><td><b>${s[0]}</b></td><td>${esc(ASSET(s[1])[2])}</td><td class="n${s[2] < s[3] ? ' neg' : ''}">${s[2]}</td><td class="n">${s[3]}</td><td>${s[2] < s[3] ? `<button class="btn sm" data-act="spare" data-v="${i}">Reorder</button>` : '<span class="chip ok">OK</span>'}</td></tr>`).join('')}</tbody>`;
  }

  BW.views = BW.views || {};
  BW.views.maintenance = { renderMaint };
})(window.BW = window.BW || {});
