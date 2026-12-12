'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const { createApp } = require('./dom_helper.cjs');

test('modeled arrows follow pump direction, pulse gaps, waiting, pause and interruption', () => {
  const app = createApp();
  const project = Core.defaultProject();
  project.steps.push({type:'wait',id:'wait-1',durationSec:3,label:'Hold'});
  const compiled = Core.compile(project);
  const run = {compiled,running:true,paused:false,index:0,elapsedAction:0,piston:0,valve:null};
  const lastRecord = {status:'running',projectSnapshot:compiled.projectSnapshot};
  const render = () => app.context.MicrowellFlowMap.render({mode:'simulation',run,lastRecord});
  const map = app.$('flow-map');
  assert.equal(map.hidden,true);
  render();
  assert.equal(map.dataset.motion,'select');
  assert.match(app.$('flow-endpoint').textContent,/Target · P2/);
  Object.assign(run,{index:1,elapsedAction:1,valve:2,piston:2});
  render();
  assert.equal(map.dataset.motion,'aspirate');
  assert.match(app.$('flow-pump-label').textContent,/2 µL/);
  const endpoint = app.$('flow-endpoint').firstChild;
  run.piston=3; render();
  assert.equal(app.$('flow-endpoint').firstChild,endpoint);
  assert.match(app.$('flow-pump-label').textContent,/3 µL/);
  Object.assign(run,{index:3,valve:1,piston:120,elapsedAction:0.5});
  render();
  assert.equal(map.dataset.motion,'dispense');
  assert.equal(app.$('flow-device').getAttribute('href'),'#tube-chip-icon');
  run.elapsedAction=1.1; render();
  assert.equal(map.dataset.motion,'pulse_off');
  Object.assign(run,{index:compiled.actions.length-1,elapsedAction:0,valve:1,piston:0});
  render();
  assert.equal(map.dataset.motion,'wait');
  run.paused=true; run.running=false; render();
  assert.equal(map.dataset.motion,'paused');
  run.paused=false; lastRecord.status='interrupted'; render();
  assert.equal(map.dataset.motion,'interrupted');
  app.context.MicrowellFlowMap.render({mode:'simulation',run:null,lastRecord});
  assert.equal(map.hidden,true);
  assert.equal(app.requests.length,0);
});

test('priming simulation follows the final partial stroke without a false air-clear or delivery claim', () => {
  const app = createApp();
  const compiled = Core.compilePrime(Core.defaultProject(), {
    id:'prime-1',type:'prime',sourcePort:7,wastePort:8,volumeUl:503,strokeUl:230,flowUlMin:120
  });
  const run = {compiled,running:true,paused:false,index:9,elapsedAction:1,piston:2,valve:7};
  const lastRecord = {status:'running',projectSnapshot:compiled.projectSnapshot};
  const render = () => app.context.MicrowellFlowMap.render({mode:'simulation',run,lastRecord});
  render();
  assert.match(app.$('flow-prime').textContent,/3\/3.*43 µL/);
  assert.match(app.$('flow-endpoint').textContent,/P7/);
  Object.assign(run,{index:11,piston:41,valve:8});
  render();
  assert.equal(app.$('flow-map').dataset.motion,'dispense');
  assert.match(app.$('flow-endpoint').textContent,/P8/);
  Object.assign(run,{index:12,piston:0,running:false});
  lastRecord.status='completed'; render();
  assert.equal(app.$('flow-map').dataset.motion,'completed');
  assert.equal(app.$('flow-activity').textContent,'Simulation completed');
  assert.equal(app.$('flow-prime').hidden,true);
  assert.equal(app.requests.length,0);
});

test('hardware map uses reported valve, separate commanded destination and no motion on faults or gaps', () => {
  const app = createApp();
  const snapshot = Core.defaultProject();
  snapshot.steps=[{type:'prime',sourcePort:2,wastePort:8,volumeUl:350,strokeUl:250}];
  snapshot.ports[1].name = 'Buffer <img>';
  const data = {state:'running',phase:'prime',primeIndex:2,primeCount:2,primeStrokeUl:100,
    motion:'aspirate',motionPort:2,valvePort:2,pumpPositionUl:100,projectSnapshot:snapshot};
  const render = () => app.context.MicrowellFlowMap.render({mode:'hardware',hardwareStatus:data});
  const map = app.$('flow-map');
  render();
  assert.equal(map.dataset.motion,'aspirate');
  assert.equal(app.$('flow-endpoint').textContent,'P2 · Buffer <img>');
  assert.equal(app.document.querySelectorAll('img').length,0);
  assert.match(app.$('flow-prime').textContent,/2\/2.*100 µL/);
  Object.assign(data,{motion:'select',motionPort:8});
  render();
  assert.equal(map.dataset.motion,'select');
  assert.match(app.$('flow-endpoint').textContent,/Target · P8/);
  assert.match(app.$('flow-valve-label').textContent,/Readback · P2/);
  assert.equal(app.$('flow-rotor').getAttribute('visibility'),'hidden');
  data.motion='dispense'; render();
  assert.equal(map.dataset.motion,'mismatch');
  data.valvePort=null; render();
  assert.equal(map.dataset.motion,'unconfirmed');
  data.valvePort=8; render();
  assert.equal(map.dataset.motion,'dispense');
  assert.equal(app.$('flow-device').getAttribute('href'),'#tube-waste-icon');
  assert.equal(app.$('flow-rotor').getAttribute('visibility'),'visible');
  app.click('lang-zh');
  assert.match(app.$('flow-activity').textContent,/排液/);
  assert.match(app.$('flow-prime').textContent,/分段排氣/);
  for(const phase of ['wait','pulse_off']) {
    data.phase=phase; render();
    assert.equal(map.dataset.motion,phase);
  }
  data.phase='prime';
  for(const state of ['fault','stopping','stopped','unknown']) {
    data.state=state; render();
    assert.equal(map.dataset.motion,state);
    assert.doesNotMatch(app.$('flow-valve-label').textContent,/P8/);
    assert.doesNotMatch(app.$('flow-pump-label').textContent,/100/);
    assert.equal(app.$('flow-prime').hidden,true);
  }
  data.state='completed'; render();
  assert.equal(map.dataset.motion,'completed');
  assert.match(app.$('flow-activity').textContent,/手動/);
  data.state='idle'; render();
  assert.equal(map.hidden,true);
  assert.equal(app.requests.length,0);
});
