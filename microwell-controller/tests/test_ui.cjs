'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./dom_helper.cjs');
const Core = require('../web/core.js');
const KEY = 'microwell-flow-project-v1';

function start(app) { app.$('simulation-speed').value = '1'; app.click('run-simulation'); assert.equal(app.getState().running, true); }
function complete(app) { start(app); app.frame(1660); assert.equal(app.getRecord().status, 'completed'); }

test('rename propagates to real timeline/select DOM, retains physical IDs, and is rendered as text', () => {
  const app = createApp();
  const before = app.getProject();
  app.change('port-name-2', '檢體甲 <img src=x>');
  assert.match(app.$('clips').textContent, /孔 2｜檢體甲 <img src=x>/);
  assert.match(app.$('field-sourcePort').textContent, /孔 2｜檢體甲 <img src=x>/);
  assert.equal(app.$('field-sourcePort').value, '2');
  assert.equal(app.getProject().steps[0].sourcePort, before.steps[0].sourcePort);
  assert.deepEqual(app.getProject().ports.map(port => port.id), before.ports.map(port => port.id));
  assert.equal(app.document.querySelectorAll('img').length, 0);
  assert.equal(app.$('port-name-2').maxLength, Core.LIMITS.name);
});

test('duplicate used names block run without starting a simulation record', () => {
  const app = createApp();
  app.change('port-name-3', '試劑 1');
  app.click('run-simulation');
  assert.equal(app.getState().running, false);
  assert.equal(app.getRecord(), null);
  assert.match(app.$('validation-list').textContent, /名稱重複/);
  assert.equal(app.$('validation-box').hidden, false);
});

test('invalid/empty draft does not overwrite last valid data and requests leave confirmation', () => {
  const app = createApp();
  app.change('project-name', '已儲存流程');
  const valid = app.storage.get(KEY);
  assert.ok(valid);
  assert.equal(app.leave().defaultPrevented, false);
  app.change('port-name-1', '');
  assert.equal(app.storage.get(KEY), valid);
  assert.match(app.$('save-status').textContent, /尚未更新/);
  assert.equal(app.leave().defaultPrevented, true);
  app.click('undo');
  assert.equal(app.leave().defaultPrevented, false);
  app.click('new-project');
  assert.equal(app.getProject().steps.length, 0);
  assert.equal(app.storage.get(KEY), valid);
  assert.equal(app.leave().defaultPrevented, true);
});

test('local storage write failure is visible and cannot masquerade as saved', () => {
  const app = createApp({ failSet: true });
  app.change('project-name', '尚未保存');
  assert.equal(app.storage.size, 0);
  assert.match(app.$('save-status').textContent, /無法儲存/);
  assert.equal(app.leave().defaultPrevented, true);
});

test('invalid persisted data is rejected without automatically overwriting its bytes', () => {
  const bad = '{"format":"microwell-workflow","version":1,"steps":[]}';
  const app = createApp({ storage: { [KEY]: bad } });
  assert.match(app.$('save-status').textContent, /未還原/);
  assert.equal(app.storage.get(KEY), bad);
  assert.equal(app.getProject().steps.length, 3);
  assert.equal(app.getState().running, false);
});

test('a pending file read cannot replace a workflow after simulation has started', async () => {
  const app = createApp();
  const original = app.getProject();
  let resolveRead;
  const text = new Promise(resolve => { resolveRead = resolve; });
  app.$('file-input').files = [{ size: 1000, text: () => text }];
  const event = app.fire(app.$('file-input'), 'change');
  start(app);
  const imported = Core.defaultProject();
  imported.name = '不可覆蓋正在執行的流程';
  resolveRead(Core.serialize(imported));
  await Promise.all(event.pending);
  assert.equal(app.getState().running, true);
  assert.deepEqual(app.getProject(), original);
  assert.equal(app.getRecord().status, 'running');
  assert.match(app.$('notice').textContent, /本次匯入未套用/);
});

