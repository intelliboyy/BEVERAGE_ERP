// Turns the address into a screen and keeps it current.
//
// A screen is `async ctx => nodes`. It is called again on every refresh and the result is
// patched into the page, so anything that must survive (filters, page, selection) lives in ctx.state.
import { h, empty, head, notice, state } from './ui.js';
import { patch } from './morph.js';
import { markNav } from './nav.js';
import { dashboard } from './dashboard.js';
import { approvals } from './approvals.js';
import { reports, trace } from './reports.js';
import { integrations } from './integrations.js';
import { users, roles, approvalRules } from './admin.js';
import { listPage, detailPage } from './records.js';
import { plantLive } from './plant-live.js';
import { schedule, qualityCharts, equipment } from './plant-views.js';
import { recipeBuilder } from './recipes.js';
import { geo } from './geo.js';
import { networkPage } from './network.js';
import { orderPage } from './order.js';
import { currencyPage } from './currency.js';
import { allRecords } from './all-records.js';

const SCREENS = {
  '': dashboard, approvals, reports, trace, integrations, users, roles, rules: approvalRules,
  plant: plantLive, schedule, charts: qualityCharts, equipment, recipes: recipeBuilder, geo,
  network: networkPage, order: orderPage, currency: currencyPage, all: allRecords,
  progress: async ctx => (await import('./order-progress.js')).orderProgress(ctx),
  'order-charts': async ctx => (await import('./order-progress.js')).orderCharts(ctx),
  // Loaded on demand; a missing file shows the normal error state.
  freight: async ctx => (await import('./freight.js')).freightPage(ctx),
  forecast: async ctx => (await import('./forecast.js')).forecastPage(ctx),
  finance: async ctx => (await import('./finance-dash.js')).financeDashboard(ctx),
  money: async ctx => (await import('./money-flow.js')).moneyPage(ctx),
  accounting: async ctx => (await import('./accounting.js')).accountingPage(ctx),
  expenses: async ctx => (await import('./accounting.js')).expensesPage(ctx),
  r: ctx => (ctx.args[1] ? detailPage(ctx) : listPage(ctx))
};
/* Old addresses that still turn up in bookmarks and alerts. */
const MOVED = { floor: '#/plant' };

let current = null;

/** True while a redraw would get in the user's way. */
const busy = () => Boolean(document.querySelector('dialog[open]'))
  || Boolean(document.activeElement?.matches('textarea, input:not([type=checkbox], [type=file], [type=button])'));

export async function navigate() {
  const main = document.querySelector('main');
  if (!main) return;
  const [path, query] = location.hash.slice(1).split('?');
  const [page = '', ...args] = path.split('/').filter(Boolean);
  if (MOVED[page]) return location.replace(MOVED[page]);

  document.querySelectorAll('dialog').forEach(d => d.close());
  document.querySelector('.app').classList.remove('open');
  const route = '/' + [page, ...args].join('/');
  markNav(route);
  dispatchEvent(new CustomEvent('erp:route', { detail: { route } }));

  const view = h('div', { class: 'view' }, empty('Loading…'));
  const run = Object.hasOwn(SCREENS, page) ? SCREENS[page] : () => notice('Page not found', 'There is nothing at this address.');
  const screen = { view, run, seq: 0, loading: true };
  screen.ctx = { args, query: new URLSearchParams(query), state: {}, refresh: () => draw(screen, 'user') };
  current = screen;
  main.classList.add('enter');
  main.replaceChildren(h('div', {}, view));
  await draw(screen, 'nav');
  dispatchEvent(new CustomEvent('erp:shown'));
  // Entrance animations belong to navigation only.
  setTimeout(() => { if (current === screen) main.classList.remove('enter'); }, 1500);
}

/** Draws a screen. Returns false when a live update could not be applied and should be retried. */
async function draw(screen, mode) {
  if (screen !== current) return true;
  const seq = ++screen.seq;
  const stale = () => screen !== current || seq !== screen.seq;
  let nodes;
  try {
    nodes = await screen.run(screen.ctx);
  } catch (e) {
    // Offline during a live update: keep what is on screen and try again.
    if (stale() || (mode === 'live' && (e instanceof TypeError || busy()))) return false;
    screen.loading = false;
    if (e.status === 403) {
      const ask = state.me?.user?.roles?.map(r => r.name).join(', ') || 'an administrator';
      screen.view.replaceChildren(...notice("You don't have access", `Ask ${ask} if you need this area. Your access has not changed.`));
      return true;
    }
    screen.view.replaceChildren(head('Something went wrong'), h('p', { class: 'error' }, e.message));
    return true;
  }
  if (stale() || (mode === 'live' && busy())) return false;
  const next = h('div', { class: 'view' }, nodes);
  if (mode === 'nav') screen.view.replaceChildren(...next.childNodes);
  else {
    if (mode === 'live') screen.view.closest('main').classList.remove('enter');
    patch(screen.view, next, mode === 'live');
  }
  screen.loading = false;
  return true;
}

/** Brings the open screen up to date after a change made elsewhere. */
export async function refreshLive() {
  if (!current || current.loading || busy()) return false;
  return draw(current, 'live');
}

addEventListener('hashchange', navigate);
