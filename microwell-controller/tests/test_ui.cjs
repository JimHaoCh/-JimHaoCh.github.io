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
  assert.match(app.$('clips').textContent, /P2 · 檢體甲 <img src=x>/);
  assert.match(app.$('field-sourcePort').textContent, /P2 · 檢體甲 <img src=x>/);
  assert.equal(app.$('field-sourcePort').value, '2');
  assert.equal(app.getProject().steps[0].sourcePort, before.steps[0].sourcePort);
  assert.deepEqual(app.getProject().ports.map(port => port.id), before.ports.map(port => port.id));
  assert.equal(app.document.querySelectorAll('img').length, 0);
  assert.equal(app.$('port-name-2').maxLength, Core.LIMITS.name);
});

test('duplicate used names block run without starting a simulation record', () => {
  const app = createApp();
  app.change('port-name-3', 'Reagent 1');
  app.click('run-simulation');
  assert.equal(app.getState().running, false);
  assert.equal(app.getRecord(), null);
  assert.match(app.$('validation-list').textContent, /Duplicate active port names/);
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
  assert.match(app.$('save-status').textContent, /was not saved/);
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
  assert.equal(app.storage.has('microwell-flow-project-v1'), false);
  assert.match(app.$('save-status').textContent, /could not save/);
  assert.equal(app.leave().defaultPrevented, true);
});

test('invalid persisted data is rejected without automatically overwriting its bytes', () => {
  const bad = '{"format":"microwell-workflow","version":1,"steps":[]}';
  const app = createApp({ storage: { [KEY]: bad } });
  assert.match(app.$('save-status').textContent, /was not restored/);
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
  assert.match(app.$('notice').textContent, /import was not applied/);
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
  assert.equal(app.getProject().ports[1].name, 'Reagent 1');
  assert.equal(app.getRecord().projectSnapshot.ports[1].name, 'Reagent 1');
  assert.equal(app.getState().running, true);
});

test('editing and undo clear old completion marks while retaining an exportable immutable run record', async () => {
  const app = createApp();
  complete(app);
  const original = app.getRecord();
  app.change('port-name-2', '下一次樣品');
  assert.equal(app.getProject().ports[1].name, '下一次樣品');
  assert.equal(app.getRecord().projectSnapshot.ports[1].name, 'Reagent 1');
  assert.equal(app.getRecord().id, original.id);
  assert.equal(app.document.querySelectorAll('.clip.completed').length, 0);
  assert.equal(app.$('run-dose').textContent, '0 µL');
  assert.equal(app.$('playhead').style.left, '0%');
  app.click('undo');
  assert.equal(app.getProject().ports[1].name, 'Reagent 1');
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
  app.document.querySelector('[data-tab="setup"]').click();
  app.document.querySelector('[data-tab="setup"]').click();
  app.change('port-name-1', '對照組');
  app.document.querySelector('[data-tab="protocol"]').click();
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
  assert.deepEqual(ports.slice(1,6).map(port => port.name), ['Reagent 1','Reagent 2','Reagent 3','Reagent 4','Reagent 5']);
  assert.equal(ports[6].name, 'Wash buffer');
  assert.equal(ports[7].role, 'waste');
  assert.equal(app.$('field-pulseVolumeUl').value, '1');
  assert.match(app.$('clips').textContent, /Pulsed/);
  assert.match(app.$('step-low-flow-warning').textContent, /may be unstable/);
  assert.match(app.$('delivery-preview').textContent, /1 \/ 5 s/);
  app.change('field-pulseVolumeUl', '2');
  assert.equal(app.getProject().steps[0].pulseVolumeUl, 2);
  assert.match(app.$('delivery-preview').textContent, /2 \/ 10 s/);
  app.click('validate-plan');
  assert.match(app.$('validation-list').textContent, /delivery is pulsed/);
  app.change('field-flowUlMin', '60');
  assert.equal(app.$('pulse-volume-field').hidden, true);
  assert.match(app.$('delivery-preview').textContent, /Continuous delivery/);
});

