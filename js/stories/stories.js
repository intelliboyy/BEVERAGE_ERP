(function (BW) {
  'use strict';

  const { $, $$, esc, fmt, reduce, ST, toast } = BW.utils;
  const { now, T, hmMs, dueTxt } = BW.clock;
  const { LINES, LN } = BW.data;
  const { S, feed } = BW.state;
  const { sched, curB, addWO, openPO } = BW.schedule;
  const { stopLine, resolve, closeTicket, assign, createPO, receivePO, newOrder } = BW.sim;

  let SL = 'L4';
  let lastTk = null;
  let RO = null;
  let RW = null;
  let PP = null;
  let QD = null;

  const rq = () => {
    if (RW) return sched().find(b => b.id === RW)?.qty || 3000;
    const x = RO && BW.views.sales.atp(RO)[0];
    return Math.max(3000, Math.ceil(((x && x.gap) || 0) / 500) * 500);
  };
  const QL = () => S.batches.find(b => b.sku === 'LM330C')?.lot;

  function storyLine(p) {
    const t = T();
    const ok = id => {
      const b = curB(id, t);
      return b && b.type === 'wo' && (!S.down[id] || !S.down[id].minor);
    };
    return ok(p) ? p : LINES.map(l => l.id).find(ok) || p;
  }

  function ensureDown(id) {
    const d = S.down[id];
    if (d && d.minor) resolve(id);
    if (!S.down[id]) {
      stopLine(id, {
        reason: {
          L4: 'Crowner jam at filler outfeed',
          L1: 'Capper chuck fault',
          L2: 'Seamer jam at can infeed',
          L3: 'Straw applicator fault'
        }[id],
        key: 'cap',
        since: now() - 6 * 6e4
      });
    }
    lastTk = S.down[id]?.ticket || lastTk;
  }

  const STORIES = [
    {
      id: 'tour',
      title: 'Quick tour of every module',
      sub: 'Twelve stops, one per screen. About five minutes.',
      steps: [
        { v: 'dashboard', sel: '#mapW', t: 'Plant live. Four filling lines run like metro lines from the syrup room to the warehouse. Counters, OEE and the activity feed update by themselves. Try 60× in the top bar.' },
        { v: 'exec', sel: '#exK', t: 'Executive view: revenue, margin and cost variance month to date, plus utilities per litre. No month-end spreadsheet.' },
        { v: 'planning:schedule', sel: '#gw', t: 'Planning: a 36-hour schedule across three shifts with CIP and changeovers. New work orders check every component before release.' },
        { v: 'planning:mrp', sel: '#mrpT', t: 'MRP nets the schedule and the next two days of the master plan against stock and open purchase orders, with order-by dates from supplier lead times.' },
        { v: 'recipes', sel: '#rLiq', t: 'Recipes scale to any batch. Packaging, cost per case, margin, nutrition and GST classification all come from one formulation.' },
        { v: 'inventory', sel: '#tanks', t: 'Tanks drain as the lines run and refill when the syrup room batches. Stock is by lot, with expiry and reorder points.' },
        { v: 'procure', sel: '#inb', t: 'Procurement tracks trucks to the gate. Goods receipt runs incoming QC before any stock is posted.' },
        { v: 'quality', sel: '#qDetail', t: 'Quality: lots release only when every check is in spec and micro is clear. In-line samples and control charts update live.' },
        { v: 'maint', sel: '#tkT', t: 'Maintenance: machine stops open breakdown tickets by themselves. MTBF, MTTR and preventive plans run on real runtime.' },
        { v: 'trace', sel: '.tr3', t: 'Traceability: from a finished lot back to every input lot and forward to every distributor, with a mock recall.' },
        { v: 'sales:orders', sel: '#oT', t: 'Sales: available-to-promise on every order, oldest-first allocation, GST invoices with e-way bills, and returnable empties.' },
        { v: 'floor', sel: '#floorTab', t: 'The shop-floor tablet: operators stop and restart lines, log samples and tick changeover checklists. All of it lands in the ERP live.' }
      ]
    },
    {
      id: 'break',
      title: 'A breakdown on the glass line',
      sub: 'Stop, automatic ticket, repair and the OEE impact.',
      steps: [
        {
          v: 'dashboard',
          pre() { SL = storyLine('L4'); ensureDown(SL); },
          sel: () => `.lc[data-v="${SL}"]`,
          t: () => `${LN(SL).name} has stopped: ${S.down[SL]?.reason.toLowerCase() || 'a machine fault'}. The stop, its reason and the work order were logged automatically.`
        },
        {
          v: 'maint',
          pre() { lastTk = S.down[SL]?.ticket || lastTk; },
          sel: () => '#tk-' + lastTk,
          t: () => `Maintenance already has breakdown ticket ${lastTk}. The asset, line and critical spares are on it.`,
          act() { const k = S.tickets.find(x => x.id === lastTk); if (k && k.status === 'open') assign(k, 'R. Patil'); },
          btn: 'Assign a technician'
        },
        {
          v: 'maint',
          sel: () => '#tk-' + lastTk,
          t: 'The technician clears the jam and closes the ticket. The line restarts, and downtime and repair time are captured.',
          act() { const k = S.tickets.find(x => x.id === lastTk); if (k && k.status !== 'closed') closeTicket(k); },
          btn: 'Close the ticket'
        },
        {
          v: 'dashboard',
          sel: () => `.lc[data-v="${SL}"]`,
          t: () => `${LN(SL).name} is running again. Availability already carries the lost minutes, so the shift report needs no spreadsheet.`
        },
        {
          v: 'floor',
          pre() { S.sel.floor = SL; },
          sel: '#floorTab',
          t: 'Operators see the same line on their tablet and log stops, samples and handover notes themselves.'
        }
      ]
    },
    {
      id: 'rush',
      title: 'A rush order from modern trade',
      sub: 'Available-to-promise, a new production run and a confirmed order.',
      steps: [
        {
          v: 'sales:orders',
          pre() {
            const o2 = S.orders.find(x => x.id === 'SO-8842');
            if (o2 && o2.status === 'new') BW.views.sales.allocate(o2);
            if (!RO) {
              RO = newOrder(now(), { d: 1, lines: [['LM330C', 1e6]], off: 1, rush: true, quiet: true });
              const x = BW.views.sales.atp(RO)[0];
              RO.lines[0].cases = Math.max(6000, Math.ceil((x.now + x.fromP + 2200) / 500) * 500);
              feed('sales', `Rush order ${RO.id} from ${RO.to}: ${fmt(RO.lines[0].cases)} cases of lemon soda for tomorrow`, 'warn');
            }
          },
          sel: () => '#or-' + RO.id,
          t: () => `A rush order lands from the distributor app: ${RO.id}, ${fmt(RO.lines[0].cases)} cases of lemon soda for tomorrow.`
        },
        {
          v: 'sales:orders',
          sel: () => '#atp-' + RO.id,
          t: () => {
            const a = BW.views.sales.atp(RO)[0];
            return a
              ? `Available-to-promise: ${fmt(a.now)} cases from free stock now${a.fromP ? `, ${fmt(a.fromP)} from production` : ''}${a.gap ? `, and ${fmt(a.gap)} with no production planned` : ''}.`
              : 'The order is fully covered.';
          }
        },
        {
          v: 'planning:schedule',
          sel: () => `.blk[data-v="${RW}"]`,
          t: () => `The planner adds a ${fmt(rq())}-case lemon run on Line 2 after the overnight maintenance window. The material check passes, so it releases straight away.`,
          act() {
            if (!RW) {
              RW = addWO('LM330C', rq());
              S.sel.wo = RW;
              feed('line', `${RW} released to Line 2 for ${RO.id}`, 'info');
            }
          },
          btn: 'Add the run'
        },
        {
          v: 'sales:orders',
          sel: () => '#or-' + RO.id,
          t: () => `${RO.id} is confirmed: free stock allocated oldest-first now, and the balance promised from ${RW || 'the new run'}.`,
          act() { if (RO.status === 'new') BW.views.sales.allocate(RO); },
          btn: 'Allocate and confirm'
        }
      ]
    },
    {
      id: 'pulp',
      title: 'Mango pulp runs short',
      sub: 'MRP suggestion, purchase order, truck at the gate, incoming QC and stock.',
      steps: [
        {
          v: 'planning:mrp',
          sel: '#mrp-MPP',
          t: () => {
            const m = BW.views.planning.mrp().find(x => x.c === 'MPP');
            return m.sug
              ? `MRP nets the next two days of mango runs against stock and open orders. Pulp is short: it suggests ${fmt(m.sug)} kg from Pulpco Foods, ${m.late ? 'already inside the 3-day lead time' : 'to order by ' + dueTxt(m.by).toLowerCase()}.`
              : 'MRP shows mango pulp covered: an order is already open.';
          }
        },
        {
          v: 'procure',
          sel: () => '#po-' + (PP ? PP.id : ''),
          t: () => `One tap turns the suggestion into ${PP ? PP.id : 'a purchase order'} to Pulpco Foods.`,
          act() {
            const m = BW.views.planning.mrp().find(x => x.c === 'MPP');
            PP = openPO('MPP') || createPO('MPP', m.sug || 15000);
          },
          btn: 'Create the PO'
        },
        {
          v: 'procure',
          sel: () => '#po-' + (PP ? PP.id : ''),
          t: 'Pulpco confirms dispatch. The truck’s arrival time is tracked against the order.',
          act() {
            if (PP.status === 'sent') {
              PP.status = 'transit';
              PP.eta = now() + 20 * 6e4;
              feed('gate', `${PP.id} shipped by Pulpco Foods, ETA ${hmMs(PP.eta)}`, 'info');
            }
          },
          btn: 'Supplier ships'
        },
        {
          v: 'procure',
          sel: '#inb',
          t: 'The truck reaches the gate. Stores opens the goods receipt and QA samples the pulp.',
          act() {
            if (PP.status === 'transit' || PP.status === 'sent') {
              PP.status = 'gate';
              PP.eta = now();
              feed('gate', `Truck for ${PP.id} at the gate: mango pulp`, 'warn');
            }
          },
          btn: 'Truck arrives'
        },
        {
          v: 'procure',
          sel: () => '#po-' + (PP ? PP.id : ''),
          t: 'Incoming QC checks Brix, acidity and micro on the pulp. Accept it and the stock posts with a new lot number, and the mango work orders are no longer short.',
          act() { BW.views.procurement.openGrn(PP.id); },
          skip() {
            if (PP.status !== 'received') {
              if (PP.status !== 'gate') PP.status = 'gate';
              receivePO(PP, PP.qty);
            }
          },
          btn: 'Open goods receipt'
        },
        {
          v: 'inventory',
          pre() { S.sel.filt = 'raw'; },
          sel: '#inv-MPP',
          t: 'Inventory shows the new lot straight away, and MRP stops asking for pulp.'
        }
      ]
    },
    {
      id: 'qc',
      title: 'A batch fails on CO₂',
      sub: 'QC hold, deviation, retest, release and the orders it unblocks.',
      steps: [
        {
          v: 'quality',
          pre() { S.sel.batch = QL(); },
          sel: '#qDetail',
          t: () => {
            const b = S.batches.find(x => x.lot === QL());
            return `Lemon soda lot ${b.lot} is ${ST[b.status][0].toLowerCase()}: 3 of 12 samples were low on CO₂. ${fmt(b.cases)} cases cannot ship until it is resolved.`;
          }
        },
        {
          v: 'quality',
          sel: '#devT',
          t: () => `QA opens deviation ${QD || ''}: root cause carbonator pressure drift, with a CAPA owner and due date.`.replace('deviation :', 'a deviation:'),
          act() {
            const b = S.batches.find(x => x.lot === QL());
            QD = b.dev || BW.views.quality.openDev(b, 'CO₂ below spec on 3 of 12 samples', 'Carbonator pressure drift on Line 2', 'Pressure alarm limit tightened; daily calibration check');
          },
          btn: 'Open a deviation'
        },
        {
          v: 'quality',
          pre() { S.sel.batch = QL(); },
          sel: '#q-co2',
          t: 'The retest on retained samples reads 3.08 vol, inside spec.',
          act() {
            const b = S.batches.find(x => x.lot === QL());
            b.r.co2 = 3.08;
            b.note = 'Retest passed on retained samples';
          },
          btn: 'Enter the retest'
        },
        {
          v: 'quality',
          sel: '#qRel',
          t: 'Release the lot. Its cases become sellable, and the deviation stays linked to the batch record.',
          act() {
            const b = S.batches.find(x => x.lot === QL());
            if (b.status !== 'released') BW.views.quality.release(b);
          },
          btn: 'Release the lot'
        },
        {
          v: 'sales:orders',
          sel: '#oT',
          t: 'Orders waiting on lemon soda can now be allocated from the released lot.'
        }
      ]
    },
    {
      id: 'recall',
      title: 'A mock recall in two minutes',
      sub: 'Trace a shipped lot both ways, block stock, notify distributors.',
      steps: [
        {
          v: 'trace',
          pre() { S.sel.lot = S.fg[0].lot; },
          sel: '.tr3',
          t: () => `Cola lot ${S.fg[0].lot}: back to the sugar, concentrate, CO₂ and packaging lots inside it, and forward to every distributor that received it.`
        },
        {
          v: 'trace',
          sel: '#recall',
          t: () => {
            const f = S.fg[0];
            const sh = f.ships.reduce((a, x) => a + x.cases, 0);
            return `Mock recall: ${fmt(sh + f.cases + f.alloc)} cases made, ${fmt(f.cases + f.alloc)} still in our warehouse, ${fmt(sh)} shipped to ${new Set(f.ships.map(x => x.to)).size} distributors.`;
          }
        },
        {
          v: 'trace',
          sel: '#recall',
          t: 'Block the warehouse stock so nobody can pick it.',
          act() { if (S.fg[0].status !== 'blocked') BW.views.traceability.blockLot(S.fg[0].lot); },
          btn: 'Block the lot'
        },
        {
          v: 'trace',
          sel: '#cpBtn',
          t: 'Copy the distributor list, with cases and delivery notes, for the recall notice. Done in under two minutes.',
          act() { BW.views.traceability.copyList(S.fg[0].lot); },
          skip() {},
          btn: 'Copy the list'
        }
      ]
    },
    {
      id: 'month',
      title: 'Month-end on one screen',
      sub: 'Margin, cost variance, utilities and the season ahead.',
      steps: [
        { v: 'exec', sel: '#exK', t: () => $('#exHead').textContent + '. Revenue and volume update live as trucks dispatch.' },
        { v: 'exec', sel: '#exVar', t: 'Cost per case against standard, by product. Mango pulp and orange concentrate prices drive most of the gap.' },
        { v: 'exec', sel: '#exUtil', t: 'Utilities per 1,000 litres made, from today’s production: water, energy, CO₂ and effluent against target.' },
        { v: 'planning:capacity', sel: '#fc', t: () => $('#fHead').textContent + '. ' + $('#fNote').textContent }
      ]
    }
  ];

  let story = null;
  let stepI = 0;
  let stDone = {};

  function renderStoryList() {
    $('#storyList').innerHTML = STORIES
      .map(s => `<button data-act="story" data-v="${s.id}"><b>${esc(s.title)}</b><span>${esc(s.sub)} ${s.steps.length} steps.</span></button>`)
      .join('');
  }

  function startStory(id) {
    story = STORIES.find(s => s.id === id);
    stepI = 0;
    stDone = {};
    const d = $('#dlgStory');
    if (d.open) d.close();
    try { localStorage.setItem('bw2-story', 'on'); } catch (e) {}
    showStep();
  }

  function showStep() {
    const s = story.steps[stepI];
    s.pre && s.pre();
    BW.go(s.v);
    renderStoryBar();
    respot(true);
  }

  function renderStoryBar() {
    if (!story) {
      $('#story').hidden = true;
      return;
    }
    const s = story.steps[stepI];
    const can = s.act && !stDone[stepI];
    $('#story').hidden = false;
    $('#stT').textContent = story.title;
    $('#stN').textContent = `Step ${stepI + 1} of ${story.steps.length}`;
    $('#stX').textContent = typeof s.t === 'function' ? s.t() : s.t;
    $('#stB').disabled = stepI === 0;
    $('#stD').hidden = !can;
    if (can) $('#stD').textContent = s.btn || 'Do it';
    $('#stF').textContent = stepI === story.steps.length - 1 ? 'Finish' : 'Next';
    $('#stF').className = 'btn sm' + (can ? '' : ' pri');
  }

  function sdo() {
    const s = story.steps[stepI];
    if (s.act && !stDone[stepI]) {
      s.act();
      stDone[stepI] = 1;
      BW.refresh();
      renderStoryBar();
      respot(true);
    }
  }

  function snext() {
    const s = story.steps[stepI];
    if (s.act && !stDone[stepI]) {
      (s.skip || s.act)();
      stDone[stepI] = 1;
    }
    if (stepI < story.steps.length - 1) {
      stepI++;
      showStep();
    } else {
      exitStory();
      toast('Story finished. The plant keeps running.');
    }
  }

  function sback() {
    if (stepI > 0) {
      stepI--;
      showStep();
    }
  }

  function exitStory() {
    story = null;
    renderStoryBar();
    $$('.spot').forEach(e => e.classList.remove('spot'));
    try { localStorage.setItem('bw2-story', 'off'); } catch (e) {}
  }

  function respot(scroll) {
    $$('.spot').forEach(e => e.classList.remove('spot'));
    if (!story) return;
    const s = story.steps[stepI];
    const sel = typeof s.sel === 'function' ? s.sel() : s.sel;
    let el = null;
    try { el = sel && $(sel); } catch (e) {}
    if (!el) return;
    if (el.tagName === 'INPUT') el = el.closest('label') || el;
    el.classList.add('spot');
    if (scroll) setTimeout(() => el.scrollIntoView({ block: 'center', inline: 'center', behavior: reduce ? 'auto' : 'smooth' }), 40);
  }

  function onGrnAccepted() {
    if (!story) return;
    const s = story.steps[stepI];
    if (s.skip && s.act) stDone[stepI] = 1;
    renderStoryBar();
  }

  BW.stories = {
    STORIES,
    renderStoryList,
    startStory,
    showStep,
    renderStoryBar,
    sdo,
    snext,
    sback,
    exitStory,
    respot,
    onGrnAccepted,
    isActive: () => !!story
  };
})(window.BW = window.BW || {});
