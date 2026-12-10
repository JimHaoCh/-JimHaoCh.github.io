'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const {createApp} = require('./dom_helper.cjs');
const draftKey = 'microwell-flow-project-v1';
const languageKey = 'microwell-ui-language';

test('first launch, persistence, operator names and uncommitted control buffers', () => {
  const app=createApp({defaultLanguage:true});
  assert.equal(app.document.querySelector('html').getAttribute('lang'),'zh-TW');
  assert.equal(app.$('review-run').textContent,'實機執行前核對');
  const project=Core.defaultProject();
  project.name='Hardware';project.ports[1].name='Wait';project.steps[0].id='old-step';
  delete project.steps[0].pulseVolumeUl;
  const old=createApp({defaultLanguage:true,storage:{[draftKey]:JSON.stringify(project)}});
  const control=old.$('port-name-2');
  control.focus();control.value='尚未提交 / Wait';
  const before=old.getProject(),selection=old.getState().selectedId;
  old.click('lang-en');
  assert.equal(old.$('port-name-2'),control);
  assert.equal(control.value,'尚未提交 / Wait');assert.equal(old.document.activeElement,control);
  assert.equal(old.getState().selectedId,selection);assert.deepEqual(old.getProject(),before);
  assert.equal(old.storage.get(draftKey),JSON.stringify(project));
  assert.equal(old.storage.get(languageKey),'en');assert.equal(old.requests.length,0);
  old.click('lang-zh');old.click('review-run');
  assert.equal(old.$('review-summary').children[0].textContent,'Hardware');
  assert.equal(old.$('supply-rows').children[0].children[1].textContent,'Wait');
  assert.equal(old.$('project-name').value,'Hardware');
  const restored=createApp({defaultLanguage:true,storage:Object.fromEntries(old.storage)});
  assert.equal(restored.document.querySelector('html').getAttribute('lang'),'zh-TW');
  assert.deepEqual(restored.getProject(),before);
});

test('driver limits distinguish model settings from individual hardware registers', async () => {
  const app=createApp({protocol:'http:',defaultLanguage:true});await app.ready;
  for(const [rate,supported] of [[1,true],[10,true],[59.9,true],[60,true],[61,false],[90,false],[120,true],[180,false]]){
    app.change('field-flowUlMin',String(rate));
    const result=app.context.MicrowellCore.validate(app.context.MicrowellUI.getProject());
    assert.equal(result.errors.length,0);
    assert.equal(app.$('run-hardware').disabled,!supported,'rate '+rate);
    assert.equal(app.$('step-low-flow-warning').hidden,rate>=60);
    if(!supported)assert.match(app.$('hint-flowUlMin').textContent,/60.*120/);
  }
  app.click('review-run');
  assert.equal(app.$('run-hardware').disabled,true);assert.match(app.$('review-hardware-limits').textContent,/第 1 步/);
  app.click('lang-en');assert.match(app.$('review-hardware-limits').textContent,/Step 1/);
  app.click('review-back');app.change('field-flowUlMin','120');app.change('field-volumeUl','100.5');app.change('field-transitionUl','19.5');
  const issues=Core.hardwareStepIssues(app.getProject().steps[0]);
  assert.deepEqual(issues.map(x=>x.field),['volumeUl','transitionUl']);
  assert.equal(app.$('run-simulation').disabled,false);assert.equal(app.$('run-hardware').disabled,true);
  assert.deepEqual(app.requests.map(r=>r[0]),['/api/run-status']);
});

test('draw and direct waste use actual port assignments including conditioning and repeat washes', () => {
  const project=Core.defaultProject();
  project.ports[3].role='waste';project.ports[3].name='實驗廢液 A';
  Object.assign(project.steps[0],{conditioningCycles:2,conditioningUl:5,wastePort:4});
  project.steps[1].cycles=2;
  const app=createApp({defaultLanguage:true,storage:{[draftKey]:JSON.stringify(project)}});
  app.click('review-run');
  const rows=app.$('supply-rows').children.map(row=>row.children.map(cell=>cell.textContent));
  assert.deepEqual(rows,[['P2','Reagent 1','130 µL','—'],['P3','Reagent 2','120 µL','—'],
    ['P4','實驗廢液 A','—','10 µL'],['P7','Wash buffer','200 µL','—'],['P8','Waste','—','200 µL']]);
  app.click('lang-en');assert.deepEqual(rows,app.$('supply-rows').children.map(row=>row.children.map(cell=>cell.textContent)));
});

test('live switching preserves simulation state, snapshots, events and cross-page stop', () => {
  const app=createApp({defaultLanguage:true});
  app.click('run-simulation');app.frame(1.05);
  const record=app.getRecord(),before=app.getState();
  app.click('lang-en');
  assert.equal(app.getState().running,true);assert.deepEqual(app.getState(),before);assert.deepEqual(app.getRecord(),record);
  assert.match(app.$('log-list').textContent,/Aspirate/);
  app.document.querySelector('[data-tab="setup"]').click();app.click('lang-zh');
  assert.equal(app.$('stop-simulation').hidden,false);assert.equal(app.$('stop-simulation').textContent,'停止模擬');
  app.click('stop-simulation');assert.equal(app.getRecord().status,'interrupted');assert.equal(app.requests.length,0);
});

test('unconfirmed hardware status survives changing workspace and language without an extra request', async () => {
  const app=createApp({defaultLanguage:true,protocol:'http:',initialHardwareStatus:{
    state:'stopped',runId:'fixture',stopAcknowledged:true,physicalStopConfirmed:false,events:[]}});
  await app.ready;
  for(const tab of ['setup','protocol','run']){
    app.document.querySelector('[data-tab="'+tab+'"]').click();
    app.click('lang-en');assert.match(app.$('global-run-alert').textContent,/STOP acknowledged.*Physical stop is unconfirmed/);
    app.click('lang-zh');assert.match(app.$('global-run-alert').textContent,/STOP 指令已獲回覆.*實體停止待確認/);
  }
  assert.equal(app.$('hardware-active-port').textContent,'回讀待確認');
  assert.deepEqual(app.requests.map(r=>r[0]),['/api/run-status']);
});