test('actual pulsed UI holds piston and formal dose steady during off periods', () => {
  const app = createApp();
  start(app);
  app.frame(180.5); // 60 s preparation + 20 full six-second pulses + half an on pulse.
  assert.equal(app.$('run-dose').textContent, '0.5 µL');
  assert.equal(app.$('run-piston').textContent, '99.5 µL');
  assert.equal(app.$('run-instant-flow').textContent, '60 µL/min');
  assert.match(app.$('run-state').textContent, /Delivering pulse/);
  app.frame(0.5);
  assert.equal(app.$('run-dose').textContent, '1 µL');
  assert.equal(app.$('run-piston').textContent, '99 µL');
  assert.equal(app.$('run-instant-flow').textContent, '0 µL/min');
  assert.match(app.$('run-state').textContent, /Between pulses/);
  app.frame(4.5);
  assert.equal(app.$('run-dose').textContent, '1 µL');
  assert.equal(app.$('run-piston').textContent, '99 µL');
  const record = app.getRecord();
  assert.equal(record.softwareVersion, '0.1.8');
  assert.equal(record.deliveryPlans[0].deliveryMode, 'pulsed');
  assert.equal(record.deliveryPlans[0].pulse.includesFinalOff, true);
  assert.ok(record.events.some(event => event.kind === 'warning' && /may be unstable/.test(event.message)));
  assert.equal(app.requests.length, 0);
});

test('English editor exposes three primary infusion fields and retains displacement outside details', () => {
  const app=createApp();
  assert.equal(app.document.querySelector('html').getAttribute('lang'),'en');
  assert.equal(app.$('infuse-primary-fields').querySelectorAll('.field').length,3);
  assert.deepEqual(app.$('infuse-primary-fields').querySelectorAll('input,select').map(node=>node.id),['field-sourcePort','field-volumeUl','field-flowUlMin']);
  assert.match(app.$('capacity-summary').textContent,/100 µL target \+ 20 µL displacement/);
  assert.match(app.$('capacity-summary').textContent,/120 \/ 250 µL/);
  assert.equal(app.$('delivery-details').open,false);
  assert.equal(app.$('run-panel').hidden,true);
  assert.equal(app.$('active-run-strip').hidden,true);
  assert.doesNotMatch(app.document.body.textContent.replace(app.$('lang-zh').textContent,''),/[\u3400-\u9fff]/);
  assert.equal(app.$('pump-probe-state').textContent,'Not checked');
});

test('multiple valid chip ports preserve an imported destination and expose its selector', () => {
  const project=Core.defaultProject();
  project.ports[3].role='chip';project.ports[3].name='Second chip';project.steps[0].chipPort=4;
  const app=createApp({storage:{[KEY]:Core.serialize(project)}});
  assert.equal(app.$('field-chipPort').value,'4');
  assert.equal(app.getProject().steps[0].chipPort,4);
  assert.match(app.$('inspector-fields').textContent,/To P4 · Second chip/);
  app.change('field-chipPort','1');assert.equal(app.getProject().steps[0].chipPort,1);
});

test('legacy schema-one data and arbitrary-language names survive editing and JSON export', async () => {
  const legacy=Core.defaultProject();legacy.name='既有 microwell 流程';legacy.ports[0].name='晶片入口';
  legacy.ports[1].name='檢體甲';legacy.ports[2].name='Buffer B';legacy.steps[0].pulseVolumeUl=2;
  const app=createApp({storage:{[KEY]:Core.serialize(legacy)}});
  assert.deepEqual(app.getProject(),legacy);
  app.change('field-volumeUl','110');
  app.click('save-project');
  const entry=app.document.downloads.at(-1),saved=JSON.parse(await app.blobs.get(entry.href).text());
  assert.equal(saved.version,1);assert.deepEqual(saved.ports,legacy.ports);
  assert.deepEqual(saved.steps.map(step=>step.id),legacy.steps.map(step=>step.id));
  assert.equal(saved.steps[0].sourcePort,2);assert.equal(saved.steps[0].chipPort,1);
  assert.equal(saved.steps[0].pulseVolumeUl,2);assert.equal(saved.steps[0].volumeUl,110);
});

