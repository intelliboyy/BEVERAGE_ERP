(function (BW) {
  'use strict';

  const { $ } = BW.utils;
  const { now, T0, T } = BW.clock;
  const { LINES, LN, SKUS, RECIPES, PACKS, INV, PLAN, woId } = BW.data;
  const { S } = BW.state;

  let schC = null;
  let schV = -1;
  BW.pJit = {};

  function sched() {
    if (schV === S.ver) return schC;
    const out = [];
    LINES.forEach(l => {
      let t = 0;
      [...PLAN[l.id], ...S.extra[l.id]].forEach((p, i) => {
        if (SKUS[p[0]]) {
          const s = SKUS[p[0]];
          const dur = p[1] * s.pack / (l.rated * .85);
          out.push({ id: p[2], line: l.id, type: 'wo', sku: p[0], qty: p[1], start: t, dur });
          t += dur;
        } else {
          out.push({ id: l.id + '-' + i, line: l.id, type: p[0], label: p[2], start: t, dur: p[1] });
          t += p[1];
        }
      });
    });
    schV = S.ver;
    return (schC = out);
  }

  const curB = (line, t) => sched().find(b => b.line === line && t >= b.start && t < b.start + b.dur);

  function lostOf(b) {
    const d = S.down[b.line];
    return (S.lost[b.id] || 0) + (d && d.wo === b.id ? (now() - d.since) / 36e5 : 0);
  }

  const made = (b, t) => (b.type === 'wo' ? b.qty * Math.max(0, Math.min(1, (t - b.start - lostOf(b)) / b.dur)) : 0);
  const endOf = b => b.start + b.dur + (b.type === 'wo' ? lostOf(b) : 0);
  const stat = (b, t) => (
    t < b.start
      ? 'planned'
      : t >= b.start + b.dur
        ? 'done'
        : b.type === 'wo' && S.down[b.line]?.wo === b.id
          ? 'down'
          : 'running'
  );

  function info(l, t) {
    const b = curB(l.id, t);
    let st = 'idle';
    if (b) st = b.type === 'wo' ? stat(b, t) : b.type;
    const lost =
      S.lostBase[l.id] +
      sched()
        .filter(x => x.line === l.id && x.type === 'wo' && x.start <= t)
        .reduce((s, x) => s + lostOf(x), 0);
    const A = Math.max(.4, Math.min(.97, .96 - lost / Math.max(3, t)));
    const P = st === 'running' ? l.P * (BW.pJit[l.id] || 1) : l.P;
    return { b, st, A, P, Q: l.Q, oee: A * P * l.Q, speed: st === 'running' ? (l.rated / 60) * P : 0 };
  }

  function reqFor(sku, cases) {
    const s = SKUS[sku];
    const k = cases * s.pack * s.ml / 1e6;
    const r = {};
    RECIPES[s.rec].items.forEach(([c, q]) => {
      r[c] = (r[c] || 0) + q * k;
    });
    PACKS[s.pk].forEach(([c, q]) => {
      r[c] = (r[c] || 0) + q * cases;
    });
    return r;
  }

  function ledger() {
    const t = T();
    const used = {};
    const need = {};
    sched().forEach(b => {
      if (b.type !== 'wo') return;
      const a = reqFor(b.sku, made(b, t));
      const z = reqFor(b.sku, b.qty);
      for (const c in a) used[c] = (used[c] || 0) + a[c];
      for (const c in z) need[c] = (need[c] || 0) + z[c];
    });
    const o = {};
    for (const c in INV) {
      const u = used[c] || 0;
      const n = need[c] || 0;
      o[c] = { on: S.stock[c] - u, res: n - u, av: S.stock[c] - n, used: u };
    }
    return o;
  }

  function addWO(sku, q) {
    const s = SKUS[sku];
    const l = LN(s.line);
    const bl = sched().filter(b => b.line === l.id);
    const last = bl.at(-1);
    const lw = [...bl].reverse().find(b => b.type === 'wo');
    const co = last.type === 'wo' && lw.sku === sku ? 0 : 1;
    const id = woId();
    const x = S.extra[l.id];
    if (co) x.push(['cip', 1, 'Changeover']);
    x.push([sku, q, id]);
    S.ver++;
    return id;
  }

  const tabs = (id, key, list) => {
    $(id).innerHTML = list
      .map(([k, n]) => `<button class="pill" data-act="tab" data-v="${key}:${k}" aria-pressed="${S.tab[key] === k}">${n}</button>`)
      .join('');
  };

  const openPO = c => S.pos.find(p => p.code === c && !['received', 'rejected'].includes(p.status));

  function suggestQty(c) {
    const v = INV[c];
    const L = ledger()[c];
    return Math.ceil(Math.max(v[4] * 2 - L.av, v[4]) / v[11]) * v[11];
  }

  function plantOEE() {
    const t = T();
    let w = 0;
    let o = 0;
    LINES.forEach(l => {
      w += l.rated;
      o += info(l, t).oee * l.rated;
    });
    return o / w;
  }

  function util() {
    const tc = Math.min(T(), 24);
    let lit = 0;
    sched().forEach(b => {
      if (b.type === 'wo' && b.start < tc) {
        const s = SKUS[b.sku];
        lit += made(b, tc) * s.pack * s.ml / 1000;
      }
    });
    const L = ledger();
    const water = lit * 1.56 + 9000;
    const kwh = lit / 1000 * 38 + 1400;
    return {
      lit,
      ratio: lit ? water / lit : 0,
      kwhP: lit ? kwh / lit * 1000 : 0,
      co2P: lit ? L.CO2.used / lit * 1000 : 0,
      effP: lit ? water * .55 / lit : 0
    };
  }

  const tkOfLine = id => S.tickets.find(k => k.id === S.down[id]?.ticket);
  const hrsLeft = a => a[4] - (now() - T0) / 36e5;

  BW.schedule = {
    sched, curB, lostOf, made, endOf, stat, info, reqFor, ledger, addWO,
    tabs, openPO, suggestQty, plantOEE, util, tkOfLine, hrsLeft
  };
})(window.BW = window.BW || {});