test('full actual UI simulation totals 200 formal / 40 transition µL, excluding wash', () => {
  const app = createApp();
  complete(app);
  const record = app.getRecord();
  assert.equal(record.mode, 'simulation');
  assert.equal(record.formalVolumeUl, 200);
  assert.equal(Core.compile(record.projectSnapshot).totalTransitionUl, 40);
  assert.equal(Core.compile(record.projectSnapshot).totalWasteUl, 100);
  assert.equal(app.$('run-dose').textContent, '200 µL');
  assert.equal(app.$('run-piston').textContent, '0 µL');
  assert.equal(app.document.querySelectorAll('.clip.completed').length, 3);
  assert.equal(app.getState().locked, false);
  assert.equal(app.requests.length, 0);
});

test('pause requested during displacement waits for the entire infusion step', () => {
  const app = createApp();
  start(app);
  app.frame(60); // Reagent aspiration completed; pulsed chip delivery begins.
  app.frame(60); // 10 µL of the 20 µL front displacement.
  assert.equal(app.$('run-dose').textContent, '0 µL');
  app.click('pause-simulation');
  app.frame(60); // Front displacement completed, formal dose not yet delivered.
  assert.equal(app.getState().running, true);
  assert.equal(app.getState().paused, false);
  assert.equal(app.$('run-dose').textContent, '0 µL');
  app.frame(600); // Full 100 µL formal dose completed.
  assert.equal(app.getState().paused, true);
  assert.equal(app.getState().running, false);
  assert.equal(app.$('run-dose').textContent, '100 µL');
  assert.equal(app.$('run-piston').textContent, '0 µL');
  const washId = app.getProject().steps[1].id;
  assert.equal(app.getRecord().events.some(event => event.kind === 'action_start' && event.stepId === washId), false);
  app.click('pause-simulation');
  app.frame(880);
  assert.equal(app.getRecord().status, 'completed');
});

test('mid-step stop marks interruption, preserves partial dose, and never auto-resumes on reload', () => {
  const app = createApp();
  app.change('project-name', '中止測試');
  start(app);
  app.frame(240); // 60 s aspiration + 180 s delivery = 20 µL transition + 10 µL formal.
  app.click('stop-simulation');
  assert.equal(app.getRecord().status, 'interrupted');
  assert.equal(app.getRecord().formalVolumeUl, 10);
  assert.equal(app.document.querySelectorAll('.clip.completed').length, 0);
  assert.equal(app.getState().locked, false);
  const reloaded = createApp({ storage: Object.fromEntries(app.storage) });
  assert.equal(reloaded.getState().running, false);
  assert.equal(reloaded.getRecord(), null);
  assert.equal(reloaded.$('run-dose').textContent, '0 µL');
});

test('active run locks rename, and runtime guard rejects even a synthetic change event', () => {
  const app = createApp();
  start(app);
  assert.equal(app.$('port-name-2').disabled, true);
  app.change('port-name-2', '執行中改名');
  assert.equal(app.getProject().ports[1].name, '試劑 1');
  assert.equal(app.getRecord().projectSnapshot.ports[1].name, '試劑 1');
  assert.equal(app.getState().running, true);
});

test('editing and undo clear old completion marks while retaining an exportable immutable run record', async () => {
  const app = createApp();
  complete(app);
  const original = app.getRecord();
  app.change('port-name-2', '下一次樣品');
  assert.equal(app.getProject().ports[1].name, '下一次樣品');
  assert.equal(app.getRecord().projectSnapshot.ports[1].name, '試劑 1');
  assert.equal(app.getRecord().id, original.id);
  assert.equal(app.document.querySelectorAll('.clip.completed').length, 0);
  assert.equal(app.$('run-dose').textContent, '0 µL');
  assert.equal(app.$('playhead').style.left, '0%');
  app.click('undo');
  assert.equal(app.getProject().ports[1].name, '試劑 1');
  assert.equal(app.document.querySelectorAll('.clip.completed').length, 0);
  assert.equal(app.$('export-log').disabled, false);
  app.click('export-log');
  const download = app.document.downloads.at(-1);
  assert.ok(download.filename.startsWith('microwell-simulation-'));
  const exported = JSON.parse(await app.blobs.get(download.href).text());
  assert.equal(exported.id, original.id);
  assert.equal(exported.formalVolumeUl, 200);
});

