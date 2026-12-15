(function (BW) {
  'use strict';

  const { fmt, dec, rnd, g3, pick } = BW.utils;
  const { DAY, now, ws, addD, tday, ymd, mins, T } = BW.clock;
  const { LINES, LN, SKUS, RECIPES, INV, REASONS, AMAP, ASSET, TECHS, DIST } = BW.data;
  const { S, ids, feed } = BW.state;
  const { curB } = BW.schedule;

  function newTicket(line, asset, type, reason) {
    const k = { id: 'MT-' + ids.tk++, asset, line, type, reason, opened: now(), tech: '', status: 'open' };
    S.tickets.unshift(k);
    return k;
  }

  function stopLine(id, o) {
    const t = T();
    const b = curB(id, t);
    if (!b || b.type !== 'wo' || S.down[id]) return null;
    const d = { since: o.since || now(), reason: o.reason, wo: b.id, minor: !!o.minor, until: o.until || null };
    if (!d.minor) {
      const a = AMAP[o.key || 'cap'][id];
      const k = newTicket(id, a, 'Breakdown', o.reason);
      k.opened = d.since;
      d.ticket = k.id;
      if (o.auto) d.auto = true;
    }
    S.down[id] = d;
    feed(
      d.minor ? 'line' : 'maint',
      `${LN(id).name} stopped: ${o.reason}${d.ticket ? '. Breakdown ticket ' + d.ticket + ' opened for ' + ASSET(AMAP[o.key || 'cap'][id])[2].toLowerCase() : ''}`,
      d.minor ? 'warn' : 'bad',
      d.since
    );
    return d;
  }

  function resolve(id) {
    const d = S.down[id];
    if (!d) return;
    S.lost[d.wo] = (S.lost[d.wo] || 0) + (now() - d.since) / 36e5;
    delete S.down[id];
    const m = mins(d.since);
    if (d.ticket) {
      const k = S.tickets.find(x => x.id === d.ticket);
      if (k && k.status !== 'closed') {
        k.status = 'closed';
        k.closed = now();
        k.mins = m;
        if (!k.tech) k.tech = TECHS[0];
      }
    }
    feed('line', `${LN(id).name} restarted after ${m} min${d.ticket ? ', ' + d.ticket + ' closed' : ''}`, 'ok');
  }

  function closeTicket(k) {
    k.status = 'closed';
    k.closed = now();
    k.mins = mins(k.opened);
    if (!k.tech) k.tech = TECHS[0];
    const d = Object.entries(S.down).find(([, x]) => x.ticket === k.id);
    if (d) resolve(d[0]);
    else feed('maint', `${k.id} closed by ${k.tech}`, 'ok');
  }

  function assign(k, tech) {
    k.tech = tech || TECHS.find(x => !S.tickets.some(y => y.status === 'progress' && y.tech === x)) || TECHS[0];
    k.status = 'progress';
    feed('maint', `${k.id} assigned to ${k.tech}`, 'info');
  }

  const specs = sku => {
    const s = SKUS[sku];
    const r = RECIPES[s.rec];
    const a = [['brix', 'Brix', '°Bx', r.brix ? r.brix - .2 : 0, r.brix ? r.brix + .2 : .1, 2]];
    if (r.co2) a.push(['co2', 'CO₂', 'vol', r.co2 - .2, r.co2 + .2, 2]);
    a.push(['ph', 'pH', '', r.ph - .1, r.ph + .1, 2], ['fill', 'Fill volume', 'ml', s.ml, s.ml * 1.02, 1]);
    return a;
  };

  const inSpec = (v, lo, hi) => v >= lo - 1e-6 && v <= hi + 1e-6;

  function sample(l, b, ms, v, src = 'In-line') {
    const s = SKUS[b.sku];
    const r = RECIPES[s.rec];
    const bad = !v && rnd() < .025;
    v = v || {
      brix: +(r.brix + g3() * (r.brix ? .08 : .02) + (r.brix ? 0 : .04)).toFixed(2),
      co2: r.co2 ? +(r.co2 + g3() * .1 - (bad ? .35 : 0)).toFixed(2) : null,
      fill: +(s.ml * 1.006 + g3() * s.ml * .004).toFixed(1)
    };
    const sp = specs(b.sku);
    const ok = sp.every(([k, , , lo, hi]) => k === 'ph' || v[k] == null || inSpec(v[k], lo, hi));
    S.samples.unshift({ t: ms, line: l.id, sku: b.sku, src, ...v, ok });
    if (S.samples.length > 60) S.samples.pop();
    S.spc[b.sku].push({ t: ms, ...v });
    if (S.spc[b.sku].length > 60) S.spc[b.sku].shift();
    if (!ok) {
      feed('qc', `${l.name} sample out of spec on ${s.s}: CO₂ ${v.co2 ?? '–'}, Brix ${v.brix}. QA re-sampling.`, 'bad', ms);
    } else if (src !== 'In-line') {
      feed('qc', `${l.name} sample logged from the tablet: in spec`, 'ok', ms);
    }
    return ok;
  }

  function createPO(c, qty, status = 'sent') {
    const v = INV[c];
    const id = 'PO-' + ids.po++;
    const p = { id, code: c, qty, eta: now() + Math.max(1, v[10]) * DAY, status, recv: 0, lot: '', made: now() };
    S.pos.push(p);
    feed('stock', `${id} sent to ${v[8]}: ${fmt(qty)} ${v[3]} of ${v[0]}`, 'info');
    return p;
  }

  function receivePO(p, qty) {
    const c = p.code;
    const v = INV[c];
    S.stock[c] += qty;
    p.status = 'received';
    p.recv = qty;
    p.lot = `${c}-${ymd(new Date(now())).slice(0, 4)}-${p.id.slice(-2)}`;
    S.lot[c] = p.lot;
    p.got = now();
    feed('gate', `${p.id} received: ${fmt(qty)} ${v[3]} of ${v[0]}, lot ${p.lot}. Incoming QC passed.`, 'ok');
  }

  function newOrder(ms, o) {
    const d = o?.d ?? Math.floor(rnd() * DIST.length);
    const ls = o?.lines || [[pick(Object.keys(SKUS)), Math.round((600 + rnd() * 2400) / 100) * 100]];
    const ord = {
      id: 'SO-' + ids.so++,
      to: DIST[d][0],
      city: DIST[d][1],
      lines: ls.map(([sku, cases]) => ({ sku, cases })),
      due: addD(tday(), o?.off ?? (1 + Math.floor(rnd() * 3))).getTime(),
      status: 'new',
      alloc: [],
      short: [],
      dn: '',
      src: 'Distributor app',
      rush: !!o?.rush
    };
    S.orders.push(ord);
    if (!o?.quiet) {
      feed(
        'sales',
        `New order ${ord.id} from ${ord.to}: ${ord.lines.map(l => fmt(l.cases) + ' cases ' + SKUS[l.sku].s).join(', ')}`,
        o?.rush ? 'warn' : 'info',
        ms
      );
    }
    return ord;
  }

  let lastSim = now();

  function engine() {
    const n = now();
    let i = 0;
    while (lastSim + 6e4 <= n && i < 240) {
      lastSim += 6e4;
      i++;
      minute(lastSim);
    }
    if (lastSim + 6e4 <= n) lastSim = n;
  }

  function minute(ms) {
    const t = (ms - ws.getTime()) / 36e5;
    if (t > 35.9) return;

    for (const id in S.down) {
      const d = S.down[id];
      if (d.until && ms >= d.until) resolve(id);
      else if (d.auto && !d.assigned && ms - d.since > 4 * 6e4) {
        const k = S.tickets.find(x => x.id === d.ticket);
        if (k && k.status === 'open') assign(k);
        d.assigned = 1;
      }
    }

    LINES.forEach((l, li) => {
      const b = curB(l.id, t);
      if (!b || b.type !== 'wo' || S.down[l.id]) return;
      const s = SKUS[b.sku];
      const tk = S.tanks.find(k => k.skus.includes(b.sku));
      if (tk) tk.lvl = Math.max(0, tk.lvl - (l.rated / 60) * l.P * s.ml / 1000 * tk.ratio);

      if (S.rand) {
        if (rnd() < .003) {
          const r = pick(REASONS.filter(x => x[2]));
          const m = 2 + Math.floor(rnd() * 4);
          stopLine(l.id, { reason: r[0], minor: 1, until: ms + m * 6e4, since: ms });
        } else if (rnd() < .00035) {
          const r = pick(REASONS.filter(x => !x[2]));
          stopLine(l.id, { reason: r[0], key: r[1], auto: 1, until: ms + (22 + Math.floor(rnd() * 28)) * 6e4, since: ms });
        }
      }
      if (Math.round(ms / 6e4) % 60 === li * 15) sample(l, b, ms);
    });

    S.tanks.forEach(k => {
      if (k.st === 'ok' && k.lvl < k.cap * .15) {
        k.st = 'batch';
        k.sy = 'SY-' + ids.sy++;
        feed('stock', `Syrup room started batch ${k.sy} for ${k.id} ${k.n.toLowerCase()}`, 'info', ms);
      } else if (k.st === 'batch') {
        k.lvl += 260;
        if (k.lvl >= k.cap * .85) {
          k.st = 'ok';
          feed('stock', `Batch ${k.sy} released by QA into ${k.id}`, 'ok', ms);
        }
      }
    });

    S.pos.forEach(p => {
      if (p.status === 'transit' && ms >= p.eta) {
        p.status = 'gate';
        feed('gate', `Truck for ${p.id} at the gate: ${fmt(p.qty)} ${INV[p.code][3]} of ${INV[p.code][0]}`, 'warn', ms);
      }
    });

    if (S.rand) {
      if (rnd() < 1 / 110) newOrder(ms);
      if (rnd() < 1 / 160) {
        const d = pick(Object.keys(S.empties));
        const e = S.empties[d];
        const n = Math.round((2400 + rnd() * 3600) / 24) * 24;
        e.out = Math.max(0, e.out - n);
        e.ret += n;
        feed('sales', `Empties returned: ${fmt(n)} bottles from ${d}, ${dec(e.brk, 1)}% broken`, 'info', ms);
      }
    }
  }

  BW.sim = {
    newTicket, stopLine, resolve, closeTicket, assign,
    specs, inSpec, sample, createPO, receivePO, newOrder, engine, minute
  };
})(window.BW = window.BW || {});
