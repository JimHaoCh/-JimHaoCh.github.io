'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createApp}=require('./dom_helper.cjs');
const Core=require('../web/core.js');
function preview(project=Core.defaultProject()){
  const app=createApp({storage:{'microwell-flow-project-v1':Core.serialize(project)}});
  app.document.querySelector('[data-tab="tools"]').click();
  app.click('tool-liquid');
  return app;
}
function line(app,id){
  return app.document.querySelector('.liquid-entry[data-port="'+id+'"]');
}
const common=app=>app.$('liquid-common').querySelector('.liquid-entry').dataset.source;
test('waste flushing keeps the previous chip source and switching alerts are per line',()=>{
  const app=preview();
  const before=app.getProject();
  app.change('liquid-step','-1');
  assert.equal(app.$('liquid-prev').disabled,true);
  assert.equal(common(app),'');
  assert.equal(line(app,1).dataset.source,'');
  app.click('liquid-next');
  assert.equal(common(app),'2');
  assert.equal(line(app,1).dataset.source,'2');
  assert.equal(line(app,2).dataset.source,'2');
  assert.equal(line(app,8).dataset.source,'');
  app.click('liquid-next');
  assert.equal(common(app),'7');
  assert.equal(line(app,8).dataset.source,'7');
  assert.equal(line(app,1).dataset.source,'2');
  assert.equal(line(app,1).dataset.current,'false');
  assert.match(app.$('liquid-notice').textContent,/Chip inlet lines are unchanged/);
  app.click('liquid-next');
  assert.equal(line(app,1).dataset.source,'3');
  assert.equal(app.$('liquid-next').disabled,true);
  assert.match(app.$('liquid-notice').textContent,/P1 .*P2 to P3/);
  app.click('lang-zh');
  assert.match(app.$('liquid-notice').textContent,/P1.*P2.*P3.*殘液/);
  app.click('liquid-prev');
  assert.equal(line(app,1).dataset.source,'2');
  assert.deepEqual(app.getProject(),before);
  assert.deepEqual(app.requests,[]);
});

test('custom outlets, conditioning, waits and manual checks track only this timeline',()=>{
  const project=Core.defaultProject();
  project.ports[3].role='chip';
  project.ports[4].role='waste';
  project.ports[5].role='unused';
  project.ports[2].name='<img src=x>';
  Object.assign(project.steps[2],{conditioningUl:4,conditioningCycles:3,chipPort:4,wastePort:5});
  project.steps.push({type:'wait',id:'wait',durationSec:8,label:'Wait'}, {type:'checkpoint',id:'manual',label:'Inspect'});
  const app=preview(project);
  app.change('liquid-step','2');
  assert.equal(line(app,1).dataset.source,'2');
  assert.equal(line(app,4).dataset.source,'3');
  assert.equal(line(app,5).dataset.source,'3');
  assert.equal(line(app,8).dataset.source,'7');
  assert.equal(line(app,6),null);
  assert.match(app.$('liquid-unused').textContent,/P6/);
  assert.match(app.$('liquid-route').textContent,/P3 → P5.*3.*P3 → P4/);
  assert.match(line(app,4).textContent,/<img src=x>/);
  assert.equal(app.$('liquid-map').querySelector('img'),null);
  for(const index of [3,4]){
    app.change('liquid-step',String(index));
    assert.equal(common(app),'3');
    assert.equal(line(app,5).dataset.current,'false');
    assert.equal(line(app,4).dataset.source,'3');
    assert.match(app.$('liquid-notice').textContent,/does not move liquid/);
  }
});

test('preview rejects unfinished timelines instead of retaining an old route',()=>{
  const app=preview();
  app.document.querySelector('[data-tab="protocol"]').click();
  app.click('new-project');
  app.document.querySelector('[data-tab="tools"]').click();
  app.click('tool-liquid');
  assert.equal(app.$('liquid-map').hidden,true);
  assert.equal(app.$('liquid-error').hidden,false);
  assert.equal(app.$('liquid-next').disabled,true);
});

test('live simulation advances history only at completed dispense boundaries and clears on stop',()=>{
  const app=createApp();
  app.$('simulation-speed').value='1';
  app.click('run-simulation');app.frame(50);
  const strip=app.$('liquid-monitor');
  assert.match(strip.textContent,/No completed transfer yet/);
  assert.match(strip.textContent,/P2 → P1/);
  app.frame(750);
  assert.equal(strip.querySelector('strong').textContent,'P2 → P1');
  assert.match(strip.textContent,/P7 → P8/);
  app.frame(82);
  assert.equal(strip.querySelector('strong').textContent,'P7 → P8');
  app.click('stop-simulation');
  assert.match(strip.textContent,/unknown/);
  assert.doesNotMatch(strip.textContent,/P7/);
});

test('priming history never implies chip movement and a later run starts unknown',()=>{
  const app=createApp();
  app.click('view-tubing');app.click('tube-prime-open');app.change('prime-total','510');
  app.$('simulation-speed').value='1';
  app.click('prime-simulate');app.frame(510);
  const strip=app.$('liquid-monitor');
  assert.match(strip.textContent,/P2 → P8/);
  assert.doesNotMatch(strip.textContent,/P1/);
  app.frame(520);app.click('run-simulation');
  assert.match(strip.textContent,/No completed transfer yet/);
  assert.doesNotMatch(strip.textContent,/P8/);
});

test('hardware strip uses confirmed transfers and run snapshot despite stale readbacks or draft edits',()=>{
  const app=createApp(),projectSnapshot=Core.defaultProject();
  const monitor=hardwareStatus=>app.context.MicrowellLiquids.monitor({mode:'hardware',hardwareStatus});
  const step=projectSnapshot.steps[2];
  step.sourcePort=5;
  step.conditioningCycles=1;
  const status={state:'running',projectSnapshot,stepId:step.id,phase:'conditioning',motionPort:8,valvePort:8,
      lastDispense:{stepId:projectSnapshot.steps[0].id,phase:'delivery',sourcePort:2,portId:1}};
  const strip=app.$('liquid-monitor');
  monitor({...status,phase:'select',motionPort:5});
  assert.doesNotMatch(strip.textContent,/P5 → P1/);
  monitor(status);
  assert.equal(strip.querySelector('strong').textContent,'P2 → P1');
  assert.match(strip.textContent,/P5 → P8/);
  monitor({...status,phase:'delivery',motionPort:1,
    lastDispense:{stepId:step.id,phase:'conditioning',sourcePort:5,portId:8}});
  assert.equal(strip.querySelector('strong').textContent,'P5 → P8');
  assert.match(strip.textContent,/P5 → P1/);
  for(const state of ['fault','unknown','stopping','stopped']){
    monitor({...status,state});
    assert.match(strip.textContent,/unknown/);
    assert.doesNotMatch(strip.textContent,/P[1-8]/);
  }
  monitor({state:'idle'});
  assert.equal(strip.hidden,true);
});
