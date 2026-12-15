(function (BW) {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[c]);

  const fmt = n => Math.round(n).toLocaleString('en-IN');
  const dec = (n, d) => Number(n).toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d });
  const inr = n => '₹' + fmt(n);
  const cr = n => '₹' + dec(n / 1e7, 2) + ' Cr';
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const rnd = Math.random;
  const g3 = () => rnd() + rnd() + rnd() - 1.5;
  let sd = 11;
  const srnd = () => (sd = sd * 16807 % 2147483647) / 2147483647;
  const sg3 = () => srnd() + srnd() + srnd() - 1.5;
  const pick = a => a[Math.floor(rnd() * a.length)];

  const ST = {
    running: ['Running', 'ok'],
    down: ['Stopped', 'bad'],
    planned: ['Planned', 'info'],
    done: ['Done', ''],
    cip: ['CIP or changeover', 'warn'],
    mnt: ['Maintenance', 'info'],
    idle: ['Idle', ''],
    pending: ['Pending', 'warn'],
    hold: ['On hold', 'bad'],
    released: ['Released', 'ok'],
    avail: ['Available', 'ok'],
    q: ['Quarantine', 'warn'],
    blocked: ['Blocked', 'bad'],
    new: ['New', 'info'],
    short: ['Part allocated', 'bad'],
    allocated: ['Allocated', 'warn'],
    dispatched: ['Dispatched', 'ok'],
    sent: ['Sent to supplier', 'info'],
    transit: ['In transit', 'info'],
    gate: ['At the gate', 'warn'],
    received: ['Received', 'ok'],
    rejected: ['Rejected', 'bad'],
    open: ['Open', 'bad'],
    progress: ['In progress', 'warn'],
    closed: ['Closed', 'ok'],
    investigating: ['Investigating', 'warn'],
    loading: ['Loading', 'warn'],
    departed: ['Departed', 'ok']
  };

  const chip = k => `<span class="chip ${ST[k][1]}">${ST[k][0]}</span>`;
  const K = a => a.map(([x, y, z]) => `<div><span>${x}</span><b>${y}</b>${z ? `<small>${z}</small>` : ''}</div>`).join('');

  let tt;
  function toast(m) {
    const e = $('#toast');
    if (!e) return;
    e.textContent = m;
    e.classList.add('on');
    clearTimeout(tt);
    tt = setTimeout(() => e.classList.remove('on'), 3800);
  }

  function stampStackLabels() {
    for (const c of document.querySelectorAll('.stack td:not([data-l])')) {
      let i = 0, p = c;
      while ((p = p.previousElementSibling)) i += p.colSpan;
      c.dataset.l = c.closest('table').rows[0].cells[i]?.textContent || '';
    }
  }

  new MutationObserver(stampStackLabels).observe(document, { childList: true, subtree: true });
  stampStackLabels();

  BW.utils = {
    $, $$, esc, fmt, dec, inr, cr, reduce,
    rnd, g3, srnd, sg3, pick,
    ST, chip, K, toast
  };
})(window.BW = window.BW || {});
