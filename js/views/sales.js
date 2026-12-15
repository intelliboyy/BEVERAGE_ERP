(function (BW) {
  'use strict';

  const { $, esc, fmt, dec, inr, cr, chip, K } = BW.utils;
  const { now, ws, dY, T, hmMs, dayDiff, whenMs, when, dueTxt } = BW.clock;
  const { SKUS } = BW.data;
  const { S, ids, feed } = BW.state;
  const { sched, made, endOf, stat, tabs } = BW.schedule;
  const { oCases, oVal } = BW.views.dashboard;

  function allocate(o) {
    const short = [];
    o.lines.forEach(ln => {
      let need = ln.cases - o.alloc.filter(a => a.sku === ln.sku).reduce((s, a) => s + a.cases, 0);
      S.fg
        .filter(f => f.sku === ln.sku && f.status === 'avail' && f.cases > 0)
        .sort((a, b) => a.made - b.made)
        .forEach(f => {
          if (need <= 0) return;
          const x = Math.min(need, f.cases);
          f.cases -= x;
          f.alloc += x;
          const e = o.alloc.find(a => a.lot === f.lot);
          if (e) e.cases += x;
          else o.alloc.push({ sku: ln.sku, lot: f.lot, cases: x });
          need -= x;
        });
      if (need > 0) short.push({ sku: ln.sku, need });
    });
    o.short = short;
    o.status = short.length ? 'short' : 'allocated';
    feed('sales', `${o.id} ${short.length ? 'part allocated' : 'allocated'} from the oldest lots first`, short.length ? 'warn' : 'ok');
    return short;
  }

  function dispatch(o) {
    const dn = 'DN-' + ids.dn++;
    o.alloc.forEach(a => {
      const f = S.fg.find(x => x.lot === a.lot);
      f.alloc -= a.cases;
      f.ships.push({ to: o.to + ', ' + o.city, cases: a.cases, dn, date: now() });
    });
    o.status = 'dispatched';
    o.dn = dn;

    const lines = o.lines
      .map(l => ({ sku: l.sku, cases: o.alloc.filter(a => a.sku === l.sku).reduce((s, a) => s + a.cases, 0) }))
      .filter(l => l.cases > 0);
    const inv = {
      id: 'INV/26-27/' + ids.inv++,
      so: o.id,
      to: o.to,
      city: o.city,
      date: now(),
      lines,
      ewb: 'EWB-0' + (840 + S.invoices.length),
      dn,
      veh: 'Truck T-' + String(4 + S.invoices.length % 9).padStart(2, '0'),
      today: true
    };
    S.invoices.unshift(inv);
    o.inv = inv.id;

    const jj = lines.find(l => l.sku === 'JJ250G');
    if (jj) {
      const e = S.empties[o.to] || (S.empties[o.to] = { out: 0, ret: 0, rate: 90, brk: 1.5 });
      e.out += jj.cases * 24;
    }
    feed('sales', `${o.id} dispatched on ${dn} with invoice ${inv.id}: ${fmt(lines.reduce((s, l) => s + l.cases, 0))} cases to ${o.to}`, 'ok');
    return inv;
  }

  const invTot = i => {
    const tx = i.lines.reduce((a, l) => a + l.cases * SKUS[l.sku].price, 0);
    const g = i.lines.reduce((a, l) => a + l.cases * SKUS[l.sku].price * SKUS[l.sku].gst / 100, 0);
    return { tx, g, tot: tx + g };
  };

  function atp(o) {
    const cut = (o.due - ws.getTime()) / 36e5 + 18;
    const t = T();
    const idx = S.orders.indexOf(o);
    return o.lines
      .map(ln => {
        const need = ln.cases - o.alloc.filter(a => a.sku === ln.sku).reduce((s, a) => s + a.cases, 0);
        if (need <= 0) return null;
        const free = S.fg.filter(f => f.sku === ln.sku && f.status === 'avail').reduce((s, f) => s + f.cases, 0);
        const ahead = S.orders
          .filter((x, j) => x !== o && x.status !== 'dispatched' && (x.due < o.due || (x.due === o.due && j < idx)))
          .reduce(
            (s, x) =>
              s +
              x.lines.filter(l => l.sku === ln.sku).reduce((a, l) => a + l.cases, 0) -
              x.alloc.filter(a => a.sku === ln.sku).reduce((a, b) => a + b.cases, 0),
            0
          );
        const nw = Math.max(0, Math.min(need, free - ahead));
        const wos = sched().filter(b => b.type === 'wo' && b.sku === ln.sku && endOf(b) <= cut && stat(b, t) !== 'done');
        const prod = wos.reduce((s, b) => s + b.qty - made(b, t), 0);
        const fromP = Math.min(need - nw, Math.max(0, prod));
        return { sku: ln.sku, need, now: nw, fromP, wo: wos.at(-1), gap: need - nw - fromP };
      })
      .filter(Boolean);
  }

  function atpTxt(o) {
    return atp(o)
      .map(x => `<span style="display:block">${SKUS[x.sku].s}: ${fmt(x.now)} now${x.fromP ? `, ${fmt(x.fromP)} from ${x.wo.id} by ${when(endOf(x.wo))}` : ''}${x.gap ? `, <span class="neg">${fmt(x.gap)} uncovered</span>` : ''}</span>`)
      .join('');
  }

  function shortMsg(o) {
    return o.short
      .map(x => {
        const t = T();
        const q = S.fg.find(f => f.sku === x.sku && f.status === 'q' && f.cases > 0);
        const w = sched().filter(b => b.type === 'wo' && b.sku === x.sku && stat(b, t) !== 'done').at(-1);
        return `<p class="note">Open: ${fmt(x.need)} cases of ${SKUS[x.sku].s}. ${w ? `${w.id} covers it by ${when(endOf(w))}.` : ''}${q ? ` Lot ${q.lot} (${fmt(q.cases)} cases) is in QC. <button class="lnk" data-act="qb" data-v="${q.lot}">Open in Quality</button>` : ''}</p>`;
      })
      .join('');
  }

  function renderSales() {
    const open = S.orders.filter(o => o.status !== 'dispatched');
    const soon = open.filter(o => dayDiff(o.due) <= 1);
    const invT = S.invoices.filter(i => i.today).reduce((a, i) => a + invTot(i).tot, 0);
    const out = Object.values(S.empties).reduce((a, e) => a + e.out, 0);

    $('#sK').innerHTML = K([
      ['Open order value', cr(open.reduce((s, o) => s + oVal(o), 0)), open.length + ' orders'],
      ['Cases to ship in 48 hours', fmt(soon.reduce((s, o) => s + oCases(o), 0)), new Set(soon.map(o => o.to)).size + ' distributors'],
      ['Invoiced today, with GST', inr(invT), S.invoices.filter(i => i.today).length + ' invoices'],
      ['Returnable bottles in trade', fmt(out), 'deposit ₹4 a bottle']
    ]);

    const tb = S.tab.sales;
    tabs('#slTabs', 'sales', [
      ['orders', 'Orders'],
      ['dispatch', 'Dispatch and invoices'],
      ['empties', 'Returnable empties']
    ]);
    ['orders', 'dispatch', 'empties'].forEach(k => ($('#sl-' + k).hidden = k !== tb));

    if (tb === 'orders') {
      $('#oT').innerHTML =
        `<thead><tr><th>Order</th><th>Distributor</th><th>Lines</th><th class="n">Value</th><th>Due</th><th>Available to promise</th><th>Status</th><th></th></tr></thead>` +
        `<tbody>${[...S.orders].reverse().map(o => `<tr id="or-${o.id}"><td><b>${o.id}</b>${o.rush ? '<span class="chip bad">Rush</span>' : ''}<span class="code">${o.src}</span></td><td>${esc(o.to)}<span class="code">${esc(o.city)}</span></td><td>${o.lines.map(l => `${SKUS[l.sku].s} × ${fmt(l.cases)}`).join('<br>')}</td><td class="n">${inr(oVal(o))}</td><td>${dueTxt(o.due)}</td><td id="atp-${o.id}">${['new', 'short'].includes(o.status) ? atpTxt(o) : o.alloc.length ? `<span class="code">From ${o.alloc.map(a => a.lot + ' × ' + fmt(a.cases)).join(', ')}</span>` : ''}</td><td>${chip(o.status)}${o.status === 'short' ? shortMsg(o) : ''}${o.inv ? `<span class="code">${o.dn}, ${o.inv}</span>` : ''}</td><td>${['new', 'short'].includes(o.status) ? `<button class="btn sm pri" data-act="alloc" data-v="${o.id}">${o.status === 'short' ? 'Retry' : 'Allocate'}</button>` : o.status === 'allocated' ? `<button class="btn sm" data-act="disp" data-v="${o.id}">Dispatch</button>` : ''}</td></tr>`).join('')}</tbody>`;
    }

    if (tb === 'dispatch') {
      const load = S.orders.filter(o => o.status === 'allocated');
      const dep = S.invoices.filter(i => i.today);
      $('#dockT').innerHTML =
        `<thead><tr><th>Dock</th><th>Truck</th><th>Order</th><th>Distributor</th><th class="n">Cases</th><th>Status</th><th></th></tr></thead>` +
        `<tbody>${[
          ...load.map((o, i) => `<tr><td>Dock ${i % 3 + 1}</td><td>Truck T-${String(11 + i).padStart(2, '0')}</td><td><b>${o.id}</b></td><td>${esc(o.to)}</td><td class="n">${fmt(oCases(o))}</td><td>${chip('loading')}</td><td><button class="btn sm pri" data-act="disp" data-v="${o.id}">Dispatch</button></td></tr>`),
          ...dep.map(i => `<tr><td>Gate out ${hmMs(i.date)}</td><td>${i.veh}</td><td><b>${i.so}</b></td><td>${esc(i.to)}</td><td class="n">${fmt(i.lines.reduce((a, l) => a + l.cases, 0))}</td><td>${chip('departed')}</td><td></td></tr>`)
        ].join('') || '<tr><td colspan="7" class="sub">No trucks at the docks. Allocate an order to start loading.</td></tr>'}</tbody>`;

      $('#invT').innerHTML =
        `<thead><tr><th>Invoice</th><th>Order</th><th>Distributor</th><th class="n">Taxable</th><th class="n">GST</th><th class="n">Total</th><th>E-way bill</th><th></th></tr></thead>` +
        `<tbody>${S.invoices.map(i => {
          const v = invTot(i);
          return `<tr><td><b>${i.id}</b><span class="code">${whenMs(i.date)}</span></td><td>${i.so}</td><td>${esc(i.to)}</td><td class="n">${inr(v.tx)}</td><td class="n">${inr(v.g)}</td><td class="n"><b>${inr(v.tot)}</b></td><td>${i.ewb}</td><td><button class="btn sm" data-act="inv" data-v="${i.id}">View</button></td></tr>`;
        }).join('')}</tbody>`;
    }

    if (tb === 'empties') {
      const E = Object.entries(S.empties);
      const ret = E.reduce((a, [, e]) => a + e.ret, 0);
      const rate = E.reduce((a, [, e]) => a + e.rate * e.out, 0) / Math.max(1, out);
      $('#eK').innerHTML = K([
        ['Bottles in trade', fmt(out), 'returnable 250 ml glass'],
        ['Deposits held', inr(out * 4), '₹4 a bottle'],
        ['Returned, last 7 days', fmt(ret), 'bottles back to the plant'],
        ['Return rate', dec(rate, 1) + '%', 'weighted by bottles out']
      ]);
      $('#empT').innerHTML =
        `<thead><tr><th>Distributor</th><th class="n">Bottles out</th><th class="n">Returned, 7 days</th><th class="n">Return rate</th><th class="n">Breakage</th><th class="n">Deposit held</th></tr></thead>` +
        `<tbody>${E.sort((a, b) => b[1].out - a[1].out).map(([d, e]) => `<tr><td><b>${esc(d)}</b></td><td class="n">${fmt(e.out)}</td><td class="n">${fmt(e.ret)}</td><td class="n${e.rate < 88 ? ' neg' : ''}">${e.rate}%</td><td class="n${e.brk > 2 ? ' neg' : ''}">${dec(e.brk, 1)}%</td><td class="n">${inr(e.out * 4)}</td></tr>`).join('')}</tbody>`;
    }
  }

  function openInv(id) {
    const i = S.invoices.find(x => x.id === id);
    const v = invTot(i);
    $('#invBody').innerHTML =
      `<div class="dh"><div><h2>Tax invoice ${i.id}</h2><p class="sub">${dY(new Date(i.date))} · ${i.dn} · ${i.ewb} · ${i.veh}</p></div><span class="chip info">Sample</span></div>` +
      `<div class="invh"><div><span class="code">From</span><b>Monsoon Springs Beverages</b>Plant 1, Maharashtra<br>GSTIN: sample</div><div><span class="code">Bill to</span><b>${esc(i.to)}</b>${esc(i.city)}, Maharashtra<br>GSTIN: sample</div></div>` +
      `<div class="scroll"><table><thead><tr><th>Product</th><th>HSN</th><th class="n">Cases</th><th class="n">Rate</th><th class="n">Taxable</th><th class="n">CGST</th><th class="n">SGST</th></tr></thead><tbody>${i.lines.map(l => {
        const s = SKUS[l.sku];
        const tx = l.cases * s.price;
        const g = tx * s.gst / 200;
        return `<tr><td>${esc(s.n)}</td><td>${s.hsn}</td><td class="n">${fmt(l.cases)}</td><td class="n">${inr(s.price)}</td><td class="n">${inr(tx)}</td><td class="n">${inr(g)}<span class="code">${s.gst / 2}%</span></td><td class="n">${inr(g)}<span class="code">${s.gst / 2}%</span></td></tr>`;
      }).join('')}</tbody></table></div>` +
      `<dl class="facts"><div><dt>Taxable value</dt><dd>${inr(v.tx)}</dd></div><div><dt>GST</dt><dd>${inr(v.g)}</dd></div><div><dt>Invoice total</dt><dd>${inr(v.tot)}</dd></div></dl>` +
      `<p class="note">Intra-state supply. GST from Notification 9/2025-Central Tax (Rate). Sample document for demonstration only.</p>` +
      `<div class="acts" style="justify-content:flex-end"><button class="btn" data-act="close">Close</button></div>`;
    $('#dlgInv').showModal();
  }

  BW.views = BW.views || {};
  BW.views.sales = { allocate, dispatch, invTot, atp, atpTxt, shortMsg, renderSales, openInv };
})(window.BW = window.BW || {});
