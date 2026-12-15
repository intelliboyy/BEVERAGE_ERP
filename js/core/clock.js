(function (BW) {
  'use strict';

  const { $$ } = BW.utils;

  const CLK = { r0: Date.now(), s0: Date.now(), sp: 1, paused: false, fz: 0 };
  const now = () => (CLK.paused ? CLK.fz : CLK.s0 + (Date.now() - CLK.r0) * CLK.sp);

  function setSpeed(sp) {
    const n = now();
    CLK.s0 = n;
    CLK.r0 = Date.now();
    if (sp === 0) {
      CLK.paused = true;
      CLK.fz = n;
    } else {
      CLK.paused = false;
      CLK.sp = sp;
    }
    $$('.spd button').forEach(b =>
      b.setAttribute('aria-pressed', String(+b.dataset.v === (CLK.paused ? 0 : CLK.sp)))
    );
  }

  const DAY = 864e5;
  const T0 = now();
  const ws = new Date(T0);
  ws.setHours(6, 0, 0, 0);
  if (T0 < ws.getTime()) ws.setDate(ws.getDate() - 1);

  const addD = (d, n) => new Date(d.getTime() + n * DAY);
  const tday = () => {
    const d = new Date(now());
    d.setHours(0, 0, 0, 0);
    return d;
  };
  const day0 = tday();
  const ymd = d =>
    String(d.getFullYear()).slice(2) +
    String(d.getMonth() + 1).padStart(2, '0') +
    String(d.getDate()).padStart(2, '0');
  const dS = d => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  const dY = d => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  const T = () => Math.min(35.9, (now() - ws.getTime()) / 36e5);
  const at = h => new Date(ws.getTime() + h * 36e5);
  const hmMs = ms => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const hm = h => hmMs(ws.getTime() + h * 36e5);
  const dayDiff = d => {
    const z = new Date(d);
    z.setHours(0, 0, 0, 0);
    return Math.round((z - tday()) / DAY);
  };
  const whenMs = ms => {
    const n = dayDiff(ms);
    return hmMs(ms) + (n === 0 ? '' : n === 1 ? ' tomorrow' : n === -1 ? ' yesterday' : ', ' + dS(new Date(ms)));
  };
  const when = h => whenMs(ws.getTime() + h * 36e5);
  const shiftOf = h => ['A', 'B', 'C'][Math.floor((((h % 24) + 24) % 24) / 8)];
  const dueTxt = d => {
    const n = dayDiff(d);
    return n < 0 ? (n === -1 ? 'Yesterday' : dS(d)) : n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : dS(d);
  };
  const mins = since => Math.max(1, Math.round((now() - since) / 6e4));

  BW.clock = {
    CLK, now, setSpeed, DAY, T0, ws, addD, tday, day0,
    ymd, dS, dY, T, at, hmMs, hm, dayDiff, whenMs, when,
    shiftOf, dueTxt, mins
  };
})(window.BW = window.BW || {});
