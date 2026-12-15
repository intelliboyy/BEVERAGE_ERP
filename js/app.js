(function (BW) {
  'use strict';

  const { $, $$, fmt, rnd, reduce, toast } = BW.utils;
  const { CLK, T0, now, setSpeed, hmMs, when, shiftOf, T } = BW.clock;
  const { LINES, LN, SKUS, RECIPES, INV, REASONS, ASSET, PMTASK, CHECK } = BW.data;
  const { S, feed } = BW.state;
  const { sched, curB, info, addWO, openPO, suggestQty, hrsLeft } = BW.schedule;
  const { engine, stopLine, resolve, closeTicket, assign, sample, createPO, receivePO } = BW.sim;

  const { showDash, drawMap, updDash, renderAlerts, renderFeed, renderDue, openLine, renderLine, loop } = BW.views.dashboard;
  const { renderExec } = BW.views.executive;
  const { renderPlanning, renderGantt, renderWo, renderWoT, renderProd, woPlan, getWoP, mrp, renderMrp, SPAN } = BW.views.planning;
  const { renderRecipe } = BW.views.recipes;
  const { renderTanks, renderInv, renderInvT } = BW.views.inventory;
  const { renderProcure, openGrn, grnEval } = BW.views.procurement;
  const { curBatch, release, openDev, renderQ, qEval, renderSamp, renderSpcCtl, drawSpc } = BW.views.quality;
  const { renderMaint } = BW.views.maintenance;
  const { blockLot, copyList, renderTrace } = BW.views.traceability;
  const { allocate, dispatch, renderSales, openInv } = BW.views.sales;
  const { renderFloor, updFloor } = BW.views.floor;
  const stories = BW.stories;

  const VIEWS = ['dashboard', 'exec', 'planning', 'recipes', 'inventory', 'procure', 'quality', 'maint', 'trace', 'sales', 'floor'];
  const RENDER = {
    dashboard: showDash,
    exec: renderExec,
    planning: renderPlanning,
    recipes: renderRecipe,
    inventory: renderInv,
    procure: renderProcure,
    quality: renderQ,
    maint: renderMaint,
    trace: renderTrace,
    sales: renderSales,
    floor: renderFloor
  };

  let view = '';
  let sig = '';

  function route() {
    const h = location.hash.slice(1);
    const nv = VIEWS.includes(h) ? h : 'dashboard';
    const ch = nv !== view;
    view = nv;
    $$('.view').forEach(s => (s.hidden = s.id !== 'v-' + view));
    $$('#nav a').forEach(a => (a.hash === '#' + view ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
    RENDER[view]();
    if (ch) $('#main').scrollTop = 0;
    if (stories.isActive()) stories.respot(false);
  }

  function go(v) {
    const [a, tb] = v.split(':');
    if (tb) S.tab[a] = tb;
    if (location.hash.slice(1) !== a) location.hash = a;
    route();
  }

  function refresh() {
    RENDER[view]();
    if (stories.isActive()) stories.respot(false);
  }

  BW.getView = () => view;
  BW.go = go;
  BW.refresh = refresh;

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled) return;
    const a = el.dataset.act;
    const v = el.dataset.v;
    let k, o, p, b;

    switch (a) {
      case 'spd':
        setSpeed(+v);
        toast(+v ? `Plant running at ${v}× speed` : 'Plant paused');
        break;
      case 'bell':
        go('dashboard');
        setTimeout(() => $('#alerts').scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' }), 60);
        break;
      case 'stories':
        stories.renderStoryList();
        $('#dlgStory').showModal();
        break;
      case 'story':
        stories.startStory(v);
        break;
      case 'sback':
        stories.sback();
        break;
      case 'snext':
        stories.snext();
        break;
      case 'sdo':
        stories.sdo();
        break;
      case 'sexit':
        stories.exitStory();
        break;
      case 'reset':
        location.reload();
        break;
      case 'close':
        el.closest('dialog').close();
        break;
      case 'line':
        openLine(v);
        break;
      case 'fix':
        resolve(S.sel.line);
        renderLine();
        refresh();
        break;
      case 'stop': {
        const r = REASONS[+$('#lnR').value];
        stopLine(S.sel.line, { reason: r[0], key: r[1], minor: r[2] });
        renderLine();
        refresh();
        break;
      }
      case 'go':
      case 'tab':
        go(v);
        break;
      case 'grn':
        openGrn(v);
        break;
      case 'wo':
        S.sel.wo = v;
        renderGantt();
        renderWo();
        renderWoT();
        break;
      case 'newwo':
        $('#woSku').value = 'MG200T';
        $('#woQty').value = 4000;
        woPlan();
        $('#dlgWo').showModal();
        break;
      case 'wopo':
        getWoP().short.forEach(c => {
          if (!openPO(c)) createPO(c, suggestQty(c));
        });
        woPlan();
        toast('Purchase orders sent for the shortages');
        break;
      case 'po':
        p = createPO(v, suggestQty(v));
        toast(`${p.id} sent to ${INV[v][8]}`);
        renderInvT();
        break;
      case 'mrppo': {
        const m = mrp().find(x => x.c === v);
        p = createPO(v, m.sug);
        toast(`${p.id} sent to ${INV[v][8]}`);
        renderMrp();
        break;
      }
      case 'poall': {
        const m = mrp().filter(x => x.sug > 0);
        m.forEach(x => createPO(x.c, x.sug));
        toast(`${m.length} purchase orders sent`);
        renderMrp();
        break;
      }
      case 'ship':
        p = S.pos.find(x => x.id === v);
        p.status = 'transit';
        p.eta = Math.min(p.eta, now() + 40 * 6e4);
        feed('gate', `${p.id} shipped by ${INV[p.code][8]}, ETA ${hmMs(p.eta)}`, 'info');
        renderProcure();
        break;
      case 'grnrej':
        p = S.pos.find(x => x.id === S.sel.grn);
        p.status = 'rejected';
        feed('gate', `${p.id} rejected at incoming QC and returned to ${INV[p.code][8]}`, 'bad');
        $('#dlgGrn').close();
        toast(`${p.id} load rejected`);
        refresh();
        break;
      case 'sku':
        S.sel.sku = v;
        renderRecipe();
        break;
      case 'filt':
        S.sel.filt = v;
        go('inventory');
        break;
      case 'batch':
        S.sel.batch = v;
        renderQ();
        break;
      case 'qb':
        S.sel.batch = v;
        go('quality');
        break;
      case 'rel':
        release(curBatch());
        renderQ();
        break;
      case 'hold':
        b = curBatch();
        b.status = 'hold';
        b.note = b.note || 'Held by QA for review';
        {
          const f = S.fg.find(x => x.lot === b.lot);
          if (f) f.status = 'q';
        }
        feed('qc', `${b.lot} placed on hold`, 'bad');
        renderQ();
        break;
      case 'devnew':
        openDev(curBatch(), 'Out-of-spec result at release', 'Under investigation', 'To be agreed at QA review');
        renderQ();
        break;
      case 'devclose': {
        const d = S.devs.find(x => x.id === v);
        d.status = 'closed';
        feed('qc', `${d.id} closed with CAPA: ${d.capa}`, 'ok');
        renderQ();
        break;
      }
      case 'spcsku':
        S.sel.spcSku = v;
        if (!RECIPES[SKUS[v].rec].co2 && S.sel.spcPar === 'co2') S.sel.spcPar = 'brix';
        renderSpcCtl();
        drawSpc();
        break;
      case 'spcpar':
        S.sel.spcPar = v;
        renderSpcCtl();
        drawSpc();
        break;
      case 'trace':
      case 'lot':
        S.sel.lot = v;
        go('trace');
        break;
      case 'block':
        blockLot(v);
        renderTrace();
        break;
      case 'copy':
        copyList(v);
        break;
      case 'alloc': {
        o = S.orders.find(x => x.id === v);
        const sh = allocate(o);
        toast(sh.length ? `${o.id} part allocated, ${fmt(sh.reduce((s, x) => s + x.need, 0))} cases still open` : `${o.id} allocated from the oldest lots first`);
        renderSales();
        break;
      }
      case 'disp': {
        o = S.orders.find(x => x.id === v);
        const iv = dispatch(o);
        toast(`${o.id} dispatched on ${iv.dn}, invoice ${iv.id}`);
        renderSales();
        break;
      }
      case 'inv':
        openInv(v);
        break;
      case 'assign':
        k = S.tickets.find(x => x.id === v);
        assign(k);
        renderMaint();
        break;
      case 'tclose':
        k = S.tickets.find(x => x.id === v);
        closeTicket(k);
        renderMaint();
        break;
      case 'tstart':
        k = S.tickets.find(x => x.id === v);
        k.opened = now();
        assign(k);
        renderMaint();
        break;
      case 'pmplan': {
        const as = ASSET(v);
        k = BW.sim.newTicket(as[1], as[0], 'Preventive', PMTASK[as[0]] || 'Routine service');
        k.status = 'planned';
        k.opened = now() + Math.max(1, hrsLeft(as)) * 36e5;
        feed('maint', `${k.id} planned for ${as[2].toLowerCase()}`, 'info');
        renderMaint();
        break;
      }
      case 'spare': {
        const s = S.spares[+v];
        s[2] += s[3] * 2;
        feed('stock', `Spare reordered and issued from central stores: ${s[0]}`, 'ok');
        renderMaint();
        break;
      }
      case 'fline':
        S.sel.floor = v;
        S.flStop = false;
        renderFloor();
        break;
      case 'flstop':
        S.flStop = true;
        renderFloor();
        break;
      case 'flx':
        S.flStop = false;
        renderFloor();
        break;
      case 'flr': {
        const r = REASONS[+v];
        stopLine(S.sel.floor, { reason: r[0], key: r[1], minor: r[2] });
        S.flStop = false;
        toast(r[2] ? 'Minor stop logged' : 'Stop logged and maintenance ticket opened');
        renderFloor();
        break;
      }
      case 'flgo':
        resolve(S.sel.floor);
        renderFloor();
        break;
      case 'flsample': {
        const l = LN(S.sel.floor);
        const bb = curB(l.id, T());
        if (!bb || bb.type !== 'wo') break;
        const vv = {
          brix: parseFloat($('#fsB').value),
          co2: $('#fsC') ? parseFloat($('#fsC').value) : null,
          fill: parseFloat($('#fsF').value)
        };
        toast(sample(l, bb, now(), vv, 'Tablet') ? 'Sample logged: in spec' : 'Sample out of spec: QA alerted');
        break;
      }
      case 'flnote':
        feed('line', `${LN(S.sel.floor).name} handover note saved`, 'info');
        toast('Handover note saved');
        break;
    }

    if (stories.isActive() && !['sdo', 'snext', 'sback', 'story'].includes(a)) {
      stories.respot(false);
    }
  });

  $('#woForm').addEventListener('input', woPlan);
  $('#woForm').addEventListener('submit', e => {
    e.preventDefault();
    woPlan();
    const woP = getWoP();
    if (woP.q < 100) return;
    const id = addWO(woP.sku, woP.q);
    if (woP.short.length) S.shortWO.push({ id, codes: woP.short });
    S.sel.wo = id;
    $('#dlgWo').close();
    feed('line', `${id} released to ${woP.l.name}: ${fmt(woP.q)} cases of ${SKUS[woP.sku].s}`, 'info');
    renderProd();
    const b = sched().find(x => x.id === id);
    const g = $('#gw');
    toast(`${id} released to ${woP.l.name}, starts ${when(b.start)}`);
    g.scrollLeft = Math.max(0, 84 + (g.scrollWidth - 84) * Math.min(b.start, SPAN) / SPAN - g.clientWidth / 2);
  });

  $('#grnF').addEventListener('input', grnEval);
  $('#grnF').addEventListener('change', grnEval);
  $('#grnF').addEventListener('submit', e => {
    e.preventDefault();
    if (!grnEval()) return;
    const p = S.pos.find(x => x.id === S.sel.grn);
    receivePO(p, +$('#grnQ').value);
    $('#dlgGrn').close();
    toast(`${p.id} received, lot ${p.lot}`);
    stories.onGrnAccepted();
    refresh();
  });

  $('#rL').addEventListener('input', renderRecipe);
  $('#iS').addEventListener('input', renderInvT);

  $('#qDetail').addEventListener('input', e => {
    const k = e.target.dataset.k;
    if (!k) return;
    curBatch().r[k] = parseFloat(e.target.value);
    qEval();
  });
  $('#qDetail').addEventListener('change', e => {
    if (e.target.id === 'q-micro') {
      curBatch().micro = e.target.value;
      qEval();
    }
  });

  $('#tForm').addEventListener('submit', e => {
    e.preventDefault();
    S.sel.lot = $('#tLot').value.trim();
    renderTrace();
  });

  $('#flScr').addEventListener('change', e => {
    const c = e.target.dataset.ck;
    if (c == null) return;
    const key = e.target.dataset.key;
    const l = S.check[key] || (S.check[key] = []);
    if (e.target.checked) {
      if (!l.includes(+c)) l.push(+c);
    } else {
      l.splice(l.indexOf(+c), 1);
    }
    $('#flCk').textContent = `${l.length} of ${CHECK.length} done`;
    if (l.length === CHECK.length) feed('line', `${LN(S.sel.floor).name} changeover checklist complete`, 'ok');
  });

  $('#flScr').addEventListener('input', e => {
    if (e.target.id === 'flN') S.notes[S.sel.floor] = e.target.value;
  });

  $('#randEv').addEventListener('change', e => {
    S.rand = e.target.checked;
    toast(S.rand ? 'Random plant events on' : 'Random plant events off');
  });

  $$('dialog').forEach(d =>
    d.addEventListener('click', e => {
      if (e.target === d) d.close();
    })
  );

  let n = 0;

  function tick() {
    engine();
    n++;
    const t = T();
    const d = new Date(now());
    $('#hDate').textContent = d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
    $('#hTime').textContent = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    $('#hShift').textContent = shiftOf(t);

    BW.pJit = {};
    LINES.forEach(l => (BW.pJit[l.id] = .985 + rnd() * .03));

    const s = LINES.map(l => info(l, t).st).join();
    const ch = s !== sig;
    sig = s;
    const al = BW.views.dashboard.alertList();
    $('#bellN').textContent = al.length;

    const fast = !CLK.paused && CLK.sp >= 10;
    if (view === 'dashboard') {
      updDash();
      if (ch) drawMap();
      if (ch || n % 3 === 0) {
        renderAlerts(al);
        renderFeed();
        renderDue();
      }
    } else if (view === 'planning') {
      if (S.tab.planning === 'schedule' && (ch || n % (fast ? 3 : 20) === 0)) {
        renderGantt();
        renderWoT();
      } else if (S.tab.planning === 'mrp' && n % 10 === 0) {
        renderMrp();
      }
    } else if (view === 'exec') {
      if (n % 5 === 0) renderExec();
    } else if (view === 'inventory') {
      if (n % 2 === 0) renderTanks();
      if (n % 12 === 0) renderInvT();
    } else if (view === 'procure') {
      if (n % 3 === 0) renderProcure();
    } else if (view === 'quality') {
      if (n % 3 === 0) renderSamp();
      if (n % 9 === 0) drawSpc();
    } else if (view === 'maint') {
      if (n % 3 === 0) renderMaint();
    } else if (view === 'sales') {
      if (n % 5 === 0) renderSales();
    } else if (view === 'floor') {
      updFloor();
    }

    if ($('#dlgLine').open && n % 5 === 0 && !$('#lnR')) renderLine();
    if (stories.isActive()) {
      stories.respot(false);
      if (n % 3 === 0) stories.renderStoryBar();
    }
    if (T() >= 35.9 && !CLK.paused) {
      setSpeed(0);
      toast('End of the 36-hour plan. Reset the demo from Client stories to start again.');
    }
  }

  /* ================= boot ================= */
  [
    [-96, 'line', 'Shift handover complete: four lines staffed, no open safety items', 'ok'],
    [-81, 'maint', 'PM completed on A-904 boiler, 2.5 h', 'ok'],
    [-63, 'stock', 'Batch SY-411 released by QA into ST-02', 'ok'],
    [-44, 'sales', 'New order SO-8845 from Vidarbha Beverages Depot via the distributor app', 'info'],
    [-31, 'line', 'Line 2 minor stop, 3 min: can jam on conveyor', 'warn'],
    [-22, 'qc', 'Line 1 sample Cola 300: all checks in spec', 'ok'],
    [-8, 'gate', 'PO-4462 sugar truck left Sweetfield Sugars, on schedule', 'info']
  ].forEach(([m, k, t, l]) => feed(k, t, l, T0 + m * 6e4));

  {
    const t = T();
    const bb = ['L4', 'L1', 'L2', 'L3'].map(id => curB(id, t)).find(x => x && x.type === 'wo' && t - x.start > .3 && x.start + x.dur - t > .5);
    if (bb) {
      stopLine(bb.line, {
        reason: {
          L4: 'Crowner jam at filler outfeed',
          L1: 'Capper chuck fault',
          L2: 'Seamer jam at can infeed',
          L3: 'Straw applicator fault'
        }[bb.line],
        key: 'cap',
        since: now() - 14 * 6e4
      });
    }
  }

  setSpeed(1);
  const roMap = new ResizeObserver(() => {
    if (view === 'dashboard') drawMap();
  });
  roMap.observe($('#mapW'));
  const roSpc = new ResizeObserver(() => {
    if (view === 'quality') drawSpc();
  });
  roSpc.observe($('#spcW'));

  window.addEventListener('hashchange', route);
  route();
  tick();
  setInterval(tick, 1000);
  requestAnimationFrame(loop);

  let auto = 'on';
  try { auto = localStorage.getItem('bw2-story') || 'on'; } catch (e) {}
  if (auto !== 'off') stories.startStory('tour');
})(window.BW = window.BW || {});