test('review is local, resets acknowledgements, and shows only relevant low-flow warnings', () => {
  const app=createApp();for(const name of ['routing','primed','pulsed'])app.$('ack-'+name).checked=true;
  app.click('review-run');
  assert.equal(app.getState().activeTab,'review');assert.equal(app.$('review-warning').hidden,false);
  for(const name of ['routing','primed','pulsed'])assert.equal(app.$('ack-'+name).checked,false);
  assert.equal(app.$('run-hardware').disabled,true);
  assert.match(app.$('review-connection').textContent,/Offline file/);
  assert.deepEqual(app.requests,[]);
  app.click('review-setup');assert.equal(app.getState().activeTab,'setup');
  app.document.querySelector('[data-tab="protocol"]').click();
  app.change('field-flowUlMin','60');
  app.document.querySelectorAll('.clip-select')[2].click();app.change('field-flowUlMin','60');
  app.click('review-run');assert.equal(app.$('review-warning').hidden,true);
  app.click('review-back');assert.equal(app.getState().activeTab,'protocol');
});

test('simulation stop remains available across all workspaces and navigating never resumes it', () => {
  const app=createApp();start(app);
  assert.equal(app.getState().activeTab,'run');assert.equal(app.$('active-run-strip').hidden,false);
  for(const tab of ['setup','protocol','run']){
    app.document.querySelector('[data-tab="'+tab+'"]').click();
    assert.equal(app.$('stop-simulation').hidden,false);assert.equal(app.$('stop-simulation').disabled,false);
    assert.equal(app.$('global-mode').textContent,'Simulation');
  }
  app.click('stop-simulation');
  for(const tab of ['setup','protocol','run'])app.document.querySelector('[data-tab="'+tab+'"]').click();
  assert.equal(app.getState().running,false);assert.equal(app.getRecord().status,'interrupted');
  assert.deepEqual(app.requests,[]);
});

test('capacity failure stays visible and stops simulation without automatic step splitting', () => {
  const app=createApp();app.change('field-volumeUl','240');
  assert.match(app.$('capacity-summary').textContent,/260 \/ 250 µL/);
  assert.match(app.$('capacity-summary').textContent,/Capacity exceeded/);
  app.click('run-simulation');assert.equal(app.getRecord(),null);
  assert.equal(app.getProject().steps.length,3);
});

test('a native change during focused-input replacement does not re-enter rendering or duplicate undo', () => {
  const app=createApp(),originalName=app.getProject().ports[1].name,input=app.$('port-name-2');
  const grid=app.$('plan-summary'),replace=grid.replaceChildren.bind(grid);
  let replacing=false,triggered=false,renderCount=0;
  grid.replaceChildren=function(...nodes){
    assert.equal(replacing,false,'replaceChildren must not re-enter while removing a focused input');
    replacing=true;renderCount++;
    try{
      if(!triggered){triggered=true;app.fire(input,'change');}
      return replace(...nodes);
    }finally{replacing=false;}
  };
  input.focus();input.value='Long sample name with native blur change';
  assert.doesNotThrow(()=>app.fire(input,'change'));
  assert.equal(app.getProject().ports[1].name,input.value);
  assert.equal(renderCount,1);
  // A native duplicate delivered after the original callback also adds no edit.
  app.fire(input,'change');assert.equal(renderCount,1);
  app.click('undo');assert.equal(app.getProject().ports[1].name,originalName);
  assert.equal(app.$('undo').disabled,true,'one user edit must create exactly one undo entry');
  app.click('redo');assert.equal(app.getProject().ports[1].name,'Long sample name with native blur change');
});

test('numeric change reentry preserves the edited dose and clears the guard for later independent edits', () => {
  const app=createApp(),input=app.$('field-volumeUl'),fields=app.$('capacity-summary');
  const replace=fields.replaceChildren.bind(fields);let triggered=false;
  fields.replaceChildren=function(...nodes){
    if(!triggered){triggered=true;app.fire(input,'change');}
    return replace(...nodes);
  };
  app.change('field-volumeUl','125');
  assert.equal(app.getProject().steps[0].volumeUl,125);
  assert.match(app.$('capacity-summary').textContent,/145 \/ 250 µL/);
  app.change('field-flowUlMin','15');
  assert.equal(app.getProject().steps[0].flowUlMin,15);
  app.click('undo');assert.equal(app.getProject().steps[0].volumeUl,125);
  assert.equal(app.getProject().steps[0].flowUlMin,10);
  app.click('undo');assert.equal(app.getProject().steps[0].volumeUl,100);
});

