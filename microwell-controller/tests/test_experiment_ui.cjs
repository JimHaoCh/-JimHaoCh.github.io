'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createApp}=require('./dom_helper.cjs');
const Core=require('../web/core.js');
const key='microwell-flow-project-v1';

test('new experiment retains setup and steps, resets chip, supports undo and locks while running',()=>{
  const app=createApp();
  assert.match(app.$('experiment-id').value,/^EXP-\d{8}-[A-Z0-9]{8}$/);
  app.change('experiment-id','Batch-A');
  app.change('experiment-chipId','A-1');
  app.change('experiment-operator','User 1');
  app.change('experiment-notes','new tubing');
  const before=app.getProject();
  app.click('new-experiment');
  const after=app.getProject();
  assert.notEqual(after.experiment.id,before.experiment.id);
  assert.deepEqual(after.experiment,{id:after.experiment.id,chipId:'',operator:'User 1',notes:''});
  assert.deepEqual({...after,experiment:before.experiment},before);
  app.click('undo');
  assert.deepEqual(app.getProject(),before);
  app.change('experiment-id','   ');
  assert.equal(app.$('experiment-id').value,'Batch-A');
  app.click('run-simulation');
  assert.ok(app.$('new-experiment').disabled&&app.$('experiment-chipId').disabled);
  assert.match(app.$('run-experiment').textContent,/Batch-A.*A-1/);
  app.click('stop-simulation');
  app.click('new-experiment');
  assert.deepEqual(app.getRecord().projectSnapshot.experiment,before.experiment);
});

test('P8 priming and subsequent infusion share an experiment, have separate immutable run IDs',()=>{
  const app=createApp();
  app.change('experiment-chipId','Chip 5');
  app.click('view-tubing');
  app.click('tube-prime-open');
  app.change('prime-total','80');
  app.click('prime-simulate');app.frame(600);
  const prime=app.getRecord();
  assert.equal(prime.formalVolumeUl,0);
  app.click('run-simulation');app.frame(600);
  const result=app.getRecord();
  assert.notEqual(result.id,prime.id);
  assert.deepEqual(result.projectSnapshot.experiment,prime.projectSnapshot.experiment);
  assert.equal(prime.projectSnapshot.experiment.chipId,'Chip 5');
  assert.equal(result.formalVolumeUl,200);
  assert.equal(prime.projectSnapshot.steps[0].type,'prime');
  const restored=createApp({storage:Object.fromEntries(app.storage)});
  assert.deepEqual(restored.getProject().experiment,result.projectSnapshot.experiment);
});

test('chip review remembers last source through waste and checkpoint, estimates only outlet and never changes dose',()=>{
  const p=Core.defaultProject();
  p.hardware.tubing={innerDiameterMm:0.8,commonCm:5,portsCm:{1:20,2:3,3:4}};
  p.steps[2].transitionUl=0;
  p.steps.splice(1,0,{type:'checkpoint',label:'Inspect',id:'gate'});
  const app=createApp({storage:{[key]:Core.serialize(p)}});
  app.click('review-run');
  assert.match(app.$('route-notes').textContent,/Neither clears.*P1 changes from P2 to P3.*100.531.*Zero displacement/);
  app.click('lang-zh');
  assert.match(app.$('route-notes').textContent,/晶片入口管.*P2.*P3.*100.531.*置換量為零/);
  assert.deepEqual(app.getProject().steps,p.steps);
  assert.equal(app.requests.length,0);
});

test('flow check template pauses before wash, preserves the operator’s ID and requires a new click to continue',()=>{
  const app=createApp();
  const exp=app.getProject().experiment;
  app.click('open-templates');app.change('template-select','flowcheck');app.click('template-apply');
  assert.deepEqual(app.getProject().steps.map(s=>s.type),['infuse','checkpoint','wash','infuse']);
  app.click('run-simulation');app.frame(2400);
  assert.equal(app.$('sim-checkpoint').hidden,false);
  assert.deepEqual(app.getRecord().projectSnapshot.experiment,exp);
  app.click('sim-confirm-checkpoint');app.frame(2400);
  assert.equal(app.getRecord().status,'completed');
  assert.equal(app.getRecord().formalVolumeUl,200);
});
