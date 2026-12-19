'use strict';
// Front-end sweep for brief items 2 and 3: every role, every navigation link, one order per station state,
// console and network failures, banned or broken text, and layout at four widths.
//
// Not matched by `npm test`. No dependencies: the caller passes a Playwright page.
//   const sweep = require('./tests/ui/sweep');
//   const json = await sweep(page, { base: 'http://127.0.0.1:3110', password, roles, widths });
// Returns a plain object; the caller prints it as JSON.

const DEFAULT_ROLES = ['md', 'plant', 'quality', 'finance'];
const DEFAULT_WIDTHS = [1440, 1024, 768, 390];
const MAX_ORDER_PAGES = 40;
const FIXED_ROUTES = ['#/network', '#/forecast', '#/approvals', '#/recipes'];

// Client-visible text must not contain these (contract 1.12). Case-sensitive, whole words.
// "lab sample" and "first-off sample" are ordinary quality terms and are removed before matching.
const BANNED = [/\bdemo\b/, /\bsample\b/, /\bdummy\b/, /\bmock\b/, /\bfake\b/, /\bfixture\b/, /\btest data\b/, /\bplaceholder\b/, /\bsimulated\b/];
const ALLOWED = /\b(lab sample|first-off sample)\b/g;
// Broken output and raw keys. Case-sensitive, so "Finance" does not match "NaN".
const BROKEN = [/\bundefined\b/, /\bNaN\b/, /\[object\b/, /\bnull\b/, /\bInvalid Date\b/];
const RAW_STATES = /\b(part_dispatched|not_started|in_progress|awaiting_approval|not_required|on_hold|pending_approval|pending_finance)\b/;

const found = (pattern, text) => {
  const m = text.match(pattern);
  return m ? m[0] : null;
};

/** Text checks on the visible page. `baseCurrency` comes from /api/me. */
function checkText(text, baseCurrency) {
  const issues = [];
  const cleaned = text.replace(ALLOWED, '');
  for (const p of BANNED) { const hit = found(p, cleaned); if (hit) issues.push({ kind: 'banned', match: hit }); }
  for (const p of BROKEN) { const hit = found(p, text); if (hit) issues.push({ kind: 'broken', match: hit }); }
  const raw = found(RAW_STATES, text);
  if (raw) issues.push({ kind: 'raw_state', match: raw });
  if (baseCurrency === 'CDF') {
    const hit = found(/\bINR\b|₹/, text);
    if (hit) issues.push({ kind: 'currency', match: hit });
  }
  return issues;
}

async function signIn(page, base, password, role) {
  await page.context().clearCookies();
  await page.goto(base + '/', { waitUntil: 'load' });
  await page.evaluate(() => sessionStorage.clear());
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('input[type=email]', { timeout: 15000 });
  await page.fill('input[type=email]', `${role}@brimworks.internal`);
  await page.fill('input[type=password]', password);
  await page.click('form.card button.btn.pri');
  await page.waitForFunction(() => !document.querySelector('input[type=password]'), null, { timeout: 15000 });
}

/** Collects failures reported while the page runs. Reset before each visit. */
function recorder(page) {
  const log = { consoleErrors: [], pageErrors: [], failedRequests: [], badResponses: [] };
  page.on('console', m => { if (m.type() === 'error') log.consoleErrors.push(m.text().slice(0, 300)); });
  page.on('pageerror', e => log.pageErrors.push(String(e.message).slice(0, 300)));
  page.on('requestfailed', r => log.failedRequests.push({ url: r.url().replace(/\?.*/, ''), error: r.failure()?.errorText }));
  page.on('response', r => { if (r.status() >= 400) log.badResponses.push({ status: r.status(), url: r.url().replace(/\?.*/, '') }); });
  return log;
}

const clear = log => Object.keys(log).forEach(k => { log[k].length = 0; });

async function visit(page, base, route, log) {
  clear(log);
  await page.evaluate(h => { location.hash = h; }, route);
  await page.waitForTimeout(400);
  const text = await page.evaluate(() => document.body.innerText);
  return { text, log: JSON.parse(JSON.stringify(log)) };
}

/** Layout checks at the current viewport. */
async function layout(page) {
  return page.evaluate(() => {
    const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
    const nameOf = el => (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') && document.getElementById(el.getAttribute('aria-labelledby'))?.textContent
      || (el.labels && el.labels[0]?.innerText) || el.textContent || el.getAttribute('title') || el.getAttribute('alt') || '').trim();
    const unnamed = [...document.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea')]
      .filter(el => visible(el) && !nameOf(el))
      .map(el => `${el.tagName.toLowerCase()}${el.className ? '.' + String(el.className).split(' ')[0] : ''}`)
      .slice(0, 20);
    return { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, overflow: document.documentElement.scrollWidth > window.innerWidth, unnamed };
  });
}

/** Opens the first sheet or dialog it can find, closes it, and checks that focus went somewhere on the page. */
async function focusAfterPanel(page) {
  const opener = await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find(x => /^(New|Add|Create|Record|Change password)\b/.test(x.textContent.trim()) && x.offsetParent);
    if (!b) return null;
    b.setAttribute('data-sweep-open', '1');
    return b.textContent.trim();
  });
  if (!opener) return { opened: null };
  await page.click('[data-sweep-open="1"]');
  await page.waitForTimeout(300);
  const open = await page.evaluate(() => Boolean(document.querySelector('[role=dialog], dialog[open], .sheet')));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const focus = await page.evaluate(() => {
    const a = document.activeElement;
    document.querySelector('[data-sweep-open="1"]')?.removeAttribute('data-sweep-open');
    return { lost: !a || a === document.body, tag: a?.tagName?.toLowerCase() || null };
  });
  return { opened: opener, dialogSeen: open, focusLost: focus.lost, focusTag: focus.tag };
}

