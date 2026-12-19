'use strict';
// Two orders, played by hand through the real screens: MD, Plant Manager, Quality Manager, Finance Head.
// Every step is a click or a typed field in a headless browser; the API is read only to check that records and quantities really changed.
//
//   node tests/ui/journey.js            starts its own server on port 3118 with fresh records in .scratch-3118, then removes it
//   BASE_URL=... ERP_PASSWORD=... node tests/ui/journey.js     uses a server that is already running (fresh records expected)
//
// Needs Playwright (JOURNEY_PLAYWRIGHT=<path to the playwright package>, or one in the npm cache) and Chrome or Edge. Not part of `npm test`.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.JOURNEY_PORT || 3118);
// JOURNEY_SERVER_ROOT: run another checkout's server code (read only) against the screens in this one.
const SERVER_ROOT = process.env.JOURNEY_SERVER_ROOT || ROOT;
const SCRATCH = path.join(ROOT, `.scratch-${PORT}`);
const SHOTS = path.join(SCRATCH, 'shots');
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
  let root = ROOT;
  if (SERVER_ROOT !== ROOT) {
    // Server code from the other checkout, these screens, one scratch folder.
    root = path.join(SCRATCH, 'srv');
    for (const name of ['server', 'config', 'data', 'package.json']) fs.cpSync(path.join(SERVER_ROOT, name), path.join(root, name), { recursive: true });
    fs.cpSync(path.join(ROOT, 'web'), path.join(root, 'web'), { recursive: true });
  }
  const env = { ...process.env, ERP_DATA_DIR: path.join(SCRATCH, 'db'), PORT: String(PORT), HOST: '127.0.0.1' };
  const seeded = spawnSync(process.execPath, ['server/seed.js'], { cwd: root, env, encoding: 'utf8' });
  password = /shown once\): (\S+)/.exec(seeded.stdout)?.[1];
  if (!password) throw new Error('Seeding failed: ' + seeded.stdout + seeded.stderr);
  server = spawn(process.execPath, ['server/index.js'], { cwd: root, env, stdio: 'ignore' });
  base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/api/me'); return; } catch { await new Promise(r => setTimeout(r, 200)); } }
  throw new Error('The server did not start.');
}

const log = (step, ok, detail = '') => { results.push({ step, ok }); console.log(JSON.stringify({ step, ok, detail })); };
const check = (step, ok, detail) => { log(step, Boolean(ok), ok ? '' : detail); if (!ok) throw Object.assign(new Error(`${step}: ${detail}`), { reported: true }); };