test('all supported baudrates are represented after valid project restoration', () => {
  const project = Core.defaultProject();
  project.hardware.pump.baudrate = 57600;
  const app = createApp({ storage: { [KEY]: Core.serialize(project) } });
  assert.equal(app.$('pump-baud').value, '57600');
  assert.equal(app.$('pump-baud').querySelectorAll('option').length, Core.BAUDRATES.length);
});

test('local HTTP editing and simulation only read cached run status and never issue serial commands', async () => {
  const app = createApp({ protocol: 'http:' });
  await app.ready;
  app.document.querySelector('[data-tab="devices"]').click();
  app.document.querySelector('[data-tab="ports"]').click();
  app.change('port-name-1', '對照組');
  app.document.querySelector('[data-tab="workflow"]').click();
  app.click('validate-plan');
  app.$('simulation-speed').value='1';
  const event=app.fire(app.$('run-simulation'),'click');await Promise.all(event.pending);
  app.frame(1660);assert.equal(app.getRecord().status,'completed');
  assert.deepEqual(app.requests.map(([path])=>path), ['/api/run-status','/api/run-status']);
});

test('default physical ports, editable pulse volume and low-flow warnings appear in actual UI', () => {
  const app = createApp();
  const ports = app.getProject().ports;
  assert.equal(ports[0].role, 'chip');
  assert.deepEqual(ports.slice(1,6).map(port => port.name), ['試劑 1','試劑 2','試劑 3','試劑 4','試劑 5']);
  assert.equal(ports[6].name, 'Wash buffer');
  assert.equal(ports[7].role, 'waste');
  assert.equal(app.$('field-pulseVolumeUl').value, '1');
  assert.match(app.$('clips').textContent, /脈衝平均流率/);
  assert.match(app.$('clips').textContent, /流量可能不穩定/);
  assert.match(app.$('delivery-preview').textContent, /1／5 秒/);
  app.change('field-pulseVolumeUl', '2');
  assert.equal(app.getProject().steps[0].pulseVolumeUl, 2);
  assert.match(app.$('delivery-preview').textContent, /2／10 秒/);
  app.click('validate-plan');
  assert.match(app.$('validation-list').textContent, /反覆啟停取得平均流量/);
  app.change('field-flowUlMin', '60');
  assert.equal(app.document.getElementById('field-pulseVolumeUl'), null);
  assert.match(app.$('delivery-preview').textContent, /連續排液/);
});

test('actual pulsed UI holds piston and formal dose steady during off periods', () => {
  const app = createApp();
  start(app);
  app.frame(180.5); // 60 s preparation + 20 full six-second pulses + half an on pulse.
  assert.equal(app.$('run-dose').textContent, '0.5 µL');
  assert.equal(app.$('run-piston').textContent, '99.5 µL');
  assert.equal(app.$('run-instant-flow').textContent, '60 µL/min');
  assert.match(app.$('run-state').textContent, /脈衝排液/);
  app.frame(0.5);
  assert.equal(app.$('run-dose').textContent, '1 µL');
  assert.equal(app.$('run-piston').textContent, '99 µL');
  assert.equal(app.$('run-instant-flow').textContent, '0 µL/min');
  assert.match(app.$('run-state').textContent, /間歇等待/);
  app.frame(4.5);
  assert.equal(app.$('run-dose').textContent, '1 µL');
  assert.equal(app.$('run-piston').textContent, '99 µL');
  const record = app.getRecord();
  assert.equal(record.softwareVersion, '0.1.1');
  assert.equal(record.deliveryPlans[0].deliveryMode, 'pulsed');
  assert.equal(record.deliveryPlans[0].pulse.includesFinalOff, true);
  assert.ok(record.events.some(event => event.kind === 'warning' && /不穩定/.test(event.message)));
  assert.equal(app.requests.length, 0);
});