module.exports = async function sweep(page, { base, password, roles = DEFAULT_ROLES, widths = DEFAULT_WIDTHS } = {}) {
  if (!base || !password) throw new Error('sweep needs base and password');
  const out = { base, roles: [], widths: [], summary: {} };
  const log = recorder(page);
  await page.setViewportSize({ width: 1440, height: 900 });

  for (const role of roles) {
    await signIn(page, base, password, role);
    const me = await page.evaluate(async () => (await (await fetch('/api/me')).json()).data);
    const network = await page.evaluate(async () => (await (await fetch('/api/orders/network')).json()).data).catch(() => null);

    // Navigation links plus the fixed routes, then one order page per station state.
    const navLinks = await page.evaluate(() => [...new Set([...document.querySelectorAll('a[href^="#/"]')].map(a => a.getAttribute('href')))]);
    const routes = [...new Set([...navLinks, ...FIXED_ROUTES])];
    const seen = new Set();
    const orderRoutes = [];
    for (const order of network?.orders || []) {
      for (const st of order.stations || []) {
        const key = `${st.key}:${st.state}`;
        if (seen.has(key) || orderRoutes.length >= MAX_ORDER_PAGES) continue;
        seen.add(key);
        orderRoutes.push(`#/order/${order.id}`);
      }
    }
    const pages = [];
    for (const route of [...routes, ...orderRoutes]) {
      const { text, log: seenLog } = await visit(page, base, route, log);
      pages.push({
        route,
        issues: checkText(text, me?.base_currency),
        consoleErrors: seenLog.consoleErrors, pageErrors: seenLog.pageErrors,
        failedRequests: seenLog.failedRequests, badResponses: seenLog.badResponses
      });
    }
    out.roles.push({ role, base_currency: me?.base_currency, pages: pages.length, orderPages: orderRoutes.length, results: pages });
  }

  // Layout at each width, on the fixed screens for the last role signed in.
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    const rows = [];
    for (const route of FIXED_ROUTES) {
      await page.evaluate(h => { location.hash = h; }, route);
      await page.waitForTimeout(300);
      rows.push({ route, ...(await layout(page)) });
    }
    const focus = await focusAfterPanel(page).catch(e => ({ error: e.message }));
    out.widths.push({ width, rows, focusAfterPanel: focus });
  }

  const allPages = out.roles.flatMap(r => r.results);
  out.summary = {
    roles: out.roles.length,
    pagesVisited: allPages.length,
    textIssues: allPages.reduce((n, p) => n + p.issues.length, 0),
    consoleErrors: allPages.reduce((n, p) => n + p.consoleErrors.length, 0),
    pageErrors: allPages.reduce((n, p) => n + p.pageErrors.length, 0),
    failedRequests: allPages.reduce((n, p) => n + p.failedRequests.length, 0),
    overflowAt: out.widths.filter(w => w.rows.some(r => r.overflow)).map(w => w.width),
    unnamedControls: out.widths.reduce((n, w) => n + w.rows.reduce((m, r) => m + r.unnamed.length, 0), 0)
  };
  return out;
};
