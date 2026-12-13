'use strict';
/* Real Chromium layout and interaction checks. The fixture server serves static
 * files only. Every /api request is intercepted, and no serial service is run. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright');

const root = path.resolve(process.env.MICROWELL_PROJECT_ROOT || path.join(__dirname, '..'));
const output = path.resolve(process.env.MICROWELL_BROWSER_OUTPUT || path.join(root, 'dist', 'browser-review'));
const Core = require(path.join(root, 'web', 'core.js'));
const workspaces = ['protocol', 'home', 'acceptance', 'setup', 'tubing', 'tools', 'run', 'history'];
const flowTools = ['dead', 'rate', 'stock', 'liquid'];
fs.mkdirSync(output, { recursive: true });
const report = {
  status: 'running', source_commit: process.env.GITHUB_SHA || null,
  playwright: require('playwright/package.json').version,
  scope: 'Real Chromium rendering and browser interactions against static files and mocked API. No hardware or serial service.',
  checks: [], screenshots: [], page_errors: [], blocked_network: [], api_requests: []
};
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const files = { '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'],
    '/i18n.js': ['i18n.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/core.js': ['core.js', 'text/javascript'],
    '/archive.js': ['archive.js', 'text/javascript'], '/flowmap.js': ['flowmap.js', 'text/javascript'],
    '/templates.js': ['templates.js', 'text/javascript'], '/prime.js': ['prime.js', 'text/javascript'],
    '/calibration.js': ['calibration.js', 'text/javascript'], '/inventory.js': ['inventory.js', 'text/javascript'],
    '/dashboard.js': ['dashboard.js', 'text/javascript'], '/acceptance.js': ['acceptance.js', 'text/javascript'],
    '/liquids.js': ['liquids.js', 'text/javascript'],
    '/tubing.js': ['tubing.js', 'text/javascript'], '/tubeprofiles.js': ['tubeprofiles.js', 'text/javascript'],
    '/app.js': ['app.js', 'text/javascript'] };
  if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  if (!files[pathname]) { res.writeHead(404); res.end('Static fixture server: no backend available'); return; }
  const [name, type] = files[pathname];
  res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(fs.readFileSync(path.join(root, 'web', name)));
});
let browser, origin;

async function screenshot(page, name) {
  const filename = name + '.png';
  await page.screenshot({ path: path.join(output, filename), fullPage: true, animations: 'disabled' });
  report.screenshots.push(filename);
}
async function check(name, fn) {
  try { const detail = await fn(); report.checks.push({ name, status: 'passed', ...(detail || {}) }); }
  catch (error) { report.checks.push({ name, status: 'failed', error: error.stack || String(error) }); }
}
async function openPage(width = 1366, theme = 'light', options = {}) {
  const context = await browser.newContext({ viewport: { width, height: 768 }, colorScheme: theme,
    deviceScaleFactor: 1, reducedMotion: 'reduce', acceptDownloads: true,
    hasTouch: width === 320, isMobile: width === 320 });
  const fixture = { project: options.project || Core.defaultProject(), state: options.initialStatus || { state: 'idle', events: [] },
    requests: [], loseStart: Boolean(options.loseStart), unknownInitial: Boolean(options.unknownInitial) };
  if (options.language !== 'default') await context.addInitScript(language => {
    if (!localStorage.getItem('microwell-ui-language')) localStorage.setItem('microwell-ui-language', language);
  }, options.language || 'en');
  if (options.project) await context.addInitScript(project => {
    localStorage.setItem('microwell-flow-project-v1', JSON.stringify(project));
  }, options.project);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(10000);
  page.on('pageerror', error => report.page_errors.push({ width, theme, message: error.message }));
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { report.blocked_network.push(request.url()); await route.abort(); return; }
    if (!url.pathname.startsWith('/api/')) { await route.continue(); return; }
    const entry = { path: url.pathname, method: request.method() };
    fixture.requests.push(entry); report.api_requests.push(entry);
    const json = data => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
    if (url.pathname === '/api/run-status') {
      if (fixture.unknownInitial) { await route.abort('failed'); return; }
      await json(fixture.state); return;
    }
    if (url.pathname === '/api/info') {
      await json({ token: 'browser-fixture-token', hardware_execution_ready: true, hardware_validated: false,
        capabilities: options.oldService ? [] : ['segmented_priming', 'manual_checkpoint', 'run_archive', 'inventory_guard', 'start_interlock', 'segment_diameters'] }); return;
    }
    if (url.pathname === '/api/ports') { await json({ ports: options.ports || [] }); return; }
    if (url.pathname === '/api/pair' && options.pairing) {
      fixture.pairRequest = request.postDataJSON();
      await json(options.pairing); return;
    }
    if (url.pathname === '/api/run-archive' && options.archive) {
      fixture.archiveRequest = request.postDataJSON();
      await json(options.archive); return;
    }
    if (url.pathname === '/api/recover' && fixture.state.recoveryRequired) {
      fixture.recoveryRequest = request.postDataJSON();
      fixture.state = { state: 'idle', recoveryRequired: false, physicalStopConfirmed: false, events: [] };
      await json(fixture.state); return;
    }
    if (url.pathname === '/api/run') {
      const body = request.postDataJSON(); fixture.project = body.project;
      fixture.wiring = body.wiring;
      fixture.startId = body.startId;
      const step = fixture.project.steps[0];
      const prime = step.type === 'prime';
      assert.deepEqual(body.acknowledgements, prime
        ? { primeRouting: true, primeZero: true, primeWaste: true }
        : { routing: true, primed: true, pulsed: true });
      if (fixture.loseStart) { await route.abort('failed'); return; }
      fixture.state = { state: 'running', runId: 'browser-fixture-run', phase: 'pulse_off',
        action: 'Between pulses; no refill', stepId: fixture.project.steps[0].id,
        elapsedSeconds: 192, valvePort: 1, pumpPositionUl: 98,
        pumpAgeSeconds: 0.2, valveAgeSeconds: 0.4, sleepProtected: true, recoveryRequired: false,
        formalVolumeUl: 2, displacedVolumeUl: 20, pulseIndex: 22,
        physicalStopConfirmed: false, projectSnapshot: fixture.project, events: [] };
      if (prime) Object.assign(fixture.state, {
        runId: 'browser-fixture-prime', phase: 'prime', motion: 'aspirate', motionPort: step.sourcePort,
        action: 'Aspirate from P' + step.sourcePort, elapsedSeconds: 4, valvePort: step.sourcePort, pumpPositionUl: 8,
        formalVolumeUl: 0, displacedVolumeUl: 0, pulseIndex: 0,
        primeIndex: 1, primeCount: Math.ceil(step.volumeUl / step.strokeUl),
        primeStrokeUl: Math.min(step.volumeUl, step.strokeUl), primeDischargedUl: 0,
        events: [{ time: '00:00:00', message: 'Hardware run started.' }]
      });
      const initialReply = fixture.state;
      if (options.delayStartReply) await options.delayStartReply;
      await json(initialReply); return;
    }
    if (url.pathname === '/api/run-stop') {
      fixture.stopRequest = request.postDataJSON();
      fixture.state = { ...fixture.state, state: 'stopped', action: 'Further commands cancelled.',
        physicalStopConfirmed: false, stopAcknowledged: true };
      await json(fixture.state); return;
    }
    await route.fulfill({ status: 501, contentType: 'application/json', body: JSON.stringify({ error: 'Unimplemented test fixture endpoint' }) });
  });
  await page.goto(origin, { waitUntil: 'load' });
  await page.waitForFunction(() => window.MicrowellUI && window.MicrowellUI.whenReady);
  await page.evaluate(() => window.MicrowellUI.whenReady());
  await page.evaluate(() => document.fonts.ready);
  return { page, context, fixture };
}
async function tab(page, name) { await page.locator('[data-tab="' + name + '"]').click(); }
async function openTool(page, name) {
  if (!await page.locator('#tools-panel').isVisible()) await tab(page, 'tools');
  await page.locator('#tool-' + name).click();
}
async function captureTool(page, name, width) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await assertFit(page);
  await screenshot(page, 'tools-' + name + '-' + width + '-zh');
  await page.locator('#lang-en').click(); await assertFit(page);
  await page.locator('#lang-zh').click();
}
async function change(page, selector, value) {
  await page.locator(selector).fill(String(value));
  await page.locator(selector).dispatchEvent('change');
}
async function expandFor(page, selector) {
  await page.locator(selector).evaluate(node => {
    for (let parent = node.parentElement; parent; parent = parent.parentElement)
      if (parent.tagName === 'DETAILS') parent.open = true;
  });
}
async function geometry(page) {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const overflow = [...document.querySelectorAll('body *')].filter(node => {
      const style = getComputedStyle(node), rect = node.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0 &&
        !(rect.width <= 1 && rect.height <= 1) &&
        (rect.right > width + 2 || rect.left < -2);
    }).map(node => ({ tag: node.tagName, id: node.id, class: node.className,
      left: node.getBoundingClientRect().left, right: node.getBoundingClientRect().right }));
    const controls = [...document.querySelectorAll('input:not([type=hidden]),select,textarea')].filter(node => {
      const rect = node.getBoundingClientRect(); return rect.width > 0 && rect.height > 0;
    });
    const unlabelled = controls.filter(node => !(node.getAttribute('aria-label') || node.getAttribute('aria-labelledby') ||
      node.closest('label') || (node.id && document.querySelector('label[for="' + CSS.escape(node.id) + '"]'))))
      .map(node => node.id || node.tagName);
    return { viewport: innerWidth, client: width, scroll: document.documentElement.scrollWidth, overflow, unlabelled };
  });
}
async function assertFit(page) {
  const layout = await geometry(page);
  assert(layout.scroll <= layout.client + 2, JSON.stringify(layout));
  assert.equal(layout.overflow.length, 0, JSON.stringify(layout));
  assert.equal(layout.unlabelled.length, 0, 'Unlabelled visible inputs: ' + layout.unlabelled.join(', '));
  return layout;
}
async function assertNavigation(page) {
  const clipped = await page.locator('.app-tabs .tab').evaluateAll(nodes => nodes
    .filter(n => n.scrollWidth > n.clientWidth + 2 || n.scrollHeight > n.clientHeight + 2)
    .map(n => n.dataset.tab));
  assert.deepEqual(clipped, [], 'Navigation labels must fit');
}
async function configureAdapters(page) {
  await tab(page, 'setup');
  await expandFor(page, '#pump-port'); await change(page, '#pump-port', 'COM3');
  await expandFor(page, '#valve-port'); await change(page, '#valve-port', 'COM4');
  const isolated = 'input[name="bus-mode"][value="isolated"]';
  await expandFor(page, isolated); await page.locator(isolated).check();
}
async function configureAndReview(page) {
  await configureAdapters(page);
  await reviewAndConfirm(page);
}
async function reviewAndConfirm(page) {
  await tab(page, 'protocol'); await page.locator('#review-run').click();
  assert(await page.locator('#review-panel').isVisible());
  for (const name of ['routing', 'primed', 'pulsed']) await page.locator('#ack-' + name).check();
}

async function openPrime(page) {
  await tab(page, 'tubing');
  if (!await page.locator('#prime-source').isVisible()) await page.locator('#tube-prime-open').click();
  await page.locator('#prime-source').waitFor();
}
async function checkRunViewport(page) {
  // Starting from controls far down a small screen used to leave the entire
  // path diagram scrolled underneath the sticky stop strip.
  const bounds = await page.evaluate(() => {
    const path = document.getElementById('flow-map').getBoundingClientRect();
    const strip = document.getElementById('active-run-strip').getBoundingClientRect();
    return { top:path.top, bottom:path.bottom, stripBottom:strip.bottom, height:innerHeight };
  });
  assert(bounds.top >= bounds.stripBottom - 1 && bounds.bottom <= bounds.height + 1,
    'Flow diagram must be visible on entry: ' + JSON.stringify(bounds));
}
async function enterPrimeSettings(page) {
  await page.locator('#prime-source').selectOption('5');
  await page.locator('#prime-limit').fill('230');
  await page.locator('#prime-rate').selectOption('120');
  await page.locator('#prime-total').fill('503');
  await page.locator('#prime-total').press('Tab');
}
async function confirmPrime(page) {
  const start = page.locator('#prime-start');
  for (const id of ['route', 'zero', 'waste']) {
    assert(await start.isDisabled(), 'Incomplete priming confirmations must prevent hardware start');
    const box = page.locator('#prime-ack-' + id);
    await expandFor(page, '#prime-ack-' + id);
    assert(!await box.isChecked(), 'Each priming task needs fresh confirmations');
    await box.check();
  }
}
async function csvDownload(page, selector, filename) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator(selector).click()]);
  assert.match(download.suggestedFilename(), filename);
  const bytes = fs.readFileSync(await download.path());
  assert.equal(bytes.subarray(0, 3).toString('hex'), 'efbbbf', 'Excel needs the UTF-8 BOM');
  const csv = bytes.subarray(3).toString('utf8');
  assert.doesNotMatch(csv, /browser-fixture-token|COM3|COM4/, 'CSV must exclude device credentials and identifiers');
  return csv;
}

// Both adapters report the same product. The valve enumerates first, so the
// operator has to see the roles returned by the service rather than list order.
function pairedAdapters() {
  const adapter = (port, serial, location) => ({
    port, serial_number: serial, location, vid: 1027, pid: 24577,
    hardware_id: 'USB VID:PID=0403:6001 SER=' + serial + ' LOCATION=' + location
  });
  const valve = adapter('COM8', 'VALVE-B', '1-2.2');
  const pump = adapter('COM12', 'PUMP-A', '1-2.1');
  const ports = [valve, pump].map(item => ({ ...item, device: item.port, description: 'USB Serial Port' }));
  const config = Core.defaultProject().hardware;
  return { ports, pairing: { pump: { ...config.pump, ...pump }, valve: { ...config.valve, ...valve } } };
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  try {
    browser = await chromium.launch({ headless: true,
      ...(process.env.MICROWELL_CHROMIUM ? { executablePath: process.env.MICROWELL_CHROMIUM } : {}) });
    report.chromium = browser.version();

    for (const width of [1366, 320]) await check('Dashboard shortcuts, launch preference and interrupted hardware at ' + width, async () => {
      const { page, context, fixture } = await openPage(width, 'light', { language: 'default' });
      try {
        const active = () => page.evaluate(() => MicrowellUI.getState().activeTab);
        const reload = async () => {
          await page.reload();
          await page.evaluate(() => MicrowellUI.whenReady());
        };
        assert.equal(await active(), 'protocol');
        await tab(page, 'home');
        const title = page.locator('#home-title'), pin = page.locator('#home-pin');
        assert.match(await title.innerText(), /[\u3400-\u9fff]/u);
        for (const name of ['home', 'acceptance']) {
          assert.match(await page.locator('[data-tab="' + name + '"]').innerText(), /[\u3400-\u9fff]/u);
        }
        await assertNavigation(page);
        assert(!await pin.isChecked(), 'Opening the dashboard must not change the launch preference');
        await assertFit(page);
        await screenshot(page, 'dashboard-' + width + '-zh');
        await page.locator('#lang-en').click();
        assert.doesNotMatch(await title.innerText(), /[\u3400-\u9fff]/u);
        await assertFit(page);
        for (const [shortcut, target] of [['plan','protocol'],['tubing','tubing'],['supply','tools'],['acceptance','acceptance']]) {
          await page.locator('#home-' + shortcut).click();
          assert.equal(await active(), target, 'Dashboard link ' + shortcut);
          if (shortcut === 'supply') assert(await page.locator('#tool-stock-body').isVisible());
          await tab(page, 'home');
        }
        await configureAdapters(page);
        await tab(page, 'home');
        await page.locator('#home-review').click();
        assert.equal(await active(), 'review');
        for (const id of ['routing','primed','pulsed']) assert(!await page.locator('#ack-' + id).isChecked());
        await tab(page, 'home');
        await pin.check();
        await reload();
        assert.equal(await active(), 'home');
        assert(await pin.isChecked());
        // A pinned dashboard must yield to both a live run and an interruption.
        fixture.state = { state: 'running', runId: 'test-hardware', phase: 'wait', events: [] };
        await reload();
        assert.equal(await active(), 'run');
        assert(await page.locator('#stop-hardware').isVisible());
        fixture.state = { state: 'fault', runId: 'test-hardware', recoveryRequired: true, events: [] };
        await reload();
        assert.equal(await active(), 'setup');
        assert(await page.locator('#recovery-panel').isVisible());
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), []);
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('PTFE presets, all lines and reversible profile comparison at ' + width, async () => {
      const { page, context, fixture } = await openPage(width, 'light', { language: 'default' });
      try {
        const project = () => page.evaluate(() => MicrowellUI.getProject());
        const initial = await project();
        const tubingView = name => page.locator('#tube-tab-' + name).click();
        async function capture(name) {
          for (const lang of ['zh', 'en']) {
            await page.locator('#lang-' + lang).click();
            const view = page.locator('#tube-tab-' + name);
            assert.equal(await view.getAttribute('aria-pressed'), 'true');
            assert.equal(/[\u3400-\u9fff]/u.test(await view.innerText()), lang === 'zh');
            await assertFit(page);
            await page.evaluate(() => window.scrollTo(0, 0));
            await screenshot(page, 'ptfe-' + name + '-' + width + '-' + lang);
          }
          await page.locator('#lang-zh').click();
        }
        await tab(page, 'tubing');
        for (const [id, cm, mm] of [['source',10,'0.8'], ['common',5,'0.5'], ['outlet',15,'0.3']]) {
          await change(page, '#tube-' + id, cm);
          const input = '#tube-' + id + '-id';
          await page.locator(input + '-preset').selectOption(mm);
          assert.equal(await page.locator(input).inputValue(), mm);
        }
        assert.match(await page.locator('#tube-total').innerText(), /70\.69/);
        await capture('route');
        await tubingView('all');
        for (const row of ['common',1,2,3,4,5,6,7,8]) {
          assert(await page.locator('#tube-all-' + row + '-length').isVisible());
          assert(await page.locator('#tube-all-' + row + '-id-preset').isVisible());
        }
        for (const [row, mm] of [[1,'0.3'], [2,'0.8'], ['common','0.5']]) {
          assert.equal(await page.locator('#tube-all-' + row + '-id-preset').inputValue(), mm);
        }
        await change(page, '#tube-all-8-length', 20);
        assert.equal(await page.locator('#tube-all-8-volume').innerText(), '100.53');
        assert.equal(await page.locator('#tube-all-1-volume').innerText(), '10.60');
        await capture('all');
        const first = (await project()).hardware.tubing;
        assert.equal(first.portsCm[8], 20);
        const name = 'PTFE A';
        await tubingView('profiles');
        await page.locator('#profile-name').fill(name);
        await page.locator('#profile-save').click();
        assert.equal(await page.locator('#profile-select').inputValue(), name);
        await tubingView('all');
        await page.locator('#tube-all-2-id-preset').selectOption('0.5');
        await page.locator('#tube-all-common-id-preset').selectOption('0.3');
        await tubingView('route');
        assert.match(await page.locator('#tube-total').innerText(), /33\.77/);
        const second = (await project()).hardware.tubing;
        await page.reload(); await page.evaluate(() => MicrowellUI.whenReady());
        await tab(page, 'tubing'); await tubingView('profiles');
        await page.locator('#profile-select').selectOption(name);
        const comparison = await page.locator('#profile-comparison').innerText();
        assert.match(comparison, /70\.69/);
        assert.match(comparison, /33\.77/);
        assert.match(comparison, /\+36\.91/, 'Subtract the full values, then round the difference');
        await capture('profiles');
        await page.locator('#profile-apply').click();
        assert.deepEqual((await project()).hardware.tubing, second, 'Preview must not alter the active tubing');
        await page.locator('#profile-confirm').click();
        assert.deepEqual((await project()).hardware.tubing, first);
        await tubingView('route');
        await page.locator('#tube-undo').click();
        const restored = await project();
        assert.deepEqual(restored.hardware.tubing, second, 'One undo must restore the entire prior configuration');
        assert.deepEqual(restored.steps, initial.steps);
        assert.deepEqual(restored.ports, initial.ports);
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), []);
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('Mixed tubing, port inheritance and priming geometry at ' + width, async () => {
      const { page, context, fixture } = await openPage(width, 'light', { language: 'default' });
      try {
        const original = await page.evaluate(() => MicrowellUI.getProject().steps);
        await tab(page, 'tubing');
        const route = page.locator('#tube-route'), total = page.locator('#tube-total');
        for (const [name, length, diameter] of [['source',10,0.4],['common',5,0.6],['outlet',15,0.5]]) {
          const id = '#tube-' + name;
          await change(page, id, length);
          await expandFor(page, id + '-id');
          await change(page, id + '-id', diameter);
        }
        for (const [key, expected] of Object.entries({
          'source-volume':'12.57', 'common-volume':'14.14', 'outlet-volume':'29.45',
          'in-volume':'26.70', 'out-volume':'43.59', total:'56.16'
        })) {
          const text = await page.locator('#tube-' + key).innerText();
          assert(text.includes(expected), key + ' expected ' + expected + ' µL, saw ' + text);
        }
        await page.evaluate(() => window.scrollTo(0, 0));
        await assertFit(page);
        await screenshot(page, 'tubing-mixed-' + width + '-zh');
        await page.locator('#lang-en').click();
        await assertFit(page);
        await route.selectOption('3');
        assert.equal(await page.locator('#tube-source-id').inputValue(), '');
        assert.equal(await page.locator('#tube-outlet-id').inputValue(), '0.5');
        await route.selectOption('7');
        assert.equal(await page.locator('#tube-common-id').inputValue(), '0.6');
        assert.equal(await page.locator('#tube-outlet-id').inputValue(), '');
        await route.selectOption('2');
        await change(page, '#tube-id', 0.7);
        assert.match(await total.innerText(), /56\.16/, 'Overrides must be independent of the default diameter');
        await change(page, '#tube-source-id', '');
        assert.match(await total.innerText(), /82\.07/, 'Blank must revert to the new default');
        await page.locator('#tube-undo').click();
        assert.equal(await page.locator('#tube-source-id').inputValue(), '0.4');
        await page.reload(); await page.evaluate(() => MicrowellUI.whenReady());
        await tab(page, 'tubing');
        assert.match(await total.innerText(), /56\.16/);
        await page.locator('#tube-prime-open').click();
        assert.match(await page.locator('#prime-geometry').innerText(), /26\.70/);
        assert.equal(await page.locator('#prime-total').inputValue(), '', 'Geometry is not approval to use a stroke');
        await page.locator('#prime-copy').click();
        assert.equal(await page.locator('#prime-total').inputValue(), '27');
        assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject().steps), original);
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), []);
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('Proportional time track and reversible pointer reordering at ' + width, async () => {
      const { page, context, fixture } = await openPage(width, 'light', { language: 'default' });
      try {
        const steps = () => page.evaluate(() => MicrowellUI.getProject().steps);
        const before = await steps();
        const track = page.locator('#overview-segments'), segments = track.locator('.time-segment');
        assert.equal(await segments.count(), 3);
        const parts = await segments.evaluateAll(nodes => nodes.map(n => [Number(n.dataset.seconds), n.getBoundingClientRect().width]));
        assert.deepEqual(parts.map(p => p[0]), [780, 100, 780]);
        const full = parts.reduce((sum, p) => sum + p[1], 0);
        for (const [seconds, px] of parts) assert(Math.abs(px - full * seconds / 1660) < 1.1, 'Segment widths should follow modeled time');
        await track.scrollIntoViewIfNeeded();
        const bounds = await track.boundingBox(), y = bounds.y + bounds.height / 2;
        const start = bounds.x + bounds.width * 0.23, end = bounds.x + bounds.width * 0.92;
        await assertFit(page);
        if (width === 320) {
          // One touch gesture tests the mobile PointerEvent path, including
          // capture across other segments and suppression of browser scrolling.
          const session = await context.newCDPSession(page);
          const touch = (type, x) => session.send('Input.dispatchTouchEvent', {
            type, touchPoints: x === undefined ? [] : [{ x, y }]
          });
          await touch('touchStart', start);
          for (let i = 1; i <= 6; i++) await touch('touchMove', start + (end - start) * i / 6);
          await touch('touchEnd');
          await session.detach();
        } else {
          await page.mouse.move(start, y);
          await page.mouse.down();
          await page.mouse.move(end, y, { steps: 10 });
          assert(await page.locator('#timeline-insertion').isVisible());
          await screenshot(page, 'timeline-drag-' + width + '-zh');
          await page.mouse.up();
        }
        assert.deepEqual(await steps(), [before[1],before[2],before[0]], 'Dragging changes only step order');
        await page.locator('#undo').click();
        assert.deepEqual(await steps(), before);
        await segments.first().focus();
        await page.keyboard.press('Alt+ArrowRight');
        assert.deepEqual(await steps(), [before[1],before[0],before[2]]);
        await page.locator('#undo').click();
        assert.deepEqual(await steps(), before);
        await page.locator('.clip-toolbar summary').click();
        await page.locator('#add-checkpoint').click();
        const checkpoint = page.locator('#timeline-short button[data-kind=checkpoint]');
        await checkpoint.click();
        const selected = await page.evaluate(() => MicrowellUI.getState().selectedId);
        assert.equal((await steps()).find(s => s.id === selected)?.type, 'checkpoint');
        await page.evaluate(() => window.scrollTo(0, 0));
        await assertFit(page);
        await screenshot(page, 'timeline-' + width + '-zh');
        await page.locator('#lang-en').click(); await assertFit(page);
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), []);
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('Manual acceptance records separate software and physical response at ' + width, async () => {
      const { page, context, fixture } = await openPage(width, 'light', { language: 'default' });
      try {
        await configureAdapters(page);
        const draft = await page.evaluate(() => MicrowellUI.getProject());
        await tab(page, 'acceptance');
        const entry = name => page.locator('#accept-' + name);
        await entry('kind').selectOption('stop');
        await entry('outcome').selectOption('pass');
        await entry('operator').fill('QA');
        await entry('notes').fill('模擬資料 · UI test');
        await entry('software-ms').fill('230');
        await entry('observed').check();
        assert(await entry('save').isDisabled(), 'Software response alone does not establish physical stop');
        await entry('physical-ms').fill('490');
        await page.evaluate(() => window.scrollTo(0, 0));
        await assertFit(page);
        await screenshot(page, 'acceptance-' + width + '-zh');
        await page.locator('#lang-en').click();
        assert.equal(await entry('physical-ms').inputValue(), '490', 'Translation must preserve the measurement');
        await assertFit(page);
        await entry('save').click();
        await page.reload(); await page.evaluate(() => MicrowellUI.whenReady());
        await tab(page, 'acceptance');
        const exportData = async name => {
          const [download] = await Promise.all([page.waitForEvent('download'), entry(name).click()]);
          return fs.readFileSync(await download.path(), 'utf8').replace(/^\uFEFF/, '');
        };
        const archive = JSON.parse(await exportData('json'));
        assert.equal(archive.format, 'microwell-acceptance');
        assert.equal(archive.records.length, 1);
        const item = archive.records[0];
        assert.equal(item.kind, 'stop');
        assert.equal(item.outcome, 'pass');
        assert.equal(item.softwareMs, 230);
        assert.equal(item.physicalMs, 490);
        assert.equal(item.operator, 'QA');
        const csv = await exportData('csv');
        assert.match(csv, /software_ms/); assert.match(csv, /physical_ms/);
        assert(csv.includes('230') && csv.includes('490'));
        assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject()), draft, 'Recording checks must not alter the job');
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), [], 'Manual records must not command a device');
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('Route-specific displacement and timed collection at ' + width, async () => {
      const { page, context, fixture } = await openPage(width, 'light', { language: 'default' });
      const project = () => page.evaluate(() => MicrowellUI.getProject());
      try {
        await tab(page, 'tubing');
        for (const [segment, cm] of [['source', 10], ['common', 5], ['outlet', 15]]) {
          await change(page, '#tube-' + segment, cm);
        }
        const before = await project();
        await openTool(page, 'dead');
        const reading = async id => Number.parseFloat(await page.locator('#' + id).innerText());
        assert(Math.abs(await reading('cal-draw') - 75.4) < 0.01);
        assert(Math.abs(await reading('cal-delivery') - 100.53) < 0.01);
        await page.locator('#cal-first').fill('91');
        await page.locator('#cal-stable').fill('106.3');
        await page.locator('#cal-notes').fill('模擬資料 · PTFE 0.8 mm');
        await page.locator('#cal-save').click();
        const measured = await project();
        assert.deepEqual(measured.steps, before.steps, 'Saving an observation must not change dosing');
        assert.equal(measured.calibration.dead[0].stableUl, 106.3);
        assert(await page.locator('#cal-preview').isVisible());
        await captureTool(page, 'dead', width);
        const calibration = await csvDownload(page, '#cal-export', /^microwell-displacement\.csv$/);
        assert(calibration.includes('106.3') && calibration.includes('模擬資料'));
        await page.locator('#cal-apply').click();
        const expected = structuredClone(before.steps);
        expected[0].transitionUl = 107;
        assert.deepEqual((await project()).steps, expected, 'Only the selected displacement should change');
        await page.locator('#tools-undo').click();
        assert.deepEqual(await project(), measured);
        await tab(page, 'tubing');
        await change(page, '#tube-outlet', 16);
        await openTool(page, 'dead');
        assert(await page.locator('#cal-state.cal-caution').isVisible());
        assert(await page.locator('#cal-apply').isDisabled(), 'Changed geometry must block stale application');
        assert(await page.locator('#cal-proposal').isHidden());
        await assertFit(page);
        await page.locator('#tools-undo').click();
        assert(await page.locator('#cal-apply').isEnabled());

        await openTool(page, 'rate');
        await page.locator('#rate-source').selectOption('volume');
        await page.locator('#rate-seconds').fill('60');
        await page.locator('#rate-volume').fill('9.8');
        await page.locator('#rate-save').click();
        await page.locator('#rate-source').selectOption('mass');
        await page.locator('#rate-seconds').fill('60');
        await page.locator('#rate-mass').fill('8.16');
        await page.locator('#rate-density').fill('0.8');
        await page.locator('#rate-notes').fill('模擬資料');
        await page.locator('#rate-save').click();
        const repeated = await project();
        assert.equal(repeated.calibration.flow.length, 2);
        const converted = repeated.calibration.flow.find(row => row.massMg === 8.16);
        assert(Math.abs(converted.volumeUl - 10.2) < 1e-8);
        assert.deepEqual(repeated.steps, before.steps, 'Flow measurement must leave pump settings unchanged');
        assert.equal(await reading('rate-mean'), 10);
        assert(Math.abs(await reading('rate-cv') - 2.828) < 0.01);
        await captureTool(page, 'rate', width);
        const csv = await csvDownload(page, '#rate-export', /^microwell-flow\.csv$/);
        assert(csv.includes('8.16') && csv.includes('9.8'));
        await page.reload(); await page.evaluate(() => MicrowellUI.whenReady());
        assert.deepEqual((await project()).calibration, repeated.calibration);
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), []);
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('Source balances, priming and chip-line history at ' + width, async () => {
      const { page, context, fixture } = await openPage(width, 'light', { language: 'default' });
      try {
        await configureAdapters(page);
        await openTool(page, 'stock');
        for (const [id, value] of [['available-2', 130], ['reserve-2', 20], ['available-3', 450],
          ['available-7', 500], ['available-8', 900]]) await change(page, '#stock-' + id, value);
        assert.equal(await page.locator('#stock-row-2').getAttribute('data-state'), 'short');
        await captureTool(page, 'stock', width);
        await reviewAndConfirm(page);
        assert.equal(await page.locator('#stock-review').getAttribute('data-state'), 'short');
        assert(await page.locator('#run-hardware').isDisabled(), 'Known shortage must block starting the device');
        await assertFit(page);
        await openPrime(page);
        await page.locator('#prime-source').selectOption('2');
        await change(page, '#prime-total', 111);
        await confirmPrime(page);
        assert.equal(await page.locator('#stock-prime').getAttribute('data-state'), 'short');
        assert(await page.locator('#prime-start').isDisabled());
        await change(page, '#prime-total', 110);
        await confirmPrime(page);
        assert(await page.locator('#prime-start').isEnabled(), 'A separate protocol must not inflate the current prime requirement');
        await assertFit(page);
        await openTool(page, 'stock');
        await change(page, '#stock-available-2', 140);
        await reviewAndConfirm(page);
        assert(await page.locator('#run-hardware').isEnabled(), 'The exact required draw plus reserve is sufficient');
        const plan = await page.evaluate(() => MicrowellUI.getProject());
        await openTool(page, 'liquid');
        const step = page.locator('#liquid-step');
        const inlet = page.locator('#liquid-output-lines [data-port="1"]');
        await step.selectOption('0');
        assert.equal(await inlet.getAttribute('data-source'), '2');
        await page.locator('#liquid-next').click();
        assert.equal(await step.inputValue(), '1');
        assert.equal(await inlet.getAttribute('data-source'), '2', 'Waste flushing cannot clear P1');
        assert.equal(await page.locator('#liquid-output-lines [data-port="8"]').getAttribute('data-source'), '7');
        assert.equal(await page.locator('#liquid-common .liquid-entry').getAttribute('data-source'), '7');
        assert.equal(await page.locator('#liquid-path').getAttribute('data-source'), '7');
        await captureTool(page, 'liquid', width);
        await page.locator('#liquid-next').click();
        assert.equal(await inlet.getAttribute('data-source'), '3');
        const notice = await page.locator('#liquid-notice').innerText();
        assert(notice.includes('P2') && notice.includes('P3'));
        await page.locator('#liquid-prev').click();
        assert.equal(await inlet.getAttribute('data-source'), '2');
        assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject()), plan);
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), []);
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('Linked experiment, manual gate and history at ' + width, async () => {
      const { page, context, fixture } = await openPage(width, 'light', { language: 'default' });
      const exp = 'EXP-FLOW-017', chip = 'MW-001', label = '核對 P1 管路與晶片填充狀態';
      try {
        await page.locator('#experiment-panel > summary').click();
        await change(page, '#experiment-id', exp);
        await change(page, '#experiment-chipId', chip);
        await change(page, '#experiment-notes', 'PTFE · 0.8 mm');
        await page.locator('.clip-toolbar summary').click();
        await page.locator('#add-checkpoint').click();
        await change(page, '#checkpoint-label', label);
        const before = await page.evaluate(() => MicrowellUI.getProject());
        assert.equal(before.experiment.id, exp);
        assert.equal(before.experiment.chipId, chip);
        assert.equal(before.steps[1].type, 'checkpoint');
        assert.equal(before.steps[1].label, label);
        await page.evaluate(() => window.scrollTo(0, 0));
        await assertFit(page); await screenshot(page, 'experiment-edit-' + width + '-zh');
        await page.locator('#lang-en').click();
        assert.equal(await page.locator('#checkpoint-label').inputValue(), label);
        await assertFit(page);
        await page.locator('#lang-zh').click();
        await page.locator('#review-run').click();
        assert((await page.locator('#review-summary').innerText()).includes(exp));
        assert((await page.locator('#review-summary').innerText()).includes(label));
        assert(await page.locator('#route-review').isVisible());
        await assertFit(page);
        await page.locator('#review-back').click();
        await tab(page, 'run');
        await page.locator('#simulation-speed').selectOption('600');
        await openPrime(page);
        await enterPrimeSettings(page);
        await page.locator('#prime-simulate').click();
        await page.waitForFunction(() => MicrowellUI.getRunRecord()?.status === 'completed');
        const prime = await page.evaluate(() => MicrowellUI.getRunRecord());
        assert.deepEqual(prime.projectSnapshot.experiment, before.experiment);
        await tab(page, 'protocol');
        await page.locator('#run-simulation').click();
        await page.locator('#sim-confirm-checkpoint').waitFor();
        assert.equal(await page.locator('#sim-checkpoint-label').innerText(), label);
        assert.equal(await page.locator('#flow-map').getAttribute('data-motion'), 'checkpoint');
        assert.equal(await page.locator('#liquid-monitor strong').innerText(), 'P2 → P1');
        assert(await page.locator('#stop-simulation').isEnabled());
        assert(await page.locator('#experiment-id').isDisabled());
        assert(await page.locator('#new-experiment').isDisabled());
        assert((await page.locator('#run-experiment').innerText()).includes(chip));
        await assertFit(page); await screenshot(page, 'experiment-paused-' + width + '-zh');
        await page.locator('#lang-en').click();
        await assertFit(page);
        await page.locator('#lang-zh').click();
        const paused = await page.evaluate(() => MicrowellUI.getRunRecord());
        assert.equal(paused.status, 'paused');
        assert.equal(paused.events.at(-1).stepId, before.steps[1].id);
        assert.equal(paused.events.filter(e => e.kind === 'checkpoint_confirmed').length, 0);
        await page.locator('#sim-confirm-checkpoint').click();
        await page.waitForFunction(() => MicrowellUI.getRunRecord()?.status === 'completed');
        const log = await page.evaluate(() => MicrowellUI.getRunRecord());
        assert.notEqual(log.id, prime.id);
        assert.deepEqual(log.projectSnapshot.experiment, before.experiment);
        assert.deepEqual(log.events.filter(e => e.kind === 'checkpoint_confirmed').map(e => e.label), [label]);
        assert.equal(log.formalVolumeUl, 200);
        await tab(page, 'history');
        const rows = page.locator('#history-list button');
        for (const term of [exp, chip, 'NO-SUCH-CHIP', chip]) {
          await page.locator('#history-search').fill(term);
          assert.equal(await rows.count(), term === 'NO-SUCH-CHIP' ? 0 : 2);
        }
        await page.locator('#history-task').selectOption('protocol');
        assert.equal(await rows.count(), 1);
        await assertFit(page); await screenshot(page, 'experiment-history-' + width + '-zh');
        const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#history-export-json').click()]);
        assert.deepEqual(JSON.parse(fs.readFileSync(await download.path(), 'utf8')), log);
        const csv = await csvDownload(page, '#history-export-events', /^microwell-events-.*\.csv$/);
        for (const value of [exp, chip, label, 'checkpoint_confirmed']) assert(csv.includes(value));
        await tab(page, 'protocol');
        await page.locator('#new-experiment').click();
        const after = await page.evaluate(() => MicrowellUI.getProject());
        assert.notEqual(after.experiment.id, exp);
        assert.equal(after.experiment.chipId, '');
        assert.deepEqual(after.steps, before.steps);
        await page.reload(); await page.evaluate(() => MicrowellUI.whenReady());
        await tab(page, 'history');
        await page.locator('#history-search').fill(exp);
        assert.equal(await rows.count(), 2, 'A new experiment must leave previous records intact');
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), []);
      } finally { await context.close(); }
    });

    for (const width of [1366, 1024, 736, 320]) for (const theme of ['light', 'dark']) {
      await check('Layout ' + width + ' ' + theme, async () => {
        const { page, context } = await openPage(width, theme);
        try {
          await screenshot(page, 'protocol-' + width + '-' + theme);
          assert.match(await page.locator('html').getAttribute('lang'), /^en/);
          assert.equal(await page.locator('[data-tab]').count(), workspaces.length);
          assert(await page.locator('#protocol-panel').isVisible());
          assert(!(await page.locator('#run-dose').isVisible()), 'Idle protocol must not show simulation values');
          assert(!(await page.locator('#field-transitionUl').isVisible()), 'Secondary displacement input starts collapsed');
          assert.equal(await page.locator('#field-sourcePort').inputValue(), '2');
          const language = await page.locator('body').innerText();
          assert(!/[\u3400-\u9fff]/u.test(language.replace('繁中','')), 'Unexpected Chinese system text in fresh default UI');
          const protocol = await assertFit(page);
          if (width === 1366) for (const id of ['field-sourcePort', 'field-volumeUl', 'field-flowUlMin']) {
            const rect = await page.locator('#' + id).boundingBox();
            assert(rect && rect.y >= 0 && rect.y + rect.height <= 768, id + ' is below the laptop viewport');
          }
          await tab(page, 'setup'); await screenshot(page, 'setup-' + width + '-' + theme);
          const setup = await assertFit(page);
          assert.equal(await page.locator('[id^="port-name-"]').count(), 8);
          assert(!/[\u3400-\u9fff]/u.test((await page.locator('body').innerText()).replace('繁中','')), 'Unexpected Chinese setup text');
          await tab(page, 'tubing'); await screenshot(page, 'tubing-' + width + '-' + theme);
          const tubing = await assertFit(page);
          assert(await page.locator('#tubing-panel').isVisible());
          assert.doesNotMatch(await page.locator('#tubing-panel').innerText(), /[\u3400-\u9fff]/u, 'Unexpected Chinese tubing text');
          const tools = {};
          for (const tool of flowTools) {
            await openTool(page, tool);
            tools[tool] = await assertFit(page);
            assert.doesNotMatch(await page.locator('#tools-panel').innerText(), /[\u3400-\u9fff]/u, 'Unexpected Chinese tools text in ' + tool);
          }
          await tab(page, 'run'); await screenshot(page, 'run-idle-' + width + '-' + theme);
          const run = await assertFit(page);
          await tab(page, 'history'); await screenshot(page, 'history-empty-' + width + '-' + theme);
          const history = await assertFit(page);
          assert(await page.locator('#history-panel').isVisible());
          assert.doesNotMatch(await page.locator('#history-panel').innerText(), /[\u3400-\u9fff]/u, 'Unexpected Chinese history text');
          await assertNavigation(page);
          await tab(page, 'home');
          const home = await assertFit(page);
          assert.doesNotMatch(await page.locator('#home-panel').innerText(), /[\u3400-\u9fff]/u, 'Unexpected Chinese dashboard text');
          await tab(page, 'acceptance');
          const acceptance = await assertFit(page);
          assert.doesNotMatch(await page.locator('#acceptance-panel').innerText(), /[\u3400-\u9fff]/u, 'Unexpected Chinese acceptance text');
          return { protocol, setup, tubing, tools, run, history, home, acceptance };
        } finally { await context.close(); }
      });
    }

    for(const width of [320,736,1366]) await check('Bilingual editing and supply review '+width,async()=>{
      const {page,context,fixture}=await openPage(width,'light',{language:'default'});
      try{
        assert.equal(await page.locator('html').getAttribute('lang'),'zh-TW');
        await assertFit(page);
        await screenshot(page,'protocol-'+width+'-zh');
        const original=await page.evaluate(()=>MicrowellUI.getProject());
        const rate=page.locator('#field-flowUlMin');
        await rate.fill('180');
        assert.match(await page.locator('#hint-flowUlMin').innerText(),/60.*120/);
        await page.locator('#lang-en').click();
        assert.equal(await rate.inputValue(),'180');
        assert.deepEqual(await page.evaluate(()=>MicrowellUI.getProject()),original,'switch must preserve the uncommitted edit');
        await page.locator('#lang-zh').click();
        await rate.press('Tab');
        await page.locator('#review-run').click();
        assert(await page.locator('#run-hardware').isDisabled());
        assert.match(await page.locator('#review-hardware-limits').innerText(),/第 1 步/);
        assert.match(await page.locator('#supply-rows').innerText(),/120 µL/);
        await assertFit(page);await screenshot(page,'supply-'+width+'-zh');
        await page.locator('#review-back').click();
        await page.locator('.clip-select').nth(1).click();
        const inline=await page.locator('#step-inspector').evaluate(n=>Boolean(n.parentElement.matches('.clip.selected')));
        assert.equal(inline,width<=800);
        assert.match(await page.locator('#step-inspector .step-destination').innerText(),/P7.*P8/);
        const mutations=()=>fixture.requests.filter(r=>r.method==='POST').length;
        assert.equal(mutations(),0);
        await page.locator('#run-simulation').click();
        await page.locator('#stop-simulation').waitFor();
        const runId=await page.evaluate(()=>MicrowellUI.getRunRecord().id);
        await page.locator('#lang-en').click();
        assert.equal(await page.evaluate(()=>MicrowellUI.getRunRecord().id),runId);
        await tab(page,'setup');await page.locator('#lang-zh').click();
        await page.locator('#stop-simulation').click();assert.equal(mutations(),0);
        await assertFit(page);
      }finally{await context.close();}
    });

    for (const width of [1366, 320]) await check('Bilingual tubing volumes and route changes at ' + width, async () => {
      const { page, context, fixture } = await openPage(width, 'light', { language: 'default' });
      try {
        const original = await page.evaluate(() => MicrowellUI.getProject());
        await tab(page, 'tubing');
        const panel = page.locator('#tubing-panel'), route = page.locator('#tube-route');
        const source = page.locator('#tube-source'), common = page.locator('#tube-common');
        const outlet = page.locator('#tube-outlet'), destination = page.locator('#tube-destination');
        const total = page.locator('#tube-total');
        assert(await panel.isVisible());
        assert.match(await panel.innerText(), /內徑/);
        assert.equal(await page.locator('#tube-id').inputValue(), '0.8');
        assert.deepEqual(await route.locator('option').evaluateAll(nodes => nodes.map(n => n.value)),
          ['2', '3', '4', '5', '6', '7']);
        assert.equal(await route.inputValue(), '2');
        assert.equal(await destination.inputValue(), '1');
        for (const field of [source, common, outlet]) assert.equal(await field.inputValue(), '');
        await assertFit(page);

        // Lengths in cm, diameter in mm. The shared 5 cm segment contributes
        // to both directions but only once to the physical tubing total.
        await source.fill('10'); await common.fill('5'); await outlet.fill('15');
        for (const [id, expected] of Object.entries({
          'source-volume': '50.27', 'common-volume': '25.13', 'outlet-volume': '75.40',
          'in-volume': '75.40', 'out-volume': '100.53', total: '150.80'
        })) {
          const result = page.locator('#tube-' + id);
          assert(await result.isVisible(), id);
          assert((await result.innerText()).includes(expected), id + ' should show ' + expected + ' µL before blur');
        }
        await assertFit(page); await screenshot(page, 'tubing-filled-' + width + '-zh');
        await page.locator('#lang-en').click();
        assert.match(await panel.innerText(), /(?:inner|inside) diameter/i);
        assert.equal(await outlet.inputValue(), '15');
        assert.match(await total.innerText(), /150\.80/);
        // The language switch preserves the active editor. Leave the field as
        // a keyboard user would before selectOption changes the route.
        await outlet.press('Tab');
        await assertFit(page); await screenshot(page, 'tubing-filled-' + width + '-en');

        await route.selectOption('3');
        assert.equal(await destination.inputValue(), '1');
        assert.equal(await source.inputValue(), '');
        assert.equal(await common.inputValue(), '5');
        assert.equal(await outlet.inputValue(), '15');
        assert.doesNotMatch(await total.innerText(), /150\.80/, 'Do not carry over a previous source total');
        await source.fill('20');
        assert.match(await total.innerText(), /201\.06/);
        await source.press('Tab');
        await route.selectOption('7');
        assert.equal(await destination.inputValue(), '8', 'Wash must default to waste');
        assert(await page.locator('#tube-waste').isVisible());
        assert(await page.locator('#tube-chip').isHidden());
        assert.equal(await common.inputValue(), '5');
        assert.equal(await outlet.inputValue(), '', 'Do not reuse the chip outlet length for waste');
        await source.fill('102.53'); await outlet.fill('12.3'); await outlet.press('Tab');
        assert(await page.locator('#tube-capacity').isVisible());
        await assertFit(page); await screenshot(page, 'tubing-wash-' + width + '-en');
        // On very narrow displays a wrapped "cm" must stay above the arrow.
        const collisions = await panel.locator('.tube-line').evaluateAll(lines => lines.filter(line => {
          const arrow = line.querySelector('i').getBoundingClientRect();
          return line.querySelector('span').getBoundingClientRect().bottom > arrow.top ||
            line.querySelector('strong').getBoundingClientRect().top < arrow.bottom;
        }).map(line => line.innerText));
        assert.deepEqual(collisions, [], 'Flow arrows must not cross tubing labels');
        await route.selectOption('2');
        assert(await page.locator('#tube-capacity').isHidden());
        assert(await page.locator('#tube-chip').isVisible());
        assert(await page.locator('#tube-waste').isHidden());
        assert.equal(await source.inputValue(), '10');
        assert.equal(await outlet.inputValue(), '15');
        assert.match(await total.innerText(), /150\.80/);
        await page.reload(); await page.evaluate(() => MicrowellUI.whenReady());
        await tab(page, 'tubing');
        assert.match(await total.innerText(), /150\.80/, 'The saved tubing must survive reload');
        await common.fill('0');
        assert.match(await total.innerText(), /125\.66/, 'Zero cm is a known length');
        await common.fill('');
        assert.doesNotMatch(await total.innerText(), /\d/, 'A missing length must not be read as zero');
        await common.fill('-1');
        assert(await page.locator('#tube-error').isVisible());
        assert.doesNotMatch(await total.innerText(), /\d/, 'An invalid length must not leave a numeric result');
        await common.press('Tab');
        assert.equal(await common.inputValue(), '5', 'Reject a negative length and restore the prior measurement');
        assert.match(await total.innerText(), /150\.80/);
        await page.locator('#tube-id').fill('0.4');
        assert(await page.locator('#tube-error').isHidden());
        assert.match(await total.innerText(), /37\.70/, 'Halving the diameter must quarter the volume');
        await page.locator('#tube-id').press('Tab');
        await page.locator('#tube-undo').click();
        assert.match(await total.innerText(), /150\.80/);
        await page.locator('#tube-redo').click();
        assert.match(await total.innerText(), /37\.70/);
        await page.locator('#tube-back').click();
        assert(await page.locator('#protocol-panel').isVisible());
        await page.locator('.clip-select').nth(1).click();
        await page.locator('#view-tubing').click();
        assert.equal(await route.inputValue(), '7');
        assert.equal(await destination.inputValue(), '8');
        assert.equal(await source.inputValue(), '102.53');
        assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject().steps), original.steps,
          'Calculating tubing volume must not change any protocol dose or displacement');
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), [], 'Tubing edits must not send control commands');
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('Independent segmented priming simulation and CSV at ' + width, async () => {
      const { page, context, fixture } = await openPage(width, 'light', { language: 'default' });
      try {
        await tab(page, 'tubing');
        for (const [id, cm] of [['source',48],['common',5],['outlet',44]]) {
          await page.locator('#tube-' + id).fill(String(cm));
          await page.locator('#tube-' + id).press('Tab');
        }
        const original = await page.evaluate(() => MicrowellUI.getProject());
        await page.locator('#tube-prime-open').click();
        const source = page.locator('#prime-source'), total = page.locator('#prime-total');
        const limit = page.locator('#prime-limit'), simulate = page.locator('#prime-simulate');
        assert.deepEqual(await source.locator('option').evaluateAll(options => options.map(o => o.value)),
          ['2','3','4','5','6','7'], 'P1 and P8 cannot be selected as sources for priming');
        assert.equal(await total.inputValue(), '', 'The geometric estimate is not an operator-approved volume');
        assert.match(await page.locator('#prime-geometry').innerText(), /266\.41/);
        await page.locator('#prime-copy').click();
        assert.equal(await total.inputValue(), '267', 'Copy only A + B, excluding the P1 chip line');
        const volumes = () => page.locator('#prime-strokes strong').allTextContents();
        assert.deepEqual(await volumes(), ['250 µL','17 µL']);
        await assertFit(page); await screenshot(page, 'prime-estimate-' + width + '-zh');
        await source.selectOption('5');
        assert.equal(await total.inputValue(), '', 'Do not reuse another source’s volume');
        assert(await page.locator('#prime-copy').isDisabled(), 'Missing tube lengths cannot be treated as zero');
        await enterPrimeSettings(page);
        assert.deepEqual(await volumes(), ['230 µL','230 µL','43 µL']);
        assert.match(await page.locator('#tubing-panel').innerText(), /排氣/);
        await assertFit(page); await screenshot(page, 'prime-' + width + '-zh');
        await page.locator('#lang-en').click();
        assert.equal(await source.inputValue(), '5');
        assert.equal(await total.inputValue(), '503');
        assert.equal(await limit.inputValue(), '230');
        assert.match(await page.locator('#tubing-panel').innerText(), /priming|prime/i);
        await assertFit(page); await screenshot(page, 'prime-' + width + '-en');

        for (const invalid of ['0', '-1', '10.5', '23001']) {
          await total.fill(invalid); await total.press('Tab');
          assert(await simulate.isDisabled(), 'Invalid total ' + invalid + ' must not start a run');
        }
        await total.fill('503');
        await limit.fill('251'); await limit.press('Tab');
        assert(await simulate.isDisabled(), 'A stroke must fit the available pump capacity');
        await limit.fill('230'); await limit.press('Tab');
        await page.locator('#prime-back').click();
        assert(await page.locator('#tube-route').isVisible());

        // Run at 1x until the first aspiration has been inspected. Speed up
        // only afterwards to avoid a race with the visual checks in CI.
        await tab(page, 'run');
        await page.locator('#simulation-speed').selectOption('1');
        await openPrime(page); await enterPrimeSettings(page);
        await confirmPrime(page);
        await simulate.click();
        await page.locator('#run-panel').waitFor();
        await page.locator('#flow-map[data-motion="aspirate"]').waitFor();
        assert.match(await page.locator('#flow-endpoint').innerText(), /P5\b/);
        assert(await page.locator('#flow-prime').isVisible());
        assert(await page.locator('#stop-simulation').isVisible());
        await checkRunViewport(page);
        await assertFit(page); await screenshot(page, 'prime-sim-aspirate-' + width);
        await page.locator('#simulation-speed').selectOption('600');
        await page.waitForFunction(() => MicrowellUI.getRunRecord()?.status === 'completed');
        const log = await page.evaluate(() => MicrowellUI.getRunRecord());
        assert.equal(log.formalVolumeUl, 0);
        assert.equal(log.primeDischargedUl, 503);
        assert.equal(await page.locator('#liquid-monitor strong').innerText(), 'P5 → P8');
        assert.deepEqual(log.events.filter(e => e.kind === 'action_complete' && e.actionType === 'dispense')
          .map(e => [e.primeIndex, e.volumeUl]), [[1,230],[2,230],[3,43]]);
        assert.deepEqual(log.projectSnapshot.steps.map(s => s.type), ['prime']);
        const events = log.events.filter(e => e.kind === 'action_start').map(e => [e.actionType, e.portId]);
        const one = [['select',5], ['aspirate',5], ['select',8], ['dispense',8]];
        assert.deepEqual(events, [...one, ...one, ...one], 'The three strokes must end at P8 without an infusion');
        assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject()), original);
        await page.locator('#return-prime').click();
        assert.equal(await source.inputValue(), '5');
        assert.equal(await total.inputValue(), '503');
        assert.equal(await limit.inputValue(), '230');
        assert.equal(await page.locator('#prime-rate').inputValue(), '120');
        assert.deepEqual(await volumes(), ['230 µL','230 µL','43 µL']);
        assert(await page.locator('#prime-start').isDisabled());
        for (const id of ['route','zero','waste']) {
          assert(!await page.locator('#prime-ack-' + id).isChecked(), 'Returning to priming requires fresh confirmations');
        }
        await page.locator('#lang-zh').click();
        await tab(page, 'history');
        assert.equal(await page.locator('#history-list button').count(), 1);
        await assertFit(page); await screenshot(page, 'history-prime-' + width + '-zh');
        await page.reload(); await page.evaluate(() => MicrowellUI.whenReady());
        await tab(page, 'history'); await page.locator('#lang-en').click();
        await page.locator('#history-task').selectOption('protocol');
        assert.equal(await page.locator('#history-list button').count(), 0);
        await page.locator('#history-task').selectOption('prime');
        assert.equal(await page.locator('#history-list button').count(), 1);
        await assertFit(page); await screenshot(page, 'history-prime-' + width + '-en');
        const all = await csvDownload(page, '#history-export-all', /^microwell-history\.csv$/);
        assert(all.includes(log.id) && all.includes('"simulation","prime","completed"'));
        const details = await csvDownload(page, '#history-export-events', /^microwell-events-.*\.csv$/);
        assert(details.includes(log.id) && details.includes('action_start'));
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), []);
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('Mocked priming never submits the normal protocol at ' + width, async () => {
      const { page, context, fixture } = await openPage(width, 'light', { language: 'default' });
      const commands = () => fixture.requests.filter(r => r.method === 'POST').map(r => r.path);
      try {
        await configureAdapters(page);
        const original = await page.evaluate(() => MicrowellUI.getProject());
        await openPrime(page); await enterPrimeSettings(page); await confirmPrime(page);
        await page.locator('#prime-limit').fill('220');
        assert(await page.locator('#prime-start').isDisabled(), 'Changing a reviewed stroke limit invalidates the confirmations');
        await page.locator('#prime-limit').fill('230'); await page.locator('#prime-limit').press('Tab');
        await confirmPrime(page);
        assert.deepEqual(commands(), [], 'Entering the plan and acknowledging the route cannot start motion');
        await page.locator('#prime-start').click();
        await page.locator('#flow-map[data-motion="aspirate"]').waitFor();
        assert.deepEqual(commands(), ['/api/run']);
        assert.match(fixture.startId, /^[A-Za-z0-9_-]{16,80}$/);
        assert.equal(fixture.wiring, 'isolated');
        assert.equal(fixture.project.steps.length, 1);
        const { id, ...step } = fixture.project.steps[0];
        assert(id);
        assert.deepEqual(step, { type:'prime', sourcePort:5, wastePort:8, volumeUl:503, strokeUl:230, flowUlMin:120 });
        assert.match(await page.locator('#flow-endpoint').innerText(), /P5\b/);
        assert(await page.locator('#stop-hardware').isVisible());
        await checkRunViewport(page);
        await assertFit(page); await screenshot(page, 'prime-hardware-intake-' + width + '-zh');

        // A requested port and a confirmed port are separate readings. Never
        // draw an active waste discharge while the source is still selected.
        fixture.state = { ...fixture.state, motion:'dispense', motionPort:8, valvePort:5 };
        await page.waitForFunction(() => MicrowellUI.getHardwareStatus()?.motion === 'dispense');
        assert(!['aspirate','dispense'].includes(await page.locator('#flow-map').getAttribute('data-motion')));
        fixture.state = { ...fixture.state, valvePort:8, primeIndex:3, primeStrokeUl:43, primeDischargedUl:460,
          action:'Dispense to P8', elapsedSeconds:490, pumpPositionUl:35 };
        await page.locator('#flow-map[data-motion="dispense"]').waitFor();
        assert.match(await page.locator('#flow-endpoint').innerText(), /P8\b/);
        assert.match(await page.locator('#flow-prime').innerText(), /43/);
        await page.locator('#lang-en').click();
        await assertFit(page); await screenshot(page, 'prime-hardware-outlet-' + width + '-en');
        fixture.state = { ...fixture.state, state:'completed', phase:'completed', motion:null, motionPort:null,
          elapsedSeconds:503, pumpPositionUl:0, primeDischargedUl:503, sleepProtected:false,
          action:'Priming strokes completed. Check for air and prime P1 manually before infusion.' };
        await page.waitForFunction(() => MicrowellUI.getHardwareStatus()?.state === 'completed');
        assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject()), original);
        assert(!['aspirate','dispense'].includes(await page.locator('#flow-map').getAttribute('data-motion')));
        await tab(page, 'history');
        await page.locator('#history-mode').selectOption('hardware');
        await page.locator('#history-task').selectOption('prime');
        assert.equal(await page.locator('#history-list button').count(), 1);
        await tab(page, 'protocol'); await page.locator('#review-run').click();
        assert(!await page.locator('#ack-primed').isChecked(), 'P1 must be checked independently');
        assert.match(await page.locator('label:has(#ack-primed)').innerText(), /P1\b/);
        assert.deepEqual(commands(), ['/api/run'], 'The operator must explicitly start the protocol after priming');
      } finally { await context.close(); }
    });

    await check('Legacy service cannot receive individual tube diameters', async () => {
      const { page, context, fixture } = await openPage(1366, 'light', { oldService:true });
      try {
        await configureAdapters(page);
        await tab(page, 'tubing');
        await expandFor(page, '#tube-source-id');
        await change(page, '#tube-source-id', 0.4);
        await reviewAndConfirm(page);
        await page.locator('#run-hardware').click();
        await page.locator('#notice.error').waitFor();
        assert.match(await page.locator('#notice').innerText(), /diameters/i);
        assert(fixture.requests.some(r => r.path === '/api/info'));
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), []);
      } finally { await context.close(); }
    });

    await check('Legacy service cannot receive segmented priming', async () => {
      const { page, context, fixture } = await openPage(1366, 'light', { oldService:true });
      try {
        await configureAdapters(page); await openPrime(page);
        await enterPrimeSettings(page); await confirmPrime(page);
        const start = page.locator('#prime-start');
        if (await start.isEnabled()) {
          await start.click();
          await page.locator('#notice.error').waitFor();
          assert.match(await page.locator('#notice').innerText(), /priming|service|version/i);
        }
        assert(fixture.requests.some(r => r.path === '/api/info'), 'The service capability must be checked');
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), []);
      } finally { await context.close(); }
    });

    await check('Supply checks cannot be bypassed by a legacy service', async () => {
      const { page, context, fixture } = await openPage(1366, 'light', { oldService:true });
      try {
        await configureAdapters(page);
        await openTool(page, 'stock');
        await change(page, '#stock-available-2', 500);
        await reviewAndConfirm(page);
        await page.locator('#run-hardware').click();
        await page.locator('#notice.error').waitFor();
        assert.match(await page.locator('#notice').innerText(), /available supply/i);
        assert(fixture.requests.some(r => r.path === '/api/info'));
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), []);
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('Local templates preserve physical settings at ' + width, async () => {
      const { page, context, fixture } = await openPage(width, 'light', { language: 'default' });
      try {
        await configureAdapters(page);
        await tab(page, 'tubing');
        await page.locator('#tube-source').fill('25'); await page.locator('#tube-source').press('Tab');
        await tab(page, 'protocol');
        await change(page, '#field-volumeUl', 114);
        const before = await page.evaluate(() => MicrowellUI.getProject());
        await page.locator('#open-templates').click();
        const panel = page.locator('#template-panel'), select = page.locator('#template-select');
        assert(await panel.isVisible());
        const label = '範本 α <img src=x>';
        await page.locator('#template-name').fill(label);
        await page.locator('#template-save').click();
        const saved = await select.locator('option').evaluateAll((opts, text) => opts.find(o => o.textContent.includes(text))?.value, label);
        assert(saved, 'A saved template must be selectable by its own name');
        assert.equal(await panel.locator('img').count(), 0);
        await select.selectOption('single');
        assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject()), before, 'Preview must leave the workflow unchanged');
        await assertFit(page); await screenshot(page, 'templates-' + width + '-zh');
        await page.locator('#lang-en').click();
        await assertFit(page); await screenshot(page, 'templates-' + width + '-en');
        await page.locator('#template-apply').click();
        const single = await page.evaluate(() => MicrowellUI.getProject());
        assert.equal(single.steps.length, 1);
        assert.deepEqual(single.hardware, before.hardware);
        assert.deepEqual(single.ports, before.ports);
        if (await panel.isVisible()) await page.locator('#template-close').click();
        await page.locator('#undo').click();
        assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject()), before);
        await page.reload(); await page.evaluate(() => MicrowellUI.whenReady());
        await page.locator('#open-templates').click();
        await select.selectOption(saved);
        assert.equal(await select.inputValue(), saved);
        await page.locator('#template-apply').click();
        const restored = await page.evaluate(() => MicrowellUI.getProject());
        assert.deepEqual(restored.steps.map(({ id, ...step }) => step), before.steps.map(({ id, ...step }) => step));
        assert.deepEqual(restored.hardware, before.hardware);
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST'), []);
      } finally { await context.close(); }
    });

    await check('Long names, short wash and source IDs', async () => {
      const { page, context } = await openPage(320);
      try {
        await tab(page, 'setup');
        const name = '樣品 A <img src=x>' + 'X'.repeat(42);
        await change(page, '#port-name-2', name);
        await screenshot(page, 'setup-long-name-320'); await assertFit(page);
        await tab(page, 'tubing'); await assertFit(page);
        assert.equal(await page.locator('#tube-route').inputValue(), '2');
        assert((await page.locator('#tube-route option:checked').innerText()).includes(name));
        assert.equal(await page.locator('img').count(), 0);
        await tab(page, 'protocol'); await change(page, '#field-flowUlMin', 1);
        assert.equal(await page.locator('#field-sourcePort').inputValue(), '2');
        const project = await page.evaluate(() => MicrowellUI.getProject());
        assert.equal(project.ports[1].id, 2); assert.equal(project.ports[1].name, name);
        assert.equal(project.steps[0].sourcePort, 2); assert.equal(await page.locator('img').count(), 0);
        await screenshot(page, 'protocol-long-name-320'); await assertFit(page);
        await page.setViewportSize({ width: 1366, height: 768 });
        const wash = await page.locator('.clip-select').nth(1).boundingBox();
        assert(wash && wash.width >= 44 && wash.height >= 44, 'Short wash must remain selectable');
        await screenshot(page, 'protocol-short-wash-1366'); await assertFit(page);
      } finally { await context.close(); }
    });

    await check('Old JSON and non-English names survive import', async () => {
      const { page, context } = await openPage();
      try {
        const imported = Core.defaultProject(); imported.name = '既有實驗流程';
        imported.ports[1].name = '培養液 A'; imported.ports[2].name = '抗體 B';
        imported.steps[0].volumeUl = 88; imported.steps[0].transitionUl = 17;
        imported.steps[0].pulseVolumeUl = 2;
        await page.locator('#file-input').setInputFiles({ name: 'legacy-v1.json', mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify(imported)) });
        await page.waitForFunction(() => MicrowellUI.getProject().name === '既有實驗流程');
        const restored = await page.evaluate(() => MicrowellUI.getProject());
        const { experiment, ...legacy } = restored;
        assert.deepEqual(legacy, imported, 'The original workflow, port names and device settings must survive import');
        assert.match(experiment.id, /^EXP-\d{8}-.+$/);
        assert.deepEqual(experiment, { id: experiment.id, chipId: '', operator: '', notes: '' });
        assert.equal(await page.locator('#field-sourcePort').inputValue(), '2');
        await page.reload(); await page.evaluate(() => MicrowellUI.whenReady());
        assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject()), restored);
      } finally { await context.close(); }
    });

    for (const method of ['pointer', 'keyboard']) await check('Dirty volume commits once before ' + method + ' step selection', async () => {
      const { page, context } = await openPage();
      const errorsBefore = report.page_errors.length;
      try {
        const original = await page.evaluate(() => MicrowellUI.getProject());
        const selectedStep = original.steps[2];
        assert.equal(original.steps[0].volumeUl, 100);
        assert(await page.locator('#undo').isDisabled());
        // Do not dispatch change or blur: the user's next navigation action
        // must commit the still-focused edit without losing the selection.
        await page.locator('#field-volumeUl').fill('125');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'field-volumeUl');
        assert.equal(await page.evaluate(() => MicrowellUI.getProject().steps[0].volumeUl), 100);
        if (method === 'pointer') {
          await page.locator('.clip-select').nth(2).click();
        } else {
          // Use real Tab key navigation, not focus() or a synthetic click.
          let reached = false;
          for (let i = 0; i < 64; i++) {
            await page.keyboard.press('Tab');
            reached = await page.evaluate(id => document.activeElement?.matches('.clip-select') &&
              document.activeElement.closest('.clip')?.dataset.id === id, selectedStep.id);
            if (reached) break;
          }
          assert(reached, 'The third step must be reachable using keyboard navigation');
          await page.keyboard.press('Enter');
        }
        const edited = await page.evaluate(() => MicrowellUI.getProject());
        const expected = JSON.parse(JSON.stringify(original)); expected.steps[0].volumeUl = 125;
        assert.deepEqual(edited, expected, 'Only the original step must receive the pending edit');
        assert.equal(await page.locator('.clip-select[aria-pressed="true"]').count(), 1);
        assert.equal(await page.locator('.clip.selected').getAttribute('data-id'), selectedStep.id,
          'The requested step selection must survive the native change render');
        assert.equal(await page.locator('#field-sourcePort').inputValue(), String(selectedStep.sourcePort));
        assert.equal(await page.locator('#field-volumeUl').inputValue(), String(selectedStep.volumeUl));
        assert(!(await page.locator('#undo').isDisabled()));
        await page.locator('#undo').click();
        assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject()), original);
        assert(await page.locator('#undo').isDisabled(), 'One edit must create exactly one Undo entry');
        assert(!(await page.locator('#redo').isDisabled()));
        assert.deepEqual(report.page_errors.slice(errorsBefore), [], 'Native edit/navigation must emit no page errors');
      } finally { await context.close(); }
    });

    for (const scenario of [
      { name: 'volume to flow', tab: 'protocol', source: 'field-volumeUl', target: 'field-flowUlMin', value: '125' },
      { name: 'P2 name to P3 name', tab: 'setup', source: 'port-name-2', target: 'port-name-3', value: 'Edited sample A' }
    ]) await check('Dirty input keeps next-field click: ' + scenario.name, async () => {
      const { page, context } = await openPage();
      const errorsBefore = report.page_errors.length;
      try {
        await tab(page, scenario.tab);
        const original = await page.evaluate(() => MicrowellUI.getProject());
        await page.locator('#' + scenario.source).fill(scenario.value);
        assert.equal(await page.evaluate(() => document.activeElement?.id), scenario.source);
        assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject()), original,
          'The first input must still have an uncommitted edit before the native click');
        // One real pointer click must both commit the old field and focus the
        // intended next input; never focus() or retry the click in the test.
        await page.locator('#' + scenario.target).click();
        assert.equal(await page.evaluate(() => document.activeElement?.id), scenario.target,
          'The next field must receive focus on the first click');
        const expected = JSON.parse(JSON.stringify(original));
        if (scenario.source === 'field-volumeUl') expected.steps[0].volumeUl = Number(scenario.value);
        else expected.ports[1].name = scenario.value;
        assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject()), expected,
          'The first edit must commit without changing the next field');
        assert.deepEqual(report.page_errors.slice(errorsBefore), [], 'Native field navigation must emit no page errors');
      } finally { await context.close(); }
    });

    await check('Capacity rejection and simulation mode separation', async () => {
      const { page, context, fixture } = await openPage();
      try {
        await change(page, '#field-volumeUl', 240);
        assert((await page.evaluate(() => MicrowellCore.validate(MicrowellUI.getProject()).errors)).some(e => e.code === 'CAPACITY'));
        if (!(await page.locator('#run-simulation').isDisabled())) await page.locator('#run-simulation').click();
        assert.equal(await page.evaluate(() => MicrowellUI.getState().running), false);
        await change(page, '#field-volumeUl', 100);
        await page.locator('#run-simulation').click();
        await page.waitForFunction(() => MicrowellUI.getState().running);
        await tab(page, 'run'); await page.locator('#simulation-speed').selectOption('1');
        for (const name of workspaces) {
          await tab(page, name); assert(await page.locator('#stop-simulation').isVisible());
          assert(!(await page.locator('#stop-simulation').isDisabled()));
          assert(await page.locator('#active-run-strip').isVisible());
        }
        await page.locator('#stop-simulation').click();
        assert.equal(fixture.requests.filter(r => r.method === 'POST').length, 0, 'Simulation must send no control request');
        await screenshot(page, 'run-simulation-stopped-1366');
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('Hardware stop persists across tabs at ' + width, async () => {
      const { page, context, fixture } = await openPage(width);
      try {
        await configureAndReview(page); await screenshot(page, 'review-' + width); await assertFit(page);
        await page.locator('#run-hardware').click();
        await page.waitForFunction(() => MicrowellUI.getHardwareStatus()?.state === 'running');
        await tab(page, 'run'); await screenshot(page, 'run-hardware-' + width); await assertFit(page);
        assert.match(await page.locator('#global-run-state').innerText(), /hardware run|pulse/i);
        assert.match(await page.locator('#hardware-current-phase').innerText(), /between pulses/i);
        assert.equal(await page.locator('#flow-map').getAttribute('data-motion'), 'pulse_off');
        assert.match(await page.locator('#liquid-monitor').innerText(), /P2 → P1/);
        assert(await page.locator('#hardware-monitor').getByText('From pump position', { exact: true }).isVisible());
        const positionDetails = page.locator('#hardware-monitor details.monitor-details');
        await positionDetails.locator('summary').click();
        assert(await page.locator('#hardware-run-output').isVisible());
        assert.match(await page.locator('#hardware-run-output').innerText(), /position/i);
        await positionDetails.locator('summary').click();
        for (const name of workspaces) {
          await tab(page, name); assert(await page.locator('#stop-hardware').isVisible());
          assert(!(await page.locator('#stop-hardware').isDisabled()));
          assert(await page.locator('#active-run-strip').isVisible());
        }
        await page.locator('#stop-hardware').click();
        await page.waitForFunction(() => MicrowellUI.getHardwareStatus()?.state === 'stopped');
        assert.equal(await page.locator('#flow-map').getAttribute('data-motion'), 'stopped');
        assert.match(await page.locator('#liquid-monitor.warning').innerText(), /unknown/i);
        assert.equal(await page.locator('#liquid-monitor strong').count(), 0);
        for (const name of workspaces) {
          await tab(page, name); assert(await page.locator('#global-run-alert').isVisible());
          assert.match(await page.locator('#global-run-alert').innerText(), /stop.*unconfirmed|unconfirmed.*stop/i);
          assert.equal(await page.evaluate(() => MicrowellUI.getHardwareStatus().state), 'stopped');
        }
        assert.equal(fixture.requests.filter(r => r.path === '/api/run').length, 1);
        assert.equal(fixture.requests.filter(r => r.path === '/api/run-stop').length, 1);
        await screenshot(page, 'run-stop-unconfirmed-' + width);
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('USB pairing and valve fault recovery at ' + width, async () => {
      const adapters = pairedAdapters();
      const { page, context, fixture } = await openPage(width, 'light', { ...adapters, language: 'default' });
      const posts = () => fixture.requests.filter(r => r.method === 'POST').map(r => r.path);
      try {
        await tab(page, 'setup');
        assert.deepEqual(posts(), [], 'Setup must not probe devices automatically');
        await page.locator('#pair-usb').click();
        await page.waitForFunction(() => MicrowellUI.getProject().hardware.usbPairing);
        assert.deepEqual(posts(), ['/api/pair']);
        assert.deepEqual(fixture.pairRequest.ports.slice().sort(), ['COM12', 'COM8']);
        assert.equal(await page.locator('#pump-port').inputValue(), 'COM12');
        assert.equal(await page.locator('#valve-port').inputValue(), 'COM8');
        assert(await page.locator('[name="bus-mode"][value="isolated"]').isChecked());
        await assertFit(page); await screenshot(page, 'usb-paired-' + width);

        await reviewAndConfirm(page);
        await page.locator('#run-hardware').click();
        await page.waitForFunction(() => MicrowellUI.getHardwareStatus()?.state === 'running');
        assert.equal(fixture.wiring, 'isolated');
        assert.deepEqual(fixture.project.hardware.usbPairing, adapters.pairing);
        await tab(page, 'run');
        assert.match(await page.locator('#pump-age').innerText(), /0\.2\s*秒/);
        assert.match(await page.locator('#valve-age').innerText(), /0\.4\s*秒/);
        assert(await page.locator('#sleep-protection').isVisible());
        await page.locator('#lang-en').click();
        assert.match(await page.locator('#valve-age').innerText(), /0\.4\s*s/);
        assert.match(await page.locator('#sleep-protection').innerText(), /idle sleep blocked/i);
        assert.match(await page.locator('#hardware-active-port').innerText(), /P1/);
        await assertFit(page);

        // The last reported valve port still says P1. Losing communication must
        // invalidate the visible readback and keep another hardware run locked.
        const { pump, valve, usbPairing } = fixture.project.hardware;
        fixture.state = { ...fixture.state, state: 'fault', error: 'The device response timed out or its frame is incomplete.',
          interruptedConnection: { pump, valve, usbPairing },
          recoveryRequired: true, sleepProtected: false, valveAgeSeconds: 9, stopAcknowledged: false };
        await page.waitForFunction(() => MicrowellUI.getHardwareStatus()?.recoveryRequired);
        assert.equal(await page.locator('#flow-map').getAttribute('data-motion'), 'fault');
        assert.match(await page.locator('#hardware-active-port').innerText(), /unconfirmed/i);
        assert.match(await page.locator('#valve-age').innerText(), /unconfirmed/i);
        assert(await page.locator('#sleep-protection').isHidden());
        assert(await page.locator('#pairing-result').evaluate(node => node.hidden), 'Old pairing confirmation must expire');
        assert.doesNotMatch(await page.locator('body').innerText(), /hardware run submitted/i);
        assert(await page.locator('#run-hardware').isDisabled());
        await assertFit(page); await screenshot(page, 'usb-valve-fault-' + width);
        await page.locator('#lang-zh').click();
        if (width === 320) {
          await page.reload();
          await page.evaluate(() => MicrowellUI.whenReady());
          assert(await page.locator('#run-hardware').isDisabled(), 'Reload must preserve the recovery lock');
          assert.deepEqual(await page.evaluate(() => MicrowellUI.getProject().hardware.usbPairing), adapters.pairing);
        }
        await page.locator('#open-recovery').click();
        await page.locator('[name="bus-mode"][value="isolated"]').check();
        assert(await page.locator('#ack-recovery').isVisible());
        assert(!(await page.locator('#ack-recovery').isChecked()));
        assert(await page.locator('#ack-connection-change').isHidden(), 'Matching adapters require no extra confirmation');
        assert(await page.locator('#recover-hardware').isDisabled());
        await assertFit(page);
        // Keep the sticky status bar at the top of the full-page capture.
        await page.evaluate(() => window.scrollTo(0, 0));
        await screenshot(page, 'usb-recovery-' + width);
        assert.deepEqual(posts(), ['/api/pair', '/api/run']);
        await page.locator('#ack-recovery').check();
        await page.locator('#recover-hardware').click();
        await page.waitForFunction(() => MicrowellUI.getHardwareStatus()?.recoveryRequired === false);
        assert.equal(fixture.recoveryRequest.confirmed, true);
        assert.equal(fixture.recoveryRequest.runId, 'browser-fixture-run');
        assert.equal(fixture.recoveryRequest.wiring, 'isolated');
        assert.equal(fixture.recoveryRequest.pump.port, 'COM12');
        assert.equal(fixture.recoveryRequest.valve.port, 'COM8');
        assert.deepEqual(fixture.recoveryRequest.usbPairing, adapters.pairing);
        assert.deepEqual(posts(), ['/api/pair', '/api/run', '/api/recover'], 'Recovery must never replay a run');
        assert.equal(await page.evaluate(() => MicrowellUI.getHardwareStatus().state), 'idle');
        assert(await page.locator('#run-hardware').isEnabled());
      } finally { await context.close(); }
    });

    for (const width of [1366, 320]) await check('Restarted service preserves interruption details and archive at ' + width, async () => {
      const runId = '40a3b768-db75-45ff-ac5a-dd8b50ee59a5';
      const project = Core.defaultProject(), { pairing } = pairedAdapters();
      for (const role of ['pump', 'valve']) project.hardware[role].port = pairing[role].port;
      project.hardware.usbPairing = pairing;
      // A launcher restart returns historical readbacks, without restoring
      // the interrupted hardware configuration to the current browser draft.
      const initialStatus = {
        state: 'fault', restarted: true, recoveryRequired: true, runId, faultDevice: 'valve',
        phase: 'delivery', interruptedMotion: 'dispense', interruptedPort: 1,
        pumpPositionUl: 37, valvePort: 1, stopAttempted: true, stopAcknowledged: false,
        stopRequestedAt: '2026-12-13T01:25:30.100Z', stopResultAt: '2026-12-13T01:25:31.200Z',
        physicalStopConfirmed: false, archiveState: 'incomplete',
        error: 'The device response timed out or its frame is incomplete.', events: []
      };
      // Compare a paired adapter that changed COM numbers with an old record
      // that has no saved connection details.
      const changedPort = width === 1366;
      if (changedPort) {
        const { pump, valve, usbPairing } = structuredClone(project.hardware);
        pump.port = usbPairing.pump.port = 'COM10';
        initialStatus.interruptedConnection = { pump, valve, usbPairing };
      }
      const archive = { format: 'microwell-run-archive', version: 1, runId,
        archiveState: 'incomplete', events: [{ interrupted: true, faultDevice: 'valve' }] };
      const { page, context, fixture } = await openPage(width, 'light', { project, initialStatus, archive, language: 'default' });
      const posts = () => fixture.requests.filter(r => r.method === 'POST').map(r => r.path);
      try {
        assert(await page.locator('#recovery-panel').isVisible());
        assert(await page.locator('#run-hardware').isDisabled());
        assert(await page.locator('#recover-hardware').isDisabled());
        assert(!(await page.locator('#ack-recovery').isChecked()));
        for (const language of ['zh', 'en']) {
          if (language === 'en') await page.locator('#lang-en').click();
          const details = await page.locator('#recovery-report').innerText();
          assert.match(details, /37\s*µL/);
          assert.match(details, /P1\b/);
          assert.match(details, language === 'zh' ? /閥/ : /valve/i);
          assert.match(details, /STOP/i);
          assert(await page.locator('#export-interruption').isVisible());
          await page.evaluate(() => window.scrollTo(0, 0));
          await assertFit(page);
          await screenshot(page, 'recovery-detail-' + width + '-' + language);
        }
        assert.deepEqual(posts(), [], 'Reopening or translating must not issue any commands');
        const [download] = await Promise.all([
          page.waitForEvent('download'), page.locator('#export-interruption').click()
        ]);
        assert.deepEqual(fixture.archiveRequest, { runId });
        assert.deepEqual(JSON.parse(fs.readFileSync(await download.path(), 'utf8')), archive);
        assert(await page.locator('#recover-hardware').isDisabled(), 'Downloading does not confirm recovery');
        const connectionCheck = page.locator('#ack-connection-change');
        assert.equal(await connectionCheck.isVisible(), changedPort);
        await page.locator('#ack-recovery').check();
        if (changedPort) {
          assert(await page.locator('#recover-hardware').isDisabled(), 'Changed connections need separate confirmation');
          await connectionCheck.check();
        }
        await page.locator('#recover-hardware').click();
        await page.waitForFunction(() => MicrowellUI.getHardwareStatus()?.state === 'idle');
        assert.equal(fixture.recoveryRequest.runId, runId);
        assert.equal(fixture.recoveryRequest.confirmed, true);
        assert.equal(fixture.recoveryRequest.connectionConfirmed === true, changedPort);
        assert.equal(fixture.recoveryRequest.pump.port, 'COM12', 'Do not silently restore interrupted COM assignments');
        assert.deepEqual(posts(), ['/api/run-archive', '/api/recover'], 'Unlock must not start or resume a run');
        assert(await page.locator('#recovery-panel').isHidden());
      } finally { await context.close(); }
    });

    await check('Stop during a pending start takes priority over a late running reply', async () => {
      let releaseStart;
      const delayStartReply = new Promise(resolve => { releaseStart = resolve; });
      const { page, context, fixture } = await openPage(1366, 'light', { delayStartReply });
      try {
        await configureAndReview(page);
        await Promise.all([
          page.waitForRequest(request => request.url() === origin + '/api/run'),
          page.locator('#run-hardware').click()
        ]);
        const stop = page.locator('#stop-hardware');
        await stop.waitFor();
        assert(await stop.isEnabled(), 'A pending HTTP response must not block STOP');
        await stop.click();
        await page.waitForFunction(() => MicrowellUI.getHardwareStatus()?.state === 'stopped');
        assert.match(fixture.startId, /^[A-Za-z0-9_-]{16,80}$/);
        assert.equal(fixture.stopRequest.startId, fixture.startId);
        const startResponse = page.waitForResponse(response => response.url() === origin + '/api/run');
        releaseStart();
        assert.equal((await (await startResponse).json()).state, 'running');
        // Let pending fetch handlers and rendering process the stale reply.
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await page.evaluate(() => MicrowellUI.getHardwareStatus().state), 'stopped');
        assert(await page.locator('#global-run-alert').isVisible());
        assert.deepEqual(fixture.requests.filter(r => r.method === 'POST').map(r => r.path),
          ['/api/run', '/api/run-stop'], 'The late response must not trigger another command');
      } finally { releaseStart(); await context.close(); }
    });

    await check('Lost start reply remains unknown without replay', async () => {
      const { page, context, fixture } = await openPage(1366, 'light', { loseStart: true });
      try {
        await configureAndReview(page); await page.locator('#run-hardware').click();
        await page.waitForFunction(() => MicrowellUI.getHardwareStatus()?.state === 'unknown');
        for (const name of workspaces) {
          await tab(page, name); assert(await page.locator('#global-run-alert').isVisible());
          assert.match(await page.locator('#global-run-alert').innerText(), /unknown/i);
          assert.equal(await page.evaluate(() => MicrowellUI.getState().locked), true);
          assert(await page.locator('#run-hardware').isDisabled());
          assert(await page.locator('#stop-hardware').isVisible());
        }
        assert.equal(fixture.requests.filter(r => r.path === '/api/run').length, 1);
        await screenshot(page, 'run-start-unknown-1366');
      } finally { await context.close(); }
    });

    await check('No page errors or external requests', async () => {
      assert.deepEqual(report.page_errors, []); assert.deepEqual(report.blocked_network, []);
    });
    report.status = report.checks.some(check => check.status === 'failed') ? 'failed' : 'passed';
  } catch (error) {
    report.status = 'failed'; report.setup_error = error.stack || String(error);
  } finally {
    if (browser) await browser.close(); await new Promise(resolve => server.close(resolve));
    fs.writeFileSync(path.join(output, 'browser-report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ status: report.status, checks: report.checks.length,
      failed: report.checks.filter(check => check.status === 'failed').map(check => ({ name: check.name, error: check.error })),
      screenshots: report.screenshots.length, output, ...(report.setup_error ? { setup_error: report.setup_error } : {}) }, null, 2));
    if (report.status !== 'passed') process.exitCode = 1;
  }
})();
