'use strict';
// Orders played by hand through the real screens, with the lean company records the client sees:
//   A  50,000 bottles: purchases, production, a failed lab result and its retest, part and final shipment, one invoice, payments.
//   B  500 bottles covered by stock at the other plant: every one of the twelve stages still needs a person.
//   C  a new recipe asked for by the MD, written by Quality, approved by someone else and used by the order; D  another request withdrawn.
// Every step is a click or a typed field in a headless browser; the API is read only to check that records and quantities really changed.
//
//   node tests/ui/journey.js            starts its own server on port 3118 with fresh records in .scratch-3118, then removes it
//   JOURNEY_ONLY=B,C node tests/ui/journey.js   runs only those orders (the closing record checks are skipped)
//   BASE_URL=... ERP_PASSWORD=... node tests/ui/journey.js     uses a server that is already running (fresh records expected)
//
// Needs Playwright (JOURNEY_PLAYWRIGHT=<path to the playwright package>, or one in the npm cache) and Chrome or Edge. Not part of `npm test`.
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.JOURNEY_PORT || 3118);
const SCRATCH = path.join(ROOT, `.scratch-${PORT}`);
const SHOTS = path.join(SCRATCH, 'shots');
const ONLY = (process.env.JOURNEY_ONLY || 'A,B,C,D').split(',').map(x => x.trim().toUpperCase());
const results = [];
let base = (process.env.BASE_URL || '').replace(/\/$/, '');
let password = process.env.ERP_PASSWORD || '';
let server = null;

function findPlaywright() {
  if (process.env.JOURNEY_PLAYWRIGHT) return process.env.JOURNEY_PLAYWRIGHT;
  const cache = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'npm-cache', '_npx');
  for (const dir of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
    const found = path.join(cache, dir, 'node_modules', 'playwright');
    if (fs.existsSync(found)) return found;
  }
  throw new Error('Playwright was not found. Set JOURNEY_PLAYWRIGHT to its folder.');
}

async function start() {
  if (base) return;
  fs.rmSync(SCRATCH, { recursive: true, force: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  // A throwaway password for this run only; the lean records read it from the environment.
  password = 'Jy' + crypto.randomBytes(9).toString('base64url') + '7a!';
  const env = { ...process.env, ERP_DATA_DIR: path.join(SCRATCH, 'db'), PORT: String(PORT), HOST: '127.0.0.1', ERP_SEED_PASSWORD: password };
  const seeded = spawnSync(process.execPath, ['server/records.js'], { cwd: ROOT, env, encoding: 'utf8' });
  if (seeded.status !== 0) throw new Error('Seeding failed: ' + seeded.stdout + seeded.stderr);
  server = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: 'ignore' });
  base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/api/me'); return; } catch { await new Promise(r => setTimeout(r, 200)); } }
  throw new Error('The server did not start.');
}

const log = (step, ok, detail = '') => { results.push({ step, ok }); console.log(JSON.stringify({ step, ok, detail })); };
const check = (step, ok, detail) => { log(step, Boolean(ok), ok ? '' : detail); if (!ok) throw Object.assign(new Error(`${step}: ${detail}`), { reported: true }); };
const soft = (step, ok, detail) => log(step, Boolean(ok), ok ? '' : detail);
const num = text => Number(String(text).replace(/[^\d.]/g, ''));