test('blur commits preserve the pending pointer target when selecting another step', () => {
  const app=createApp(),original=app.getProject(),third=app.document.querySelectorAll('.clip-select')[2],input=app.$('field-volumeUl');
  // Pointer-down on the third card causes the dirty input to commit first.
  input.focus();input.value='125';app.fire(input,'change');
  assert.equal(app.document.querySelectorAll('.clip-select')[2],third,'the pending pointer-up target must stay attached');
  assert.equal(app.getProject().steps[0].volumeUl,125);
  third.click();
  assert.equal(app.getState().selectedId,original.steps[2].id);
  assert.equal(app.$('field-volumeUl').value,'100','the newly selected step keeps its own volume');
  app.click('undo');
  assert.deepEqual(app.getProject(),original);
  assert.equal(app.$('undo').disabled,true,'one dirty edit creates exactly one undo entry');
});

test('ordinary value commits keep adjacent inspector and port inputs attached', () => {
  const app=createApp(),volume=app.$('field-volumeUl'),flow=app.$('field-flowUlMin'),source=app.$('field-sourcePort');
  const port2=app.$('port-name-2'),port3=app.$('port-name-3'),card=app.document.querySelectorAll('.clip-select')[0];
  app.change('field-volumeUl','125');
  assert.equal(app.$('field-volumeUl'),volume);assert.equal(app.$('field-flowUlMin'),flow);
  flow.focus();assert.equal(app.document.activeElement,flow);
  app.change('port-name-2','Named sample');
  assert.equal(app.$('port-name-2'),port2);assert.equal(app.$('port-name-3'),port3);
  assert.equal(app.document.querySelectorAll('.clip-select')[0],card);
  assert.match(card.textContent,/P2 · Named sample/);
  assert.match(source.textContent,/P2 · Named sample/);
  port3.focus();assert.equal(app.document.activeElement,port3);
  app.change('field-flowUlMin','60');
  assert.equal(app.$('field-flowUlMin'),flow);assert.equal(app.$('field-sourcePort'),source);
  assert.equal(app.$('pulse-volume-field').hidden,true);
  assert.equal(app.$('step-low-flow-warning').hidden,true);
  app.change('field-flowUlMin','10');assert.equal(app.$('pulse-volume-field').hidden,false);
  app.change('port-role-4','chip');
  assert.equal(app.$('field-volumeUl'),volume);
  assert.equal(app.$('chip-destination-field').hidden,false);
  app.change('field-chipPort','4');
  assert.equal(app.getProject().steps[0].chipPort,4);
  assert.match(app.$('inspector-fields').textContent,/To P4 · Reagent 3/);
});

test('Undo rebuilds editable handlers against restored step and port objects', () => {
  const app=createApp(),oldVolume=app.$('field-volumeUl');
  app.change('field-volumeUl','125');app.click('undo');
  assert.notEqual(app.$('field-volumeUl'),oldVolume);
  app.change('field-volumeUl','130');assert.equal(app.getProject().steps[0].volumeUl,130);
  const oldPort=app.$('port-name-2');
  app.change('port-name-2','Before undo');app.click('undo');
  assert.notEqual(app.$('port-name-2'),oldPort);
  app.change('port-name-2','After undo');
  assert.equal(app.getProject().ports[1].name,'After undo');
  assert.match(app.$('clips').textContent,/After undo/);
});

test('import with the same step IDs replaces input bindings while retained card handlers select current data', async () => {
  const app=createApp(),previous=app.getProject(),oldVolume=app.$('field-volumeUl'),third=app.document.querySelectorAll('.clip-select')[2];
  const imported=Core.defaultProject();imported.steps.forEach((step,index)=>{step.id=previous.steps[index].id;});
  imported.name='Imported same IDs';imported.ports[1].name='Imported sample';imported.steps[0].volumeUl=110;
  const text=Core.serialize(imported);app.$('file-input').files=[{size:text.length,text:async()=>text}];
  const event=app.fire(app.$('file-input'),'change');await Promise.all(event.pending);
  assert.notEqual(app.$('field-volumeUl'),oldVolume);
  app.change('field-volumeUl','120');app.change('port-name-2','Updated imported sample');
  assert.equal(app.getProject().steps[0].volumeUl,120);
  assert.equal(app.getProject().ports[1].name,'Updated imported sample');
  assert.equal(app.document.querySelectorAll('.clip-select')[2],third);
  third.click();assert.equal(app.getState().selectedId,imported.steps[2].id);
  assert.equal(app.$('field-volumeUl').value,'100');
});