async function main() {
  const { chromium } = require(findPlaywright());
  await start();
  fs.mkdirSync(SHOTS, { recursive: true });
  const proof = path.join(SCRATCH, 'proof.txt');
  fs.writeFileSync(proof, 'Supporting document for the order.\n');
  const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, executablePath: exe });
  const sessions = {};
  const problems = [];

  async function as(role) {
    if (sessions[role]) return sessions[role];
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    const page = await context.newPage();
    page.on('pageerror', e => problems.push(`${role} page error: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) problems.push(`${role} console: ${m.text().slice(0, 200)}`); });
    page.on('response', async r => { if (r.status() >= 400 && r.url().includes('/api/') && !/\/api\/me$/.test(r.url()) && !(role === 'quality' && /orders\/network/.test(r.url()))) problems.push(`${role} ${r.status()} ${r.request().method()} ${r.url().replace(base, '').replace(/\?.*/, '')}: ${(await r.text().catch(() => '')).slice(0, 120)}`); });
    await page.goto(base + '/');
    await page.fill('input[type=email]', `${role}@brimworks.internal`);
    await page.fill('input[type=password]', password);
    await page.click('form.card button.btn.pri');
    await page.waitForFunction(() => !document.querySelector('input[type=password]'), null, { timeout: 15000 });
    return (sessions[role] = page);
  }
  // Reads for checking only. Each call uses the signed-in page's own session.
  const data = (page, url) => page.evaluate(async u => (await (await fetch('/api' + u)).json()).data, url);
  const open = async (page, hash) => { await page.evaluate(h => { location.hash = h; }, hash); await page.waitForTimeout(500); };
  const press = async (page, name, scope = 'body') => { const b = page.locator(scope).getByRole('button', { name, exact: true }).first(); await b.waitFor({ timeout: 8000 }); await b.click(); };
  const dlg = page => page.locator('dialog[open]');
  const shut = async page => { await dlg(page).waitFor({ state: 'detached', timeout: 10000 }); await page.waitForTimeout(400); };
  const text = page => page.evaluate(() => document.body.innerText);
  // Narrow screen and dark mode, read as numbers: sideways scroll, clipped text, money split from its currency.
  const probe = async (page, label) => {
    const out = {};
    for (const [mode, size, scheme] of [['narrow', { width: 390, height: 844 }, 'light'], ['dark', { width: 1440, height: 900 }, 'dark']]) {
      await page.setViewportSize(size); await page.emulateMedia({ colorScheme: scheme }); await page.waitForTimeout(300);
      out[mode] = await page.evaluate(() => {
        const root = document.querySelector('main') || document.body;
        const clipped = [...root.querySelectorAll('label, .oj-row, .oj-figs dd, .oj-figs dt, select, button, th, td')].filter(e => e.offsetParent && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflow !== 'visible' && e.tagName !== 'SELECT').length;
        return { sideways: document.documentElement.scrollWidth > innerWidth + 1, clipped, split: /CDF\s*$/m.test(root.innerText) };
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 }); await page.emulateMedia({ colorScheme: 'light' }); await page.waitForTimeout(200);
    state.probes = { ...state.probes, [label]: out };
    check(`${label} fits at 390 px and in dark`, Object.values(out).every(o => !o.sideways && !o.clipped && !o.split), JSON.stringify(out));
  };
  const shot = async (page, name) => { await page.waitForTimeout(500); const file = path.join(SHOTS, name + '.png'); await page.screenshot({ path: file }); return file; };
  const orderState = async (page, id) => data(page, `/orders/${id}/lifecycle`);
  const station = (life, key) => life.stations.find(s => s.key === key);
  // Waits until the server reports a step in a given look, so the next click is made on the real state.
  const until = async (page, id, key, looks) => {
    for (let i = 0; i < 30; i++) { const life = await orderState(page, id); if (looks.includes(station(life, key).look)) return life; await page.waitForTimeout(300); }
    throw new Error(`${key} did not reach ${looks}`);
  };

  const MAT = { concentrate: /concentrate/i, bottle: /PET bottle/i, label: /label/i };
  const pickProduct = async page => {
    const label = await page.locator('select[name=item_id] option').evaluateAll(options => options.map(option => option.textContent).find(text => /^(RTD Fruit Nectar|Mango Juice)/.test(text)));
    await page.selectOption('select[name=item_id]', { label });
  };
  const state = { shots: {} };
  try {
    // ---- 1. MD places the order ----
    const md = await as('md');
    await open(md, '#/order/new');
    const buyer = process.env.JOURNEY_CUSTOMER || 'Kasai Foods Distribution';
    await md.fill('input[name=customer]', buyer);
    if (!process.env.JOURNEY_CUSTOMER) check('A name the list does not have shows New: before it is saved', new RegExp(`New: ${buyer}`).test(await text(md)), 'no hint');
    await pickProduct(md);
    await md.fill('input[name=qty]', '50000');
    await md.waitForFunction(() => document.querySelector('input[name=unit_price]').value !== '');
    const due = new Date(Date.now() + 21 * 864e5).toLocaleDateString('en-CA');
    await md.fill('input[name=due_date]', due);
    const form = await text(md);
    check('New order shows stock per plant', /Kinshasa plant\s*10,000 bottles/.test(form) && /Lubumbashi plant\s*1,850 bottles/.test(form), form.slice(0, 600));
    check('New order shows a total with excise and VAT', /Excise 10%/.test(form) && /VAT 16%/.test(form) && /CDF 104,951,000\.00/.test(form), form.slice(0, 900));
    state.shots.new = await shot(md, 'new-order');
    await probe(md, 'New order');
    // a refusal keeps what was typed
    await md.fill('input[name=due_date]', '');
    await press(md, 'Save and compare plants');
    check('Missing deadline is shown beside the field', /Delivery deadline is required/.test(await text(md)) && (await md.inputValue('input[name=qty]')) === '50000', 'no field message');
    await md.fill('input[name=due_date]', due);
    await press(md, 'Save and compare plants');
    await md.waitForURL(/#\/order\/\d+/);
    const orderId = Number(/#\/order\/(\d+)/.exec(md.url())[1]);
    await md.locator('[data-key=plants]').waitFor();
    // ---- 2. plant comparison ----
    const compare = await text(md);
    check('Plant comparison recommends Kinshasa in one sentence', /Kinshasa plant is recommended, based on stock, capacity, materials and cost/.test(compare), compare.slice(0, 800));
    check('Plant comparison has one button per plant', await md.locator('[data-key=assign-1]').count() === 1 && await md.locator('[data-key=assign-2]').count() === 1, 'buttons');
    state.shots.compare = await shot(md, 'plant-comparison');
    await md.getByText('Details behind the comparison').click();
    await md.getByRole('button', { name: 'Assign to Kinshasa plant' }).click();
    const life = await until(md, orderId, 'assignment', ['done']);
    check('MD assigns the order to Kinshasa', life.order.site.name.endsWith('Kinshasa') && life.order.status === 'confirmed', JSON.stringify(life.order.status));
    state.orderId = orderId;
    fs.writeFileSync(path.join(SCRATCH, 'state.json'), JSON.stringify({ orderId }));
    // ---- 3. Plant Manager counts the stock, prepares and quotes the purchases ----
    const plant = await as('plant');
    await open(plant, `#/order/${orderId}`);
    check('Plant Manager is taken to the stock check', /Count the stock/.test(await text(plant)) && /Materials checked/.test(await text(plant)), 'no stock check button');
    await press(plant, 'Count the stock');
    const counting = await dlg(plant).innerText();
    check('Stock check shows system and counted quantity', /System quantity/.test(counting) && /Counted quantity/.test(counting) && MAT.concentrate.test(counting), counting.slice(0, 300));
    await probe(plant, 'Stock count');
    await press(plant, 'Save the count', 'dialog[open]');
    await shut(plant);
    await until(plant, orderId, 'materials', ['done']);
    check('Stock count is recorded', (await data(plant, `/orders/${orderId}/lifecycle`)).stations.find(s => s.key === 'materials').look === 'done', 'materials not done');
    await open(plant, `#/order/${orderId}?at=budget`);
    await press(plant, 'Prepare purchase requests');
    await plant.locator('[data-key^=rq-]').first().waitFor();
    check('Three purchase requests are prepared for the shortage', await plant.locator('[data-key^=rq-]').count() === 3, 'requests');
    // One quote per material, then the one chosen. The second round answers Finance's reason with a second label quote.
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
    await quote(MAT.concentrate, 'Vergers Kalamu SARL', 4700, 7);
    await quote(MAT.concentrate, 'Pulpe Lomami SARL', 4500, 5);
    await quote(MAT.bottle, 'Plastiques Kinsuka SARL', 188, 4);
    await quote(MAT.label, 'Imprimerie Lufira SARL', 32, 3);
    await choose(MAT.concentrate, 'Pulpe Lomami');
    const card = plant.locator('[data-key^=rq-]', { hasText: MAT.concentrate });
    check('Quotes are listed per material and one is chosen', (await card.innerText()).includes('Vergers Kalamu') && (await card.innerText()).includes('Chosen'), await card.innerText());
    check('Quotation files are attached', (await data(plant, `/orders/${orderId}/lifecycle`)).documents.filter(d => d.entity === 'requests').length >= 3, 'files');
    await press(plant, 'Send the budget to Finance');
    const sending = await dlg(plant).innerText();
    check('Send to Finance shows the total and the list', /Total requested/.test(sending) && /Pulpe Lomami/.test(sending) && /CDF 2,/.test(sending), sending.slice(0, 400));
    await press(plant, 'Send to Finance', 'dialog[open]');
    await shut(plant);
    await until(plant, orderId, 'budget', ['waiting']);
    // ---- 4. Finance rejects, then approves ----
    const finance = await as('finance');
    await open(finance, `#/order/${orderId}?at=budget`);
    await press(finance, 'Reject the budget');
    const deciding = await dlg(finance).innerText();
    check('Budget decision shows value, estimated cost and quotes', /Order value/.test(deciding) && /Estimated cost/.test(deciding) && /Other quotes: Vergers Kalamu/.test(deciding), deciding.slice(0, 700));
    state.shots.budget = await shot(finance, 'budget-decision');
    await press(finance, 'Reject', 'dialog[open]');
    check('Rejecting without a reason is refused beside the field', /Say why the budget is rejected/.test(await dlg(finance).innerText()), 'no message');
    await dlg(finance).locator('textarea[name=note]').fill('The label price is above the last order. Ask for a second quote.');
    await press(finance, 'Reject', 'dialog[open]');
    await shut(finance);
    const rejected = await until(finance, orderId, 'budget', ['problem']);
    check('The rejection reaches the plant with its reason', /label price is above/.test(station(rejected, 'budget').sentence), station(rejected, 'budget').sentence);
    await open(plant, `#/order/${orderId}?at=budget`);
    await press(plant, 'Prepare new purchase requests');
    await plant.locator('[data-key^=rq-]').first().waitFor();
    await quote(MAT.concentrate, 'Pulpe Lomami SARL', 4500, 5);
    await quote(MAT.bottle, 'Plastiques Kinsuka SARL', 188, 4);
    await quote(MAT.label, 'Imprimerie Lufira SARL', 32, 3);
    await quote(MAT.label, 'Films Lemba SARL', 29, 4);
    await choose(MAT.label, 'Films Lemba');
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
    // Finance attaches the bill files; the Plant Manager's role cannot attach files to bills (reported).
    // ---- 6. Quality inspects the three deliveries ----
    const quality = await as('quality');
    for (const material of [MAT.concentrate, MAT.bottle, MAT.label]) {
      await open(quality, '#/');
      await quality.locator('a.rh-row', { hasText: material }).first().click();
      await quality.getByRole('button', { name: 'Record a test' }).click();
      const box = dlg(quality);
      const shown = await box.innerText();
      check(`Incoming test for ${material} asks only the delivery checks`, /Appearance/.test(shown) && /Supplier certificate/.test(shown) && !/Brix/.test(shown), shown.slice(0, 300));
      for (const name of ['appearance', 'quantity_ok', 'certificate_ok']) await box.locator(`select[name=${name}]`).selectOption('pass');
      await press(quality, 'Save', 'dialog[open]');
      await shut(quality);
      await quality.waitForURL(/#\/r\/inspections\/\d+/);
      await press(quality, 'Release lot');
      await press(quality, 'Release lot', 'dialog[open]');
      await shut(quality);
    }
    const inspected = await until(plant, orderId, 'incoming', ['done']);
    check('All three deliveries are released for production', station(inspected, 'incoming').look === 'done' && station(inspected, 'production').look !== 'locked', JSON.stringify(station(inspected, 'incoming').look));
    // ---- 7. Plant Manager plans and runs production ----
    await open(plant, `#/order/${orderId}?at=production`);
    await plant.getByRole('button', { name: 'Create work order' }).click();
    const planning = await dlg(plant).innerText();
    check('Production plan asks for line, workforce, shift and dates only', /Line/.test(planning) && /Assigned to/.test(planning) && /Shift/.test(planning) && !/Sales order/.test(planning), planning.slice(0, 400));
    const wo = dlg(plant);
    await wo.locator('select[name=line_id]').selectOption({ label: 'Juice bottling' });
    await wo.getByText(/Machines on this line|No machines are recorded/).waitFor();
    await wo.locator('input[name=planned_date]').fill(new Date(Date.now() + 864e5).toLocaleDateString('en-CA'));
    await wo.locator('input[name=planned_end]').fill(new Date(Date.now() + 3 * 864e5).toLocaleDateString('en-CA'));
    await wo.locator('select[name=assignee_id]').selectOption({ label: 'Joël Banza' });
    await wo.locator('select[name=supervisor_id]').selectOption({ label: 'Mireille Kasongo' });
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
    const made = await until(plant, orderId, 'laboratory', ['now', 'waiting']);
    const wo2 = await data(plant, `/r/work_orders/${workOrder.id}`);
    check('Production is recorded with a batch', wo2.record.status === 'completed' && wo2.record.qty_good === 40000 && wo2.record.lot_id, JSON.stringify(wo2.record));
    // ---- 8. Quality tests the batch: one failed result, then a passing retest ----
    const batch = wo2.record.lot_id;
    await open(quality, `#/r/lots/${batch}`);
    await press(quality, 'Record a test');
    const lab = dlg(quality);
    check('Batch test asks for readings and the report file', /Brix/.test(await lab.innerText()) && !/Supplier certificate/.test(await lab.innerText()) && /Lab report/.test(await lab.innerText()), (await lab.innerText()).slice(0, 300));
    await lab.locator('input[name=brix]').fill('12');
    await lab.locator('input[name=co2]').fill('0');
    await lab.locator('input[name=ph]').fill('3.4');
    await lab.locator('input[name=fill_ml]').fill('505');
    await lab.locator('select[name=micro]').selectOption('fail');
    await lab.locator('input[type=file]').setInputFiles(proof);
    await press(quality, 'Save', 'dialog[open]');
    await shut(quality);
    await quality.waitForURL(/#\/r\/inspections\/\d+/);
    check('A failed lab result locks the batch', /Fail/i.test(await text(quality)) && !(await quality.getByRole('button', { name: 'Release lot' }).count()), 'release offered after a fail');
    const lockedLife = await orderState(plant, orderId);
    check('The order shows the failed test as a problem', station(lockedLife, 'laboratory').look === 'problem', station(lockedLife, 'laboratory').look);
    await press(quality, 'Retest this batch');
    const retest = dlg(quality);
    await retest.locator('input[name=brix]').fill('12');
    await retest.locator('input[name=co2]').fill('0');
    await retest.locator('input[name=ph]').fill('3.4');
    await retest.locator('input[name=fill_ml]').fill('505');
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
    await ship.locator('input[name=expected_on]').fill(new Date(Date.now() + 5 * 864e5).toLocaleDateString('en-CA'));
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
    check('Delivery and transport cost are recorded on the delivery note', (await data(plant, `/r/dispatches/${first.id}`)).record.status === 'delivered' && (await data(plant, `/r/dispatches/${first.id}`)).record.freight_expense_id, 'delivery or freight missing');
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
    // Files the Plant Manager's role cannot attach are added by those who can: bill files by Finance, delivery proof by the MD.
    const attach = async (page, hash) => {
      await open(page, hash);
      await page.locator('input[aria-label="Choose a file"]').setInputFiles(proof);
      await page.getByRole('button', { name: 'Attach', exact: true }).click();
      await page.getByText('No documents attached.').waitFor({ state: 'detached', timeout: 8000 });
    };
    for (const bill of (await data(finance, '/r/supplier_bills?size=100')).rows.filter(b => /^FB-9/.test(b.bill_no))) await attach(finance, `#/r/supplier_bills/${bill.id}`);
    for (const note of station(await orderState(md, orderId), 'dispatch').records.filter(r => r.entity === 'dispatches')) await attach(md, `#/r/dispatches/${note.id}`);
    check('Bill files and delivery proofs are attached', (await data(md, `/orders/${orderId}/lifecycle`)).documents.filter(d => ['supplier_bills', 'dispatches'].includes(d.entity)).length >= 5, 'files');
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
    check('Suppliers are paid and billing is done', station(paid, 'billing').look === 'done', JSON.stringify(station(paid, 'billing').sentence));
    await open(finance, `#/order/${orderId}?at=review`);
    await finance.locator('[data-key=next-settle]').click();
    await dlg(finance).locator('input[name=note]').fill('Costs agree with the ledger.');
    await dlg(finance).locator('button.btn.pri').click();
    await dlg(finance).locator('.error:not([hidden])').waitFor();
    check('Settling is refused in plain words while the freight waits for approval', /Freight for this order is still waiting for approval/.test(await dlg(finance).innerText()), await dlg(finance).innerText());
    await dlg(finance).getByRole('button', { name: 'Cancel' }).click();
    await shut(finance);
    // The freight expense is the Managing Director's to approve (the Plant Manager raised it).
    await open(md, '#/approvals');
    const group = md.locator(`[data-key=order-${orderId}]`);
    await group.waitFor();
    check('Approvals are grouped by order with the amount', /Kasai|Nectar|Juice/.test(await group.innerText()) && /350,000/.test(await group.innerText()), await group.innerText());
    await group.getByRole('button', { name: 'Approve' }).click();
    await dlg(md).locator('button.btn.pri').click();
    await shut(md);
    // The approval then continues to the Finance Head.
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
    check('Finance settles the order', station(settled, 'review').look === 'done' && settled.stations.every(s => ['done', 'not_needed'].includes(s.look)), JSON.stringify(settled.stations.map(s => s.look)));
    // ---- 11. MD reads the finished order on one screen ----
    await open(md, `#/order/${orderId}`);
    await md.locator('[data-key=finished]').waitFor();
    const summary = await md.locator('[data-key=finished]').innerText();
    check('The finished order shows estimate against actual and every linked record', /Estimated cost/.test(summary) && /Actual cost/.test(summary) && /Estimated profit/.test(summary) && /Actual profit/.test(summary)
      && /PO-0007\d/.test(summary) && /SB-0000/.test(summary) && /DN-/.test(summary) && /INV\//.test(summary), summary.slice(0, 900));
    const box = await md.locator('[data-key=finished]').boundingBox();
    check('The MD reads it without scrolling far', box.y + box.height < 1100, JSON.stringify(box));
    state.shots.finished = await shot(md, 'finished-order');
    await probe(md, 'Finished order');
    const lifeNow = await data(md, `/orders/${orderId}/costs`);
    const wantEstimate = Math.round((lifeNow.revenue.net - lifeNow.estimated.total) * 100) / 100;
    const figure = label => md.locator(`[data-key=finished] dl div:has(dt:text-is("${label}")) dd`).innerText();
    check('Estimated profit is net value less the estimated total, apart from the actual profit',
      (await figure('Estimated profit')).replace(/[^\d.]/g, '') === wantEstimate.toFixed(2) && (await figure('Estimated profit')) !== (await figure('Actual profit')), `${await figure('Estimated profit')} / ${await figure('Actual profit')} / ${wantEstimate}`);
    check('The twelve-stage line sits above the finished card', await md.evaluate(() => { const l = document.querySelector('.mline.full'), f = document.querySelector('[data-key=finished]'); return !!(l && f && (l.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING)); }));
    check('The lab row tells the failed test and its pass as one story', /Failed .*, then passed /.test(summary), summary.slice(0, 1200));
    check('Each bill shows the purchase order it belongs to', /For PO-/.test(summary), summary.slice(0, 900));
    // records and quantities really changed
    const final = await data(md, `/orders/${orderId}/lifecycle`);
    const costs = await data(md, `/orders/${orderId}/costs`);
    const invoice2 = station(final, 'billing').records.filter(r => r.entity === 'invoices');
    check('One invoice for the whole order, fully paid, costs reconciled', invoice2.length === 1 && invoice2[0].status === 'paid' && costs.revenue.outstanding === 0 && costs.reconciliation.difference === 0, JSON.stringify({ outstanding: costs.revenue.outstanding, difference: costs.reconciliation.difference }));
    const order = (await data(md, `/r/sales_orders/${orderId}`)).record;
    check('Order is dispatched in full and settled', order.status === 'dispatched' && order.settled_at && order.lines[0].shipped_qty === 50000, JSON.stringify([order.status, order.settled_at, order.lines[0].shipped_qty]));
    const lots = (await data(md, '/reports/stock_on_hand')).rows.filter(r => /^(RFN500|MGJ500)$/.test(r.code) && r.site.endsWith('Kinshasa'));
    check('Finished stock at Kinshasa fell by what was shipped', lots.reduce((n, r) => n + r.qty, 0) === 0, JSON.stringify(lots));
    // ---- the orders list ----
    await open(md, '#/network');
    await md.locator('.network-lines').waitFor();
    const lines = await md.locator('.network-lines > li').count();
    check('Orders list shows compact lines with the three filters', lines > 0 && await md.getByRole('button', { name: /^Needs me/ }).count() === 1 && await md.getByRole('button', { name: /^Late/ }).count() === 1 && await md.getByRole('button', { name: /^Finished/ }).count() === 1, String(lines));
    await md.getByRole('button', { name: /^Finished/ }).click();
    await md.locator('.network-lines > li', { hasText: buyer.split(' ')[0] }).waitFor();
    await md.getByLabel('Search orders').fill(buyer.split(' ')[0].toLowerCase());
    check('Search narrows the list', await md.locator('.network-lines > li:not([hidden])').count() === 1, 'search');
    // ======== Run B: 500 units covered by stock at the other plant. Every stage still needs a person. ========
    const sign = async (page, id, stage, { fail = false } = {}) => {
      await open(page, `#/order/${id}?at=${stage}`);
      await page.locator('[data-key=next-signoff]').click();
      const said = await dlg(page).innerText();
      check(`${stage}: the sign-off says what is confirmed and what was checked`, /You confirm/.test(said) && /What was checked/.test(said) && /Result/.test(said) && /Note/.test(said), said.slice(0, 300));
      if (fail) {
        await dlg(page).locator('input[value=fail]').check();
        await press(page, 'Sign', 'dialog[open]');
        check(`${stage}: a fail without a note is refused beside the field`, /Say why it fails/.test(await dlg(page).innerText()), 'no message');
        await dlg(page).locator('textarea[name=note]').fill('Not ready. Checked again after the correction.');
        await press(page, 'Sign', 'dialog[open]');
        await shut(page);
        await until(page, id, stage, ['problem']);
        check(`${stage}: a failed sign-off shows as a problem`, true, '');
        await page.locator('[data-key=next-signoff]').click();
      }
      await press(page, 'Sign', 'dialog[open]');
      await shut(page);
      await until(page, id, stage, ['done']);
    };
    const mdB = await as('md');
    await open(mdB, '#/order/new');
    await mdB.fill('input[name=customer]', 'freshdrop  distributor');
    check('A known customer typed in other case or spacing is not "New"', !/New: /.test(await text(mdB)), 'shown as new');
    await pickProduct(mdB);
    await mdB.fill('input[name=qty]', '500');
    await mdB.waitForFunction(() => document.querySelector('input[name=unit_price]').value !== '');
    const recipeWords = await mdB.locator('select[name=recipe_version_id] option').first().innerText();
    check('The recipe choice is described in words', /Standard recipe, version \d+/.test(recipeWords), recipeWords);
    await mdB.fill('input[name=due_date]', new Date(Date.now() + 14 * 864e5).toLocaleDateString('en-CA'));
    await press(mdB, 'Save and compare plants');
    await mdB.waitForURL(/#\/order\/\d+/);
    const orderB = Number(/#\/order\/(\d+)/.exec(mdB.url())[1]);
    await mdB.locator('[data-key=plants]').waitFor();
    await mdB.getByRole('button', { name: 'Assign to Lubumbashi plant' }).click();
    const assignedB = await until(mdB, orderB, 'assignment', ['done']);
    check('Assigning names the plant and its manager', /Lubumbashi/.test(assignedB.order.headline.sentence), assignedB.order.headline.sentence);
    const plantK = await as('plant');
    await open(plantK, `#/order/${orderB}`);
    check('The other plant is told in plain words that the order is not theirs', /belongs to another plant/.test(await text(plantK)), (await text(plantK)).slice(0, 400));
    const lub = await as('lubumbashi');
    await open(lub, `#/order/${orderB}?at=materials`);
    await lub.locator('[data-key=next-stock-check]').click();
    check('The stock count is asked even though stock covers the order', /Counted quantity/.test(await dlg(lub).innerText()), (await dlg(lub).innerText()).slice(0, 300));
    await press(lub, 'Save the count', 'dialog[open]');
    await shut(lub);
    await until(lub, orderB, 'materials', ['done']);
    const financeB = await as('finance');
    const qualityB = await as('quality');
    await sign(financeB, orderB, 'budget', { fail: true });
    await sign(lub, orderB, 'purchasing');
    await sign(qualityB, orderB, 'incoming');
    await sign(lub, orderB, 'production');
    await sign(qualityB, orderB, 'laboratory', { fail: true });
    await open(lub, `#/order/${orderB}?at=dispatch`);
    await lub.locator('[data-key=next-allocate]').click();
    await press(lub, 'Allocate stock', 'dialog[open]');
    await shut(lub);
    await lub.locator('[data-key=next-dispatch]').click();
    await dlg(lub).locator('input[name=transporter]').fill('Lubumbashi Haulage');
    await dlg(lub).locator('input[name=vehicle]').fill('LUB-1180');
    await dlg(lub).locator('input[name=driver]').fill('Eric Kalenga');
    await dlg(lub).locator('button.btn.pri').click();
    await shut(lub);
    const shippedB = await until(financeB, orderB, 'billing', ['now', 'waiting']);
    const noteB = station(shippedB, 'dispatch').records.find(r => r.entity === 'dispatches');
    await lub.locator(`[data-key=next-deliver-${noteB.id}]`).click();
    await dlg(lub).locator('input[name=received_by]').fill('Warehouse, FreshDrop');
    await dlg(lub).locator('button.btn.pri').click();
    await shut(lub);
    await open(financeB, `#/order/${orderB}?at=billing`);
    await financeB.locator('[data-key=next-receipt]').click();
    const total = Number((await data(financeB, `/r/sales_orders/${orderB}`)).record.total);
    await dlg(financeB).locator('input[name=amount]').fill(String(total));
    await dlg(financeB).locator('input[name=reference]').fill('BNK-2026-0602');
    await dlg(financeB).locator('button.btn.pri').click();
    await shut(financeB);
    await until(financeB, orderB, 'billing', ['done']);
    await open(financeB, `#/order/${orderB}?at=review`);
    await financeB.locator('[data-key=next-settle]').click();
    await dlg(financeB).locator('button.btn.pri').click();
    await shut(financeB);
    const finishedB = await until(financeB, orderB, 'review', ['done']);
    check('Order B finished with every one of the twelve stages done by a person', finishedB.stations.length === 12 && finishedB.stations.every(st => st.look === 'done'), JSON.stringify(finishedB.stations.map(st => st.look)));
    const signoffs = finishedB.history.filter(row => /sign/i.test(row.text)).length;
    check('The sign-offs are on the order history', signoffs >= 5, String(signoffs));
    console.log(JSON.stringify({ orderId, problems }));
  } finally {
    if (problems.length) console.log(JSON.stringify({ problems }));
    await browser.close();
  }
}

main().then(() => {
  const failed = results.filter(r => !r.ok).map(r => r.step);
  console.log(JSON.stringify({ summary: { steps: results.length, passed: results.length - failed.length, failed } }));
}, err => { if (!err.reported) console.log(JSON.stringify({ step: 'aborted', ok: false, detail: err.stack.split('\n').slice(0, 4).join(' | ') })); process.exitCode = 1; })
  .finally(() => { if (server) server.kill(); });