async function main() {
  const { chromium } = require(findPlaywright());
  await start();
  fs.mkdirSync(SHOTS, { recursive: true });
  const proof = path.join(SCRATCH, 'proof.txt');
  fs.writeFileSync(proof, 'Supporting document for the order.\n');
  const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, executablePath: exe });
  const sessions = {};
  const roleOf = new Map();
  const problems = [];
  const faults = new Map();
  const state = { shots: {}, probes: {} };

  async function as(role) {
    if (sessions[role]) return sessions[role];
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    const page = await context.newPage();
    roleOf.set(page, role);
    page.on('pageerror', e => problems.push(`${role} page error: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) problems.push(`${role} console: ${m.text().slice(0, 200)}`); });
    page.on('response', r => { if (r.status() >= 400 && r.url().includes('/api/') && !/\/api\/me$/.test(r.url())) problems.push(`${role} ${r.status()} ${r.request().method()} ${r.url().replace(base, '')}`); });
    await page.goto(base + '/');
    await page.fill('input[type=email]', `${role}@visio.internal`);
    await page.fill('input[type=password]', password);
    await page.click('form.card button.btn.pri');
    await page.waitForFunction(() => !document.querySelector('input[type=password]'), null, { timeout: 15000 });
    return (sessions[role] = page);
  }

  // Everything a person can read on screen is checked for words that must never appear: flavour words, raw status keys, "Not available".
  const BAD = [[/\b(cola|mango|orange)\b/i, 'flavour word'], [/\b[a-z]{2,}_[a-z]{2,}(?:_[a-z]+)*\b/, 'raw status key'], [/Not available/, 'Not available'], [/\bundefined\b|\bNaN\b|\[object/, 'broken value']];
  const scan = async (page, where) => {
    const lines = await page.evaluate(() => document.body.innerText.split('\n')).catch(() => []);
    for (const line of lines) for (const [pattern, name] of BAD) if (pattern.test(line)) faults.set(`${name}|${line.trim().slice(0, 90)}`, `${roleOf.get(page)} @ ${where}`);
  };
  // Reads for checking only. Each call uses the signed-in page's own session.
  const data = (page, url) => page.evaluate(async u => (await (await fetch('/api' + u)).json()).data, url);
  const send = (page, method, url, body) => page.evaluate(async ([m, u, b]) => {
    const csrf = document.cookie.match(/csrf=([^;]+)/)?.[1];
    const r = await fetch('/api' + u, { method: m, headers: { 'content-type': 'application/json', ...(csrf ? { 'x-csrf-token': csrf } : {}) }, body: JSON.stringify(b || {}) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }, [method, url, body]);
  const open = async (page, hash) => { await page.evaluate(h => { location.hash = h; }, hash); await page.waitForTimeout(500); await scan(page, hash); };
  const press = async (page, name, scope = 'body') => { const b = page.locator(scope).getByRole('button', { name, exact: true }).first(); await b.waitFor({ timeout: 8000 }); await b.click(); await page.waitForTimeout(150); await scan(page, `after ${name}`); };
  const dlg = page => page.locator('dialog[open]');
  const shut = async page => { await dlg(page).waitFor({ state: 'detached', timeout: 10000 }); await page.waitForTimeout(400); await scan(page, 'after a dialog'); };
  const text = page => page.evaluate(() => document.body.innerText);
  const shot = async (page, name) => { await page.waitForTimeout(500); const file = path.join(SHOTS, name + '.png'); await page.screenshot({ path: file }); return file; };
  // Narrow screen and dark mode, read as numbers: sideways scroll, clipped text, money split from its currency.
  const probe = async (page, label) => {
    const out = {};
    for (const [mode, size, scheme] of [['narrow', { width: 390, height: 844 }, 'light'], ['dark', { width: 1440, height: 900 }, 'dark']]) {
      await page.setViewportSize(size); await page.emulateMedia({ colorScheme: scheme }); await page.waitForTimeout(300);
      out[mode] = await page.evaluate(() => {
        const box = document.querySelector('dialog[open]');
        const root = box || document.querySelector('main') || document.body;
        const clipped = [...root.querySelectorAll('label, .oj-row, .oj-figs dd, .oj-figs dt, select, button, th, td, p, li')].filter(e => e.offsetParent && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflow !== 'visible' && e.tagName !== 'SELECT').length;
        const edge = box ? box.getBoundingClientRect() : null;
        return { sideways: document.documentElement.scrollWidth > innerWidth + 1, clipped, split: /CDF\s*$/m.test(root.innerText), outside: edge ? edge.right > innerWidth + 1 || edge.left < -1 : false };
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 }); await page.emulateMedia({ colorScheme: 'light' }); await page.waitForTimeout(200);
    state.probes[label] = out;
    check(`${label} fits at 390 px and in dark`, Object.values(out).every(o => !o.sideways && !o.clipped && !o.split && !o.outside), JSON.stringify(out));
  };
  const orderState = async (page, id) => data(page, `/orders/${id}/lifecycle`);
  const station = (life, key) => life.stations.find(s => s.key === key);
  const doneKeys = life => life.stations.filter(s => s.look === 'done').map(s => s.key);
  // Waits until the server reports a step in a given look, so the next click is made on the real state.
  const until = async (page, id, key, looks) => {
    for (let i = 0; i < 30; i++) { const life = await orderState(page, id); if (looks.includes(station(life, key).look)) { await scan(page, `${key} is ${looks}`); return life; } await page.waitForTimeout(300); }
    throw new Error(`${key} did not reach ${looks}`);
  };
  const tomorrow = n => new Date(Date.now() + n * 864e5).toLocaleDateString('en-CA');
  const attach = async (page, hash) => {
    await open(page, hash);
    await page.locator('input[aria-label="Choose a file"]').setInputFiles(proof);
    await page.getByRole('button', { name: 'Attach', exact: true }).click();
    await page.getByText('No documents attached.').waitFor({ state: 'detached', timeout: 8000 });
  };
  const MAT = { concentrate: /concentrate/i, bottle: /PET bottle/i, label: /label/i };
  const pickProduct = async page => {
    const label = await page.locator('select[name=item_id] option').evaluateAll(options => options.map(option => option.textContent).find(text => /^RTD Fruit Nectar/.test(text)));
    await page.selectOption('select[name=item_id]', { label });
  };
  const newOrder = async (page, { customer, qty, days, request }) => {
    await open(page, '#/order/new');
    await page.fill('input[name=customer]', customer);
    await pickProduct(page);
    await page.fill('input[name=qty]', String(qty));
    await page.waitForFunction(() => document.querySelector('input[name=unit_price]').value !== '');
    await page.fill('input[name=due_date]', tomorrow(days));
    if (request) {
      await press(page, 'Request a new recipe for this order');
      await dlg(page).locator('textarea[name=note]').fill(request);
      await press(page, 'Add to the order', 'dialog[open]');
      await shut(page);
    }
  };
  const saveOrder = async page => {
    await press(page, 'Save and compare plants');
    await page.waitForURL(/#\/order\/\d+/);
    const id = Number(/#\/order\/(\d+)/.exec(page.url())[1]);
    await page.locator('[data-key=plants]').waitFor();
    return id;
  };

  const md = await as('md');
  const plant = await as('plant');
  const finance = await as('finance');
  const quality = await as('quality');
  let orderId = null;
  const ran = {};

  try {
    // ======================= A: 50,000 bottles, with purchases and production =======================
    if (ONLY.includes('A')) {
      // ---- 1. MD places the order, typing a customer the list does not have ----
      await open(md, '#/');
      await press(md, 'New order');
      await md.waitForURL(/#\/order\/new/);
      check('The New order button on the home opens the screen with a customer field to type in', await md.locator('input[name=customer]').count() === 1, 'no customer input');
      const buyer = 'Kasai Foods Distribution';
      await md.fill('input[name=customer]', buyer);
      check('A name the list does not have shows New: before it is saved', new RegExp(`New: ${buyer}`).test(await text(md)), 'no hint');
      await pickProduct(md);
      await md.fill('input[name=qty]', '50000');
      await md.waitForFunction(() => document.querySelector('input[name=unit_price]').value !== '');
      const due = tomorrow(21);
      await md.fill('input[name=due_date]', due);
      const form = await text(md);
      check('New order shows stock per plant', /Kinshasa plant\s*10,000 bottles/.test(form) && /Lubumbashi plant\s*1,850 bottles/.test(form), form.slice(0, 600));
      check('New order shows a total with excise and VAT', /Excise 10%/.test(form) && /VAT 16%/.test(form) && /CDF 104,951,000\.00/.test(form), form.slice(0, 900));
      state.shots.new = await shot(md, 'new-order');
      await probe(md, 'New order');
      await md.fill('input[name=due_date]', '');
      await press(md, 'Save and compare plants');
      check('Missing deadline is shown beside the field', /Delivery deadline is required/.test(await text(md)) && (await md.inputValue('input[name=qty]')) === '50000', 'no field message');
      await md.fill('input[name=due_date]', due);
      orderId = await saveOrder(md);
      check('The typed customer was added once through find-or-create', (await data(md, '/r/customers?size=100')).rows.filter(c => c.name === buyer).length === 1, 'customer');
      // ---- 2. plant comparison ----
      const compare = await text(md);
      check('Plant comparison recommends Kinshasa in one sentence', /Kinshasa plant is recommended, based on stock, capacity, materials and cost/.test(compare), compare.slice(0, 800));
      check('Plant comparison has one button per plant', await md.locator('[data-key^=assign-]').count() === 2, 'buttons');
      state.shots.compare = await shot(md, 'plant-comparison');
      await md.getByText('Details behind the comparison').click();
      await md.getByRole('button', { name: 'Assign to Kinshasa plant' }).click();
      const life = await until(md, orderId, 'assignment', ['done']);
      check('MD assigns the order to Kinshasa', life.order.site.name.endsWith('Kinshasa') && life.order.status === 'confirmed', life.order.status);
      // ---- 3. Plant Manager counts the stock, prepares and quotes the purchases ----
      await open(plant, `#/order/${orderId}`);
      check('Plant Manager is taken to the stock check', /Count the stock/.test(await text(plant)) && /Materials checked/.test(await text(plant)), 'no stock check button');
      await press(plant, 'Count the stock');
      const counting = await dlg(plant).innerText();
      check('Stock check shows system, counted and other-plant quantities', /System quantity/.test(counting) && /Counted quantity/.test(counting) && /Other plant holds/.test(counting) && MAT.concentrate.test(counting), counting.slice(0, 400));
      await probe(plant, 'Stock count');
      await press(plant, 'Save the count', 'dialog[open]');
      await shut(plant);
      await until(plant, orderId, 'materials', ['done']);
      await open(plant, `#/order/${orderId}?at=budget`);
      await press(plant, 'Prepare purchase requests');
      await plant.locator('[data-key^=rq-]').first().waitFor();
      check('Three purchase requests are prepared for the shortage', await plant.locator('[data-key^=rq-]').count() === 3, String(await plant.locator('[data-key^=rq-]').count()));
      const quote = async (material, supplier, price, days) => {
        await plant.locator('[data-key^=rq-]', { hasText: material }).getByRole('button', { name: 'Add a quote' }).click();
        const box = dlg(plant);
        await box.locator('select[name=supplier_id]').selectOption({ label: supplier });
        await box.getByText(/Recent orders|not ordered from this supplier/).waitFor();
        await box.locator('input[name=unit_price]').fill(String(price));
        await box.locator('input[name=lead_days]').fill(String(days));
        await box.locator('input[type=file]').setInputFiles(proof);
        await press(plant, 'Save the quote', 'dialog[open]');
        await shut(plant);
      };
      const choose = async (material, supplier) => {
        const card = plant.locator('[data-key^=rq-]', { hasText: material });
        await card.locator('li', { hasText: supplier }).getByRole('button', { name: 'Choose' }).click();
        await card.locator('li', { hasText: supplier }).getByText('Chosen').waitFor();
      };
      await quote(MAT.concentrate, 'Sucrerie Mbali SARL', 8500, 7);
      await quote(MAT.concentrate, 'Pulpe Lomami SARL', 8300, 5);
      await quote(MAT.bottle, 'Plastiques Kinsuka SARL', 190, 4);
      await quote(MAT.label, 'Imprimerie Lufira SARL', 33, 3);
      await choose(MAT.concentrate, 'Pulpe Lomami');
      const card = plant.locator('[data-key^=rq-]', { hasText: MAT.concentrate });
      check('Quotes are listed per material and one is chosen', (await card.innerText()).includes('Sucrerie Mbali') && (await card.innerText()).includes('Chosen'), await card.innerText());
      check('Quotation files are attached', (await data(plant, `/orders/${orderId}/lifecycle`)).documents.filter(d => d.entity === 'requests').length >= 3, 'files');
      await press(plant, 'Send the budget to Finance');
      const sending = await dlg(plant).innerText();
      check('Send to Finance shows the total and the list', /Total requested/.test(sending) && /Pulpe Lomami/.test(sending) && /CDF \d/.test(sending), sending.slice(0, 400));
      await press(plant, 'Send to Finance', 'dialog[open]');
      await shut(plant);
      await until(plant, orderId, 'budget', ['waiting']);
      // ---- 4. Finance rejects, then approves ----
      await open(finance, `#/order/${orderId}?at=budget`);
      await press(finance, 'Reject the budget');
      const deciding = await dlg(finance).innerText();
      check('Budget decision shows value, estimated cost and quotes', /Order value/.test(deciding) && /Estimated cost/.test(deciding) && /Other quotes: Sucrerie Mbali/.test(deciding), deciding.slice(0, 700));
      state.shots.budget = await shot(finance, 'budget-decision');
      await press(finance, 'Reject', 'dialog[open]');
      check('Rejecting without a reason is refused beside the field', /Say why the budget is rejected/.test(await dlg(finance).innerText()), 'no message');
      await dlg(finance).locator('textarea[name=note]').fill('The label price is above the last order. Ask for a second quote.');
      await press(finance, 'Reject', 'dialog[open]');
      await shut(finance);
      const rejected = await until(finance, orderId, 'budget', ['problem']);
      check('The rejection reaches the plant with its reason', /label price is above/.test(station(rejected, 'budget').sentence), station(rejected, 'budget').sentence);
      await open(plant, `#/order/${orderId}?at=budget`);
      check('The server offers the next step itself, the screen adds no button of its own', await plant.locator('[data-key=next-requisitions-again]').count() === 0
        && (station(await orderState(plant, orderId), 'budget').next || []).some(n => n.action === 'requisitions' && n.label === 'Prepare purchase requests'), JSON.stringify(station(await orderState(plant, orderId), 'budget').next));
      await press(plant, 'Prepare purchase requests');
      await plant.locator('[data-key^=rq-]').first().waitFor();
      await quote(MAT.concentrate, 'Pulpe Lomami SARL', 8300, 5);
      await quote(MAT.bottle, 'Plastiques Kinsuka SARL', 190, 4);
      await quote(MAT.label, 'Imprimerie Lufira SARL', 33, 3);
      await quote(MAT.label, 'Plastiques Kinsuka SARL', 30, 4);
      await choose(MAT.label, 'Plastiques Kinsuka');
      await press(plant, 'Send the budget to Finance');
      await press(plant, 'Send to Finance', 'dialog[open]');
      await shut(plant);
      await until(plant, orderId, 'budget', ['waiting']);
      await open(finance, `#/order/${orderId}?at=budget`);
      await press(finance, 'Approve the budget');
      await press(finance, 'Approve', 'dialog[open]');
      await shut(finance);
      await until(finance, orderId, 'budget', ['done']);
      check('Finance approves the new budget', station(await orderState(finance, orderId), 'purchasing').look !== 'locked', 'purchasing still locked');
      // ---- 5. purchase orders and receipt with the supplier bill ----
      await open(plant, `#/order/${orderId}?at=purchasing`);
      await press(plant, 'Place the purchase orders');
      await until(plant, orderId, 'purchasing', ['waiting']);
      const pos = station(await orderState(plant, orderId), 'purchasing').records.filter(r => r.entity === 'purchase_orders');
      check('One purchase order per approved request', pos.length === 3, JSON.stringify(pos.map(r => r.label)));
      for (let i = 0; i < 3; i++) {
        await open(plant, `#/order/${orderId}?at=purchasing`);
        await plant.locator('[data-key^=next-receive-]').first().click();
        const box = dlg(plant);
        await box.locator('input[name=bill_no]').fill(`FB-${900 + i}`);
        await press(plant, 'Receive', 'dialog[open]');
        await shut(plant);
      }
      const bills = (await data(plant, '/r/supplier_bills?size=100')).rows.filter(b => /^FB-9/.test(b.bill_no));
      check('Three goods receipts with a supplier bill each', bills.length === 3 && bills.every(b => b.status === 'matched'), JSON.stringify(bills.map(b => [b.bill_no, b.status])));
      // The Plant Manager attaches a file to a purchase order and to a bill.
      await attach(plant, `#/r/purchase_orders/${pos[0].id}`);
      await attach(plant, `#/r/supplier_bills/${bills[0].id}`);
      check('The Plant Manager attached files to a purchase order and a bill', (await data(plant, `/orders/${orderId}/lifecycle`)).documents.filter(d => ['purchase_orders', 'supplier_bills'].includes(d.entity)).length >= 2, 'files');
      // ---- 6. Quality inspects the three deliveries ----
      for (const material of [MAT.concentrate, MAT.bottle, MAT.label]) {
        await open(quality, '#/');
        await quality.locator('a.rh-row[href^="#/r/lots/"]', { hasText: material }).first().click();
        await quality.getByRole('button', { name: 'Record a test' }).click();
        const box = dlg(quality);
        await box.locator('select[name=appearance]').waitFor({ timeout: 8000 }); await box.locator('input[name=brix]').waitFor({ state: 'hidden', timeout: 8000 });
        const shown = await box.innerText();
        check(`Incoming test for ${material} asks only the delivery checks`, /Appearance/.test(shown) && /Supplier certificate/.test(shown) && !(await box.locator('input[name=brix]').isVisible()), shown.slice(0, 300));
        for (const name of ['appearance', 'quantity_ok', 'certificate_ok']) await box.locator(`select[name=${name}]`).selectOption('pass');
        await press(quality, 'Save', 'dialog[open]');
        await shut(quality);
        await quality.waitForURL(/#\/r\/inspections\/\d+/);
        await press(quality, 'Release lot');
        await press(quality, 'Release lot', 'dialog[open]');
        await shut(quality);
      }
      const inspected = await until(plant, orderId, 'incoming', ['done']);
      check('All three deliveries are released for production', station(inspected, 'incoming').look === 'done' && station(inspected, 'production').look !== 'locked', station(inspected, 'incoming').look);
      // ---- 7. Plant Manager plans and runs production ----
      await open(plant, `#/order/${orderId}?at=production`);
      await plant.getByRole('button', { name: 'Create work order' }).click();
      const planning = await dlg(plant).innerText();
      check('Production plan asks for line, workforce, shift and dates only', /Line/.test(planning) && /Assigned to/.test(planning) && /Shift/.test(planning) && !/Sales order/.test(planning), planning.slice(0, 400));
      const wo = dlg(plant);
      await wo.locator('select[name=line_id]').selectOption({ label: 'Juice bottling 1' });
      await wo.getByText(/Machines on this line|No machines are recorded/).waitFor();
      await wo.locator('input[name=planned_date]').fill(tomorrow(1));
      await wo.locator('input[name=planned_end]').fill(tomorrow(3));
      for (const [name, index] of [['assignee_id', 1], ['supervisor_id', 2]]) await wo.locator(`select[name=${name}]`).selectOption({ index });
      await wo.locator('input[name=shift]').fill('Day');
      await press(plant, 'Save', 'dialog[open]');
      await shut(plant);
      const workOrder = station(await orderState(plant, orderId), 'production').records.find(r => r.entity === 'work_orders');
      check('The work order is linked to the order for 40,000 bottles', workOrder && workOrder.qty === 40000, JSON.stringify(workOrder));
      for (const key of ['release', 'start']) {
        await plant.locator(`[data-key=next-${key}]`).click();
        await plant.locator(`[data-key=next-${key}]`).waitFor({ state: 'detached', timeout: 8000 });
      }
      await plant.locator('[data-key=next-complete]').click();
      const done = dlg(plant);
      await done.locator('input[name=qty_good]').fill('40000');
      await done.locator('input[name=qty_rejected]').fill('0');
      await done.locator('input[name=qty_rework]').fill('0');
      await done.locator('input[name=downtime_min]').fill('25');
      check('Completion shows the recipe amount beside what was actually used', /Recipe amount/.test(await done.innerText()) && /Actually used/.test(await done.innerText()), 'usage table');
      await done.locator('button.btn.pri').click();
      await shut(plant);
      await until(plant, orderId, 'laboratory', ['now', 'waiting']);
      const wo2 = await data(plant, `/r/work_orders/${workOrder.id}`);
      check('Production is recorded with a batch', wo2.record.status === 'completed' && wo2.record.qty_good === 40000 && wo2.record.lot_id, JSON.stringify(wo2.record));
      // ---- 8. Quality tests the batch: one failed result, then a passing retest ----
      const batch = wo2.record.lot_id;
      await open(quality, `#/r/lots/${batch}`);
      await press(quality, 'Record a test');
      const lab = dlg(quality);
      check('Batch test asks for readings and the report file', /Brix/.test(await lab.innerText()) && !/Supplier certificate/.test(await lab.innerText()) && /Lab report/.test(await lab.innerText()), (await lab.innerText()).slice(0, 300));
      const readings = async box => {
        await box.locator('input[name=brix]').fill('12');
        await box.locator('input[name=co2]').fill('0');
        await box.locator('input[name=ph]').fill('3.4');
        await box.locator('input[name=fill_ml]').fill('505');
      };
      await readings(lab);
      await lab.locator('select[name=micro]').selectOption('fail');
      await lab.locator('input[type=file]').setInputFiles(proof);
      await press(quality, 'Save', 'dialog[open]');
      await shut(quality);
      await quality.waitForURL(/#\/r\/inspections\/\d+/);
      check('A failed lab result locks the batch', /Fail/i.test(await text(quality)) && !(await quality.getByRole('button', { name: 'Release lot' }).count()), 'release offered after a fail');
      check('The order shows the failed test as a problem', station(await orderState(plant, orderId), 'laboratory').look === 'problem', 'look');
      await press(quality, 'Retest this batch');
      const retest = dlg(quality);
      await readings(retest);
      await retest.locator('select[name=micro]').selectOption('pass');
      await retest.locator('input[type=file]').setInputFiles(proof);
      await press(quality, 'Save', 'dialog[open]');
      await shut(quality);
      await quality.waitForURL(/#\/r\/inspections\/\d+/);
      await press(quality, 'Release lot');
      await press(quality, 'Release lot', 'dialog[open]');
      await shut(quality);
      const released = await until(plant, orderId, 'laboratory', ['done']);
      check('The batch is released after the passing retest', station(released, 'laboratory').look === 'done' && (await data(plant, `/r/lots/${batch}`)).record.status === 'available', 'batch not released');
      check('Lab report files are attached to both tests', (await data(plant, `/orders/${orderId}/lifecycle`)).documents.filter(d => d.entity === 'inspections').length >= 2, 'lab reports');
      // ---- 9. Plant Manager reserves and ships: a part shipment first, the rest as the final one ----
      await until(plant, orderId, 'dispatch', ['now']);
      await open(plant, `#/order/${orderId}?at=dispatch`);
      await plant.locator('[data-key=next-allocate]').click();
      await press(plant, 'Allocate stock', 'dialog[open]');
      await shut(plant);
      await plant.locator('[data-key=next-dispatch]').click();
      const ship = dlg(plant);
      check('Dispatch lists the reserved batches and asks for transporter, vehicle and driver', /Quantity to ship from each batch/.test(await ship.innerText()) && /Transporter/.test(await ship.innerText()) && /Driver/.test(await ship.innerText()), (await ship.innerText()).slice(0, 400));
      const boxes = ship.locator('input[aria-label^="Ship from batch"]');
      for (let i = 0; i < await boxes.count(); i++) if (!/OPEN/.test(await boxes.nth(i).getAttribute('aria-label'))) await boxes.nth(i).fill('0');
      check('A part shipment says no invoice yet', /No invoice yet/.test(await ship.innerText()), (await ship.innerText()).slice(0, 500));
      await ship.locator('input[name=transporter]').fill('Kin Transit');
      await ship.locator('input[name=vehicle]').fill('KIN-4471');
      await ship.locator('input[name=driver]').fill('Jules Makita');
      await ship.locator('input[name=expected_on]').fill(tomorrow(5));
      await ship.locator('button.btn.pri').click();
      await shut(plant);
      const part = await orderState(plant, orderId);
      check('The part shipment is a delivery note with no invoice', part.order.status === 'part_dispatched' && station(part, 'dispatch').records.filter(r => r.entity === 'dispatches').length === 1 && !station(part, 'billing').records.some(r => r.entity === 'invoices'), part.order.status);
      const first = station(part, 'dispatch').records.find(r => r.entity === 'dispatches');
      await plant.locator(`[data-key=next-deliver-${first.id}]`).click();
      const proofBox = dlg(plant);
      check('Delivery proof has a file picker beside the fields', /Proof of delivery/.test(await proofBox.innerText()), (await proofBox.innerText()).slice(0, 300));
      await proofBox.locator('input[name=received_by]').fill('Warehouse, Kasai Foods');
      await proofBox.locator('button.btn.pri').click();
      await shut(plant);
      await plant.locator(`[data-key=next-freight-${first.id}]`).click();
      const cost = dlg(plant);
      await cost.locator('input[name=amount]').fill('350000');
      await cost.locator('input[name=note]').fill('Kin Transit');
      await cost.locator('button.btn.pri').click();
      await shut(plant);
      const noteRow = (await data(plant, `/r/dispatches/${first.id}`)).record;
      check('Delivery and transport cost are recorded on the delivery note', noteRow.status === 'delivered' && noteRow.freight_expense_id, 'delivery or freight missing');
      await plant.locator('[data-key=next-dispatch]').click();
      const last = dlg(plant);
      check('The final shipment says one invoice for the whole order follows', /The one invoice for the whole order will be issued/.test(await last.innerText()), (await last.innerText()).slice(0, 500));
      await last.locator('input[name=transporter]').fill('Kin Transit');
      await last.locator('input[name=vehicle]').fill('KIN-4471');
      await last.locator('input[name=driver]').fill('Jules Makita');
      await last.locator('button.btn.pri').click();
      await shut(plant);
      const invoiced = await until(finance, orderId, 'billing', ['now', 'waiting']);
      const invoices = station(invoiced, 'billing').records.filter(r => r.entity === 'invoices');
      check('One invoice is issued after the final shipment', invoices.length === 1 && invoiced.order.status === 'dispatched', JSON.stringify(invoices.map(r => r.label)));
      const lastNote = station(invoiced, 'dispatch').records.filter(r => r.entity === 'dispatches').find(r => r.id !== first.id);
      await plant.locator(`[data-key=next-deliver-${lastNote.id}]`).click();
      await dlg(plant).locator('input[name=received_by]').fill('Warehouse, Kasai Foods');
      await dlg(plant).locator('button.btn.pri').click();
      await shut(plant);
      await until(plant, orderId, 'dispatch', ['done']);
      // The Plant Manager attaches the delivery proof too; Finance attaches the other bill files.
      await attach(plant, `#/r/dispatches/${lastNote.id}`);
      check('The Plant Manager attached a file to a delivery note', (await data(plant, `/orders/${orderId}/lifecycle`)).documents.some(d => d.entity === 'dispatches'), 'no delivery file');
      for (const bill of bills.slice(1)) await attach(finance, `#/r/supplier_bills/${bill.id}`);
      check('Bill files and delivery proofs are attached', (await data(md, `/orders/${orderId}/lifecycle`)).documents.filter(d => ['supplier_bills', 'dispatches'].includes(d.entity)).length >= 4, 'files');
      // ---- 10. Finance records the customer's payments, pays the suppliers and settles ----
      const invoice = invoices[0];
      await open(finance, `#/order/${orderId}?at=billing`);
      await finance.locator('[data-key=next-receipt]').click();
      const part1 = dlg(finance);
      check('Receipt shows the invoice balance and asks for the bank reference', /balance left/.test(await part1.innerText()) && /Reference/.test(await part1.innerText()), (await part1.innerText()).slice(0, 300));
      await part1.locator('input[name=amount]').fill('52475500');
      await part1.locator('input[name=reference]').fill('BNK-2026-0457');
      await part1.locator('button.btn.pri').click();
      await shut(finance);
      check('A part payment leaves the invoice partly paid', (await data(finance, `/r/invoices/${invoice.id}`)).record.status === 'partial', 'status');
      await finance.locator('[data-key=next-receipt]').click();
      const part2 = dlg(finance);
      await part2.locator('input[name=amount]').fill('52475500');
      await part2.locator('input[name=reference]').fill('BNK-2026-0511');
      await part2.locator('button.btn.pri').click();
      await shut(finance);
      check('The second payment settles the invoice', (await data(finance, `/r/invoices/${invoice.id}`)).record.status === 'paid', 'status');
      for (const po of station(await orderState(finance, orderId), 'billing').records.filter(r => r.entity === 'purchase_orders')) {
        await finance.locator(`[data-key=next-pay-${po.id}]`).click();
        const pay = dlg(finance);
        await pay.locator('input[name=amount]').fill(String(po.amount));
        await pay.locator('input[name=reference]').fill(`SUP-${po.label}`);
        await pay.locator('button.btn.pri').click();
        await shut(finance);
      }
      const paid = await until(finance, orderId, 'billing', ['done']);
      check('Suppliers are paid and billing is done', station(paid, 'billing').look === 'done', station(paid, 'billing').sentence);
      await open(finance, `#/order/${orderId}?at=review`);
      await finance.locator('[data-key=next-settle]').click();
      await dlg(finance).locator('input[name=note]').fill('Costs agree with the ledger.');
      await dlg(finance).locator('button.btn.pri').click();
      await dlg(finance).locator('.error:not([hidden])').waitFor();
      check('Settling is refused in plain words while the freight waits for approval', /Freight for this order is still waiting for approval/.test(await dlg(finance).innerText()), await dlg(finance).innerText());
      await dlg(finance).getByRole('button', { name: 'Cancel' }).click();
      await shut(finance);
      // The freight expense is the Managing Director's to approve (the Plant Manager raised it), then the Finance Head's.
      await open(md, '#/approvals');
      const group = md.locator(`[data-key=order-${orderId}]`);
      await group.waitFor();
      check('Approvals are grouped by order with the amount', /Kasai/.test(await group.innerText()) && /350,000/.test(await group.innerText()), await group.innerText());
      await group.getByRole('button', { name: 'Approve' }).click();
      await dlg(md).locator('button.btn.pri').click();
      await shut(md);
      await open(finance, '#/approvals');
      const next = finance.locator(`[data-key=order-${orderId}]`);
      await next.waitFor();
      await next.getByRole('button', { name: 'Approve' }).click();
      await dlg(finance).locator('button.btn.pri').click();
      await shut(finance);
      await open(finance, `#/order/${orderId}?at=review`);
      await finance.locator('[data-key=next-settle]').click();
      await dlg(finance).locator('input[name=note]').fill('Costs agree with the ledger.');
      await dlg(finance).locator('button.btn.pri').click();
      await shut(finance);
      const settled = await until(finance, orderId, 'review', ['done']);
      check('Finance settles the order with all twelve stages done', settled.stations.length === 12 && settled.stations.every(s => s.look === 'done'), JSON.stringify(settled.stations.map(s => s.look)));
      // ---- 11. MD reads the finished order on one screen ----
      await open(md, `#/order/${orderId}`);
      await md.locator('[data-key=finished]').waitFor();
      const summary = await md.locator('[data-key=finished]').innerText();
      check('The finished order shows estimate against actual and every linked record', /Estimated cost/.test(summary) && /Actual cost/.test(summary) && /Estimated profit/.test(summary) && /Actual profit/.test(summary)
        && /PO-\d+/.test(summary) && /SB-\d+/.test(summary) && /DN-/.test(summary) && /INV\//.test(summary), summary.slice(0, 900));
      state.shots.finished = await shot(md, 'finished-order');
      await probe(md, 'Finished order');
      const costs = await data(md, `/orders/${orderId}/costs`);
      const wantEstimate = Math.round((costs.revenue.net - costs.estimated.total) * 100) / 100;
      const figure = label => md.locator(`[data-key=finished] dl div:has(dt:text-is("${label}")) dd`).innerText();
      check('Estimated profit is net value less the estimated total, apart from the actual profit',
        num(await figure('Estimated profit')) === wantEstimate && (await figure('Estimated profit')) !== (await figure('Actual profit')), `${await figure('Estimated profit')} / ${await figure('Actual profit')} / ${wantEstimate}`);
      check('The twelve-stage line sits above the finished card', await md.evaluate(() => { const l = document.querySelector('.mline.full'), f = document.querySelector('[data-key=finished]'); return !!(l && f && (l.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING)); }), 'order');
      check('The lab row tells the failed test and its pass as one story', /Failed .*, then passed /.test(summary), summary.slice(0, 1200));
      check('Each bill shows the purchase order it belongs to', /For PO-/.test(summary), summary.slice(0, 900));
      const final = await orderState(md, orderId);
      const invoice2 = station(final, 'billing').records.filter(r => r.entity === 'invoices');
      check('One invoice for the whole order, fully paid, costs reconciled', invoice2.length === 1 && invoice2[0].status === 'paid' && costs.revenue.outstanding === 0 && costs.reconciliation.difference === 0, JSON.stringify({ outstanding: costs.revenue.outstanding, difference: costs.reconciliation.difference }));
      const order = (await data(md, `/r/sales_orders/${orderId}`)).record;
      check('Order is dispatched in full and settled', order.status === 'dispatched' && order.settled_at && order.lines[0].shipped_qty === 50000, JSON.stringify([order.status, order.settled_at, order.lines[0].shipped_qty]));
      const lots = (await data(md, '/reports/stock_on_hand')).rows.filter(r => r.code === 'RFN500' && r.site.endsWith('Kinshasa'));
      check('Finished stock at Kinshasa fell by what was shipped', lots.reduce((n, r) => n + r.qty, 0) === 0, JSON.stringify(lots));
      await open(md, '#/network');
      await md.getByRole('button', { name: /^Finished/ }).click();
      await md.locator('.network-lines').waitFor();
      check('Orders list shows compact lines with the three filters', await md.locator('.network-lines > li').count() > 0 && await md.getByRole('button', { name: /^Needs me/ }).count() === 1 && await md.getByRole('button', { name: /^Late/ }).count() === 1 && await md.getByRole('button', { name: /^Finished/ }).count() === 1, 'filters');
      await md.getByLabel('Search orders').fill('kasai');
      check('Search narrows the list', await md.locator('.network-lines > li:not([hidden])').count() === 1, 'search');
      ran.A = orderId;
    }

    // ======================= B: 500 bottles covered by stock at Lubumbashi, a person at every stage =======================
    if (ONLY.includes('B')) {
      const lub = await as('lubumbashi');
      await newOrder(md, { customer: 'freshdrop  distributor', qty: 500, days: 14 });
      check('A known customer typed in other case or spacing is not "New"', !/New: /.test(await text(md)), 'shown as new');
      const recipeWords = await md.locator('select[name=recipe_version_id] option').first().innerText();
      check('The recipe choice is short and described below the field', /^Standard recipe, version \d+$/.test(recipeWords.trim()) && /Same ingredients as the standard recipe/.test(await text(md)), recipeWords);
      const before = (await data(md, '/r/customers?size=100')).rows.length;
      await md.fill('input[name=customer]', 'Katanga Fresh Market');
      check('A new customer typed for order B shows New:', /New: Katanga Fresh Market/.test(await text(md)), 'no hint');
      const orderB = await saveOrder(md);
      check('The new customer exists once, added at save', (await data(md, '/r/customers?size=100')).rows.length === before + 1, 'customers');
      const lifeB = await orderState(md, orderB);
      let seen = doneKeys(lifeB);
      // One step at a time: exactly the expected stages become done, nothing else moves, and Allocate is not offered before the lab sign-off.
      const step = async (label, page, act, expectDone, wait) => {
        await act();
        if (wait) await until(page, orderB, wait.key, wait.looks);
        else await page.waitForTimeout(600);
        const life = await orderState(md, orderB);
        const now = doneKeys(life);
        const moved = now.filter(k => !seen.includes(k)), lost = seen.filter(k => !now.includes(k));
        const offered = life.stations.some(st => (st.next || []).some(n => n.action === 'allocate' || n.action === 'fulfil') || (st.records || []).some(r => (r.actions || []).some(a => ['allocate', 'fulfil'].includes(a.key))));
        const labDone = station(life, 'laboratory').look === 'done';
        check(`B: ${label}: moved ${JSON.stringify(expectDone)} only`, JSON.stringify(moved) === JSON.stringify(expectDone) && !lost.length, JSON.stringify({ moved, lost }));
        check(`B: ${label}: Allocate stock is ${labDone ? 'allowed now' : 'not offered yet'}`, labDone || !offered, JSON.stringify(life.stations.map(st => [st.key, (st.next || []).map(n => n.action)])));
        seen = now;
        return life;
      };
      await step('MD assigns to Lubumbashi', md, async () => { await md.getByRole('button', { name: 'Assign to Lubumbashi plant' }).click(); }, ['assignment'], { key: 'assignment', looks: ['done'] });
      // right after Assign the Plant Manager of that plant sees the stock count
      await open(lub, `#/order/${orderB}`);
      check('The count is offered to the Plant Manager right after Assign', /Count the stock/.test(await text(lub)) && await lub.locator('[data-key=next-stock-check]').count() === 1, (await text(lub)).slice(0, 300));
      // the other plant's manager is told in plain words, naming the manager
      await open(plant, `#/order/${orderB}`);
      const other = await text(plant);
      check('The other plant is told in plain words who manages the order', /belongs to the Lubumbashi plant/.test(other) && /Its manager is Alain Kalala/.test(other), other.slice(0, 500));
      await open(plant, '#/');
      // the creator may not sign
      await open(md, `#/order/${orderB}?at=budget`);
      check('The creator is offered no sign-off', await md.locator('[data-key=next-signoff]').count() === 0, 'sign-off offered to the creator');
      const refused = await send(md, 'POST', `/orders/${orderB}/signoff`, { stage: 'budget' });
      check('The creator is refused when signing the budget', refused.status === 403 || refused.status === 409, JSON.stringify(refused));
      await open(lub, `#/order/${orderB}?at=materials`);
      await step('Lubumbashi counts the stock, though stock covers the order', lub, async () => {
        await lub.locator('[data-key=next-stock-check]').click();
        const counting = await dlg(lub).innerText();
        check('The count lists the finished product and what the other plant holds', /Counted quantity/.test(counting) && /Other plant holds/.test(counting) && /RTD Fruit Nectar/.test(counting), counting.slice(0, 400));
        await press(lub, 'Save the count', 'dialog[open]');
        await shut(lub);
      }, ['materials'], { key: 'materials', looks: ['done'] });
      const sign = async (page, stage, label, { fail = false, picture = null } = {}) => {
        await open(page, `#/order/${orderB}?at=${stage}`);
        const can = await page.locator('[data-key=next-signoff]').count();
        check(`${stage}: the sign-off is offered to ${roleOf.get(page)}`, can === 1, `buttons: ${can}`);
        const mine = async () => {
          await page.locator('[data-key=next-signoff]').click();
          const said = await dlg(page).innerText();
          check(`${stage}: the sign-off says what is confirmed and what was checked`, /You confirm/.test(said) && /What was checked/.test(said) && /Result/.test(said) && /Note/.test(said), said.slice(0, 300));
          return said;
        };
        if (fail) {
          await step(`${label}: a failed sign-off (a note is required)`, page, async () => {
            await mine();
            await probe(page, `${stage} sign-off dialog`);
            if (picture) state.shots[picture] = await shot(page, picture);
            await dlg(page).locator('input[value=fail]').check();
            await press(page, 'Sign', 'dialog[open]');
            check(`${stage}: a fail without a note is refused beside the field`, /Say why it fails/.test(await dlg(page).innerText()), 'no message');
            await dlg(page).locator('textarea[name=note]').fill('Not ready. Checked again after the correction.');
            await press(page, 'Sign', 'dialog[open]');
            await shut(page);
          }, [], { key: stage, looks: ['problem'] });
          await open(page, `#/order/${orderB}?at=${stage}`);
        }
        return step(`${label}: signed by ${roleOf.get(page)}`, page, async () => { await mine(); await press(page, 'Sign', 'dialog[open]'); await shut(page); }, [stage], { key: stage, looks: ['done'] });
      };
      await sign(finance, 'budget', 'Budget', { fail: true, picture: 'budget-signoff' });
      // the MD home while this order is open
      await open(md, '#/');
      await md.locator('[data-key=decisions]').waitFor();
      state.shots.mdHome = await shot(md, 'md-home-order-open');
      await sign(lub, 'purchasing', 'Purchasing');
      await sign(quality, 'incoming', 'Incoming materials');
      await sign(lub, 'production', 'Production');
      await sign(quality, 'laboratory', 'Laboratory', { fail: true, picture: 'lab-signoff' });
      await open(lub, `#/order/${orderB}?at=dispatch`);
      await step('Lubumbashi allocates the stock', lub, async () => {
        await lub.locator('[data-key=next-allocate]').click();
        await press(lub, 'Allocate stock', 'dialog[open]');
        await shut(lub);
      }, [], null);
      await step('Lubumbashi ships the order', lub, async () => {
        await lub.locator('[data-key=next-dispatch]').click();
        await dlg(lub).locator('input[name=transporter]').fill('Lubumbashi Haulage');
        await dlg(lub).locator('input[name=vehicle]').fill('LUB-1180');
        await dlg(lub).locator('input[name=driver]').fill('Eric Kalenga');
        await dlg(lub).locator('button.btn.pri').click();
        await shut(lub);
      }, [], { key: 'billing', looks: ['now', 'waiting'] });
      const shippedB = await orderState(finance, orderB);
      check('B: one invoice after the one shipment', station(shippedB, 'billing').records.filter(r => r.entity === 'invoices').length === 1, 'invoices');
      const noteB = station(shippedB, 'dispatch').records.find(r => r.entity === 'dispatches');
      await open(lub, `#/order/${orderB}?at=dispatch`);
      await step('Lubumbashi records the delivery', lub, async () => {
        await lub.locator(`[data-key=next-deliver-${noteB.id}]`).click();
        await dlg(lub).locator('input[name=received_by]').fill('Warehouse, Katanga Fresh Market');
        await dlg(lub).locator('button.btn.pri').click();
        await shut(lub);
      }, ['dispatch'], { key: 'dispatch', looks: ['done'] });
      await open(finance, `#/order/${orderB}?at=billing`);
      const total = Number((await data(finance, `/r/sales_orders/${orderB}`)).record.total);
      await step('Finance records the full payment', finance, async () => {
        await finance.locator('[data-key=next-receipt]').click();
        await dlg(finance).locator('input[name=amount]').fill(String(total));
        await dlg(finance).locator('input[name=reference]').fill('BNK-2026-0602');
        await dlg(finance).locator('button.btn.pri').click();
        await shut(finance);
      }, ['billing'], { key: 'billing', looks: ['done'] });
      await open(finance, `#/order/${orderB}?at=review`);
      const finishedB = await step('Finance settles the order', finance, async () => {
        await finance.locator('[data-key=next-settle]').click();
        await dlg(finance).locator('button.btn.pri').click();
        await shut(finance);
      }, ['review'], { key: 'review', looks: ['done'] });
      check('Order B finished with every one of the twelve stages done by a person', finishedB.stations.length === 12 && finishedB.stations.every(st => st.look === 'done'), JSON.stringify(finishedB.stations.map(st => st.look)));
      const signed = (await orderState(md, orderB)).history.filter(row => /sign/i.test(row.text)).length;
      check('The sign-offs are on the order history', signed >= 5, String(signed));
      ran.B = orderB;
    }

    // ======================= C: a recipe request written by Quality, approved by the MD, used by the order =======================
    if (ONLY.includes('C')) {
      await newOrder(md, { customer: 'Marchés Kitoko SARL', qty: 200, days: 20, request: 'Less sugar for the coast market, 10% less sucrose.' });
      check('The request for a new recipe is shown on the new order before it is saved', /A new recipe will be requested from Quality/.test(await text(md)), 'no line');
      const orderC = await saveOrder(md);
      await md.getByText('Details behind the comparison').click();
      await md.getByRole('button', { name: 'Assign to Kinshasa plant' }).click();
      await until(md, orderC, 'assignment', ['done']);
      const lifeC = await orderState(md, orderC);
      check('The recipe request locks the stock count', station(lifeC, 'materials').look === 'locked' && lifeC.order.recipe_request?.status === 'open', JSON.stringify([station(lifeC, 'materials').look, lifeC.order.recipe_request]));
      await open(plant, `#/order/${orderC}?at=materials`);
      check('The plant sees the stock count waiting for the recipe', /Quality must finish the new recipe first/.test(await text(plant)) && await plant.locator('[data-key=next-stock-check]').count() === 0, (await text(plant)).slice(0, 400));
      // Quality opens the order and writes the recipe from its request
      await open(quality, `#/order/${orderC}?at=materials`);
      check('Quality sees the request and a button to write the recipe', await quality.locator('[data-key=write-recipe]').count() === 1, (await text(quality)).slice(0, 400));
      await quality.locator('[data-key=write-recipe]').click();
      await quality.getByRole('heading', { name: 'What goes into it?' }).waitFor();
      const amount = quality.locator('input[aria-label^="Quantity for"]').first();
      const was = Number(await amount.inputValue());
      await amount.fill(String(Math.round(was * 0.9 * 1e6) / 1e6));
      await press(quality, 'Next');
      await quality.locator('textarea').first().fill('Ten percent less for the order asked by the MD.');
      await press(quality, 'Submit for approval');
      for (let i = 0; i < 40 && !(await orderState(quality, orderC)).order.recipe_request.version_id; i++) await quality.waitForTimeout(250); // the saved record, not the passing message
      const version = await orderState(quality, orderC);
      check('Quality sent a custom version for this order', Boolean(version.order.recipe_request.version_id), JSON.stringify(version.order.recipe_request));
      const own = await send(quality, 'POST', `/recipes/versions/${version.order.recipe_request.version_id}/approve`, { version: 2 });
      check('Quality cannot approve its own recipe', own.status === 403 || own.status === 409, JSON.stringify(own));
      // the MD approves
      const itemId = (await orderState(md, orderC)).order.lines[0].item_id;
      await open(md, `#/recipes?product=${itemId}`);
      await press(md, 'Approve');
      await dlg(md).locator('textarea').fill('The order needs the lower sugar version.');
      await press(md, 'Approve', 'dialog[open]');
      await shut(md);
      const usedC = (await data(md, `/r/sales_orders/${orderC}`)).record;
      check('The approved recipe is used by the order and the request is closed', usedC.lines[0].recipe_version_id === version.order.recipe_request.version_id, JSON.stringify(usedC.lines[0]));
      const after = await orderState(md, orderC);
      check('The stock count is open again for the plant', station(after, 'materials').look !== 'locked' && after.order.recipe_request?.status === 'done', JSON.stringify([station(after, 'materials').look, after.order.recipe_request]));
      await open(plant, `#/order/${orderC}?at=materials`);
      await plant.locator('[data-key=next-stock-check]').waitFor({ timeout: 10000 }).catch(() => {}); // the open page refreshes itself
      check('The plant is offered the count again', await plant.locator('[data-key=next-stock-check]').count() === 1, (await text(plant)).slice(0, 300));
      ran.C = orderC;
    }

    // ======================= D: another request, withdrawn by the MD =======================
    if (ONLY.includes('D')) {
      await newOrder(md, { customer: 'Négoce Bupole SARL', qty: 100, days: 20, request: 'A sweeter version for a trial.' });
      const orderD = await saveOrder(md);
      await md.getByRole('button', { name: 'Assign to Kinshasa plant' }).click();
      await until(md, orderD, 'assignment', ['done']);
      check('The second request locks the count', station(await orderState(md, orderD), 'materials').look === 'locked', 'not locked');
      await open(md, `#/order/${orderD}?at=materials`);
      await md.locator('[data-key=recipe-request]').getByRole('button', { name: 'Withdraw the request' }).click();
      await dlg(md).locator('textarea[name=note]').fill('The standard recipe will do.');
      await press(md, 'Withdraw', 'dialog[open]');
      await shut(md);
      const afterD = await orderState(md, orderD);
      check('The withdrawn request unlocks the count and the standard recipe is used', station(afterD, 'materials').look !== 'locked' && afterD.order.recipe_request?.status === 'withdrawn', JSON.stringify([station(afterD, 'materials').look, afterD.order.recipe_request]));
      await open(plant, `#/order/${orderD}?at=materials`);
      check('The plant is offered the count', await plant.locator('[data-key=next-stock-check]').count() === 1, 'no count');
      ran.D = orderD;
    }

    // ======================= the records at the end =======================
    if (ONLY.join() === 'A,B,C,D') {
      const win = { from: '2000-01-01', to: tomorrow(30) };
      const tb = await data(md, `/reports/trial_balance?from=${win.from}&to=${win.to}`);
      check('The ledger balances: debits equal credits', Math.abs(tb.totals.debit - tb.totals.credit) < 0.005, JSON.stringify(tb.totals));
      const recv = await data(md, `/reports/receivables?to=${win.to}`);
      check('No customer owes anything', recv.rows.length === 0, JSON.stringify(recv.rows.slice(0, 3)));
      const owed = await data(md, '/reports/supplier_bills');
      const open_ = (owed.rows || []).filter(r => Number(r.balance ?? r.due ?? r.outstanding ?? 0) > 0);
      check('No supplier is owed anything', open_.length === 0, JSON.stringify({ columns: owed.columns?.map(c => c.key), open: open_.slice(0, 3) }));
      for (const [name, id] of [['A', ran.A], ['B', ran.B]]) {
        const invs = station(await orderState(md, id), 'billing').records.filter(r => r.entity === 'invoices');
        check(`Order ${name} has one invoice`, invs.length === 1, JSON.stringify(invs.map(i => i.label)));
      }
      const stock = (await data(md, '/reports/stock_on_hand')).rows.filter(r => r.code === 'RFN500');
      const at = site => stock.filter(r => r.site.endsWith(site) && r.status === 'available').reduce((n, r) => n + r.qty, 0);
      check('Finished stock moved by what was shipped: Kinshasa to 0, Lubumbashi 1,850 to 1,350', at('Kinshasa') === 0 && at('Lubumbashi') === 1350, JSON.stringify({ kin: at('Kinshasa'), lub: at('Lubumbashi') }));
      // ---- every chart in the MD's Order charts tab is the number in its report ----
      await open(md, '#/order-charts');
      await md.locator('[data-key=mdh-glance]').waitFor();
      await md.waitForTimeout(800);
      const charts = await md.evaluate(() => Object.fromEntries([...document.querySelectorAll('.gl-card')].map(card => [card.dataset.key, [...card.querySelectorAll('.gl-table tbody tr')].map(tr => [...tr.children].map(c => c.textContent.trim()))])));
      const total = rows => rows.reduce((t, r) => t + num(r[1]), 0);
      const year = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 11, 1)).toISOString().slice(0, 10);
      const product = await data(md, `/reports/revenue_by_product?from=${year}&to=${tomorrow(0)}`);
      const eq = (a, b) => Math.abs(a - b) < 0.5;
      check('Chart: sales by month, by customer and by product agree with the sales report', eq(total(charts.month || []), product.totals.revenue) && eq(total(charts.customer || []), product.totals.revenue) && eq(total(charts.product || []), product.totals.revenue),
        JSON.stringify({ month: total(charts.month || []), customer: total(charts.customer || []), product: total(charts.product || []), report: product.totals.revenue }));
      const network = await data(md, '/orders/network');
      check('Chart: open orders by step add up to the open orders', (charts.stage || []).reduce((t, r) => t + num(r[1]), 0) === network.orders.length, JSON.stringify({ chart: charts.stage, orders: network.orders.length }));
      const newest = [...network.orders].sort((a, b) => b.id - a.id), latest = newest.find(o => Number(o.cost_so_far) > 0) || newest[0];
      const lc = await data(md, `/orders/${latest.id}/costs`);
      const parts = Object.fromEntries((charts.cost || []).map(r => [r[0], num(r[1])]));
      check('Chart: cost of the latest order is its cost report', !charts.cost || (eq(parts.Material || 0, lc.incurred.material) && eq(parts.Conversion || 0, lc.incurred.conversion) && eq(parts.Freight || 0, lc.incurred.freight)), JSON.stringify({ parts, incurred: lc.incurred }));
      let stockOk = true;
      for (const row of charts.stock || []) {
        const site = network.filters.sites.find(s => String(s.name).endsWith(row[0].replace(/ plant$/, '')));
        const plan = await data(md, `/reports/material_plan?site_id=${site.id}`);
        const short = plan.rows.filter(r => Number(r.on_hand || 0) + Number(r.inbound || 0) < Number(r.demand || 0)).length;
        if (num(row[2]) !== short || num(row[1]) !== plan.rows.length - short) stockOk = false;
      }
      check('Chart: stock against need agrees with the material plan of each plant', stockOk, JSON.stringify(charts.stock));
    }
    soft('No text with a flavour word, a raw status key, "Not available" or a broken value appeared on any screen', faults.size === 0, [...faults].slice(0, 12).map(([k, v]) => `${k} (${v})`).join(' ; '));
    console.log(JSON.stringify({ orders: ran, problems, shots: Object.keys(state.shots) }));
  } finally {
    if (problems.length) console.log(JSON.stringify({ problems }));
    if (faults.size) console.log(JSON.stringify({ visibleTextFaults: [...faults].map(([k, v]) => `${k} (${v})`) }));
    await browser.close();
  }
}

main().then(() => {
  const failed = results.filter(r => !r.ok).map(r => r.step);
  console.log(JSON.stringify({ summary: { steps: results.length, passed: results.length - failed.length, failed } }));
}, err => { if (!err.reported) console.log(JSON.stringify({ step: 'aborted', ok: false, detail: err.stack.split('\n').slice(0, 4).join(' | ') })); process.exitCode = 1; })
  .finally(() => { if (server) server.kill(); });
