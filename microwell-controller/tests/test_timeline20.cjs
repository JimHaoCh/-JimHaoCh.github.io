'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createApp} = require('./dom_helper.cjs');
const Core = require('../web/core.js');
const key = 'microwell-flow-project-v1';
function prepare(project = Core.defaultProject()){
  const app = createApp({storage:{[key]:JSON.stringify(project)}});
  app.document.querySelector('[data-tab=protocol]').click();
  app.$('overview-track').getBoundingClientRect = () => ({left:10,right:1010,width:1000,top:20,bottom:72});
  app.bars=()=>Array.from(app.$('overview-segments').children);
  app.drag=(button,type,x,y=40,id=2)=>app.fire(button,type,{pointerType:'touch',isPrimary:true,pointerId:id,
    button:0,clientX:x,clientY:y});
  return app;
}
test('timeline includes fill, conditioning, wash cycles, delivery and waits on one exact scale',()=>{
  const p=Core.defaultProject();
  Object.assign(p.steps[0],{conditioningUl:15,conditioningCycles:2});
  p.steps[1].cycles=3;
  p.steps.splice(1,0,{type:'checkpoint',label:'Verify inlet',id:'manual'},
    {type:'wait',label:'Observe',id:'wait',durationSec:0.25});
  const app=prepare(p);
  const total=Core.compile(p).totalSeconds;
  const bars=app.bars();
  assert.deepEqual(bars.map(n=>Number(n.dataset.seconds)),[810,0,0.25,300,780]);
  let cursor=0;
  for(const bar of bars){
    const seconds=Number(bar.dataset.seconds);
    assert.equal(Number(bar.dataset.start),cursor);
    assert.ok(Math.abs(parseFloat(bar.style.width)-100*seconds/total)<1e-8);
    assert.ok(Math.abs(parseFloat(bar.style.left)-100*cursor/total)<1e-8);
    cursor+=seconds;
  }
  assert.equal(cursor,total);
  assert.equal(bars[1].hidden,true);
  const shortcut=app.$('timeline-short').querySelector('[data-kind=checkpoint]');
  shortcut.click();
  assert.equal(app.getState().selectedId,'manual');
  assert.match(app.$('timeline-selection').textContent,/Until confirmed/);
  app.click('lang-zh');
  assert.match(app.$('timeline-selection').textContent,/等候人工確認/);
  app.$('timeline-short').querySelector('[data-kind=wait]').click();
  assert.match(app.$('timeline-selection').textContent,/0.25/);
  assert.match(app.$('timeline-selection').textContent,/13:30 – 13:30\.25/);
  assert.deepEqual(app.getProject(),p);
});
test('pointer insertion changes order only at release and undo restores the complete project',()=>{
  const app=prepare(),p=app.getProject(),first=app.bars()[0];
  app.drag(first,'pointerdown',150);
  app.drag(first,'pointermove',930);
  assert.equal(app.$('timeline-insertion').hidden,false);
  assert.equal(app.$('timeline-insertion').style.left,'100%');
  assert.deepEqual(app.getProject(),p);
  app.drag(first,'pointerup',930);
  assert.equal(app.$('timeline-insertion').hidden,true);
  assert.deepEqual(app.getProject(),{...p,steps:[p.steps[1],p.steps[2],p.steps[0]]});
  assert.equal(app.getState().selectedId,p.steps[0].id);
  assert.equal(app.$('field-volumeUl').value,'100');
  app.click('undo');
  assert.deepEqual(app.getProject(),p);
  assert.equal(app.$('undo').disabled,true);
  assert.deepEqual(app.requests,[]);
});
test('cancelled gestures, wrong pointer, returning to the source and off-axis releases are no-ops',()=>{
  const app=prepare(),p=app.getProject(),last=app.bars()[2];
  for(const action of ['escape','pointercancel','lostpointercapture','off-track','return']){
    app.drag(last,'pointerdown',930);
    app.drag(last,'pointermove',40);
    assert.equal(app.$('timeline-insertion').hidden,false);
    app.drag(last,'pointerup',40,40,99);
    assert.deepEqual(app.getProject(),p);
    if(action==='escape')app.fire(app.document,'keydown',{key:'Escape',target:last});
    else if(action==='off-track')app.drag(last,'pointerup',40,170);
    else if(action==='return')app.drag(last,'pointerup',900);
    else app.drag(last,action,40);
    app.drag(last,'pointerup',40);
    assert.equal(app.$('timeline-insertion').hidden,true);
    assert.deepEqual(app.getProject(),p);
    assert.equal(app.$('undo').disabled,true);
  }
});
test('keyboard reordering follows the focused ID and does not change a running simulation',()=>{
  const app=prepare(),p=app.getProject(),bar=app.bars()[1];
  const earlier=()=>app.fire(bar,'keydown',{altKey:true,key:'ArrowLeft'});
  const later=()=>app.fire(bar,'keydown',{altKey:true,key:'ArrowRight'});
  earlier();
  assert.deepEqual(app.getProject().steps,[p.steps[1],p.steps[0],p.steps[2]]);
  assert.equal(app.document.activeElement,bar);
  earlier();
  app.click('undo');
  assert.deepEqual(app.getProject(),p);
  app.click('run-simulation');
  app.document.querySelector('[data-tab=protocol]').click();
  assert.equal(app.getState().locked,true);
  later();
  app.drag(bar,'pointerdown',500);
  app.drag(bar,'pointerup',980);
  assert.deepEqual(app.getProject(),p);
  assert.equal(app.$('timeline-insertion').hidden,true);
  assert.deepEqual(app.getRecord().projectSnapshot.steps,p.steps);
});
test('zero-time steps are independently selectable without fabricating duration or moving the playhead',()=>{
  const p=Core.defaultProject();
  p.steps=[{id:'gate1',type:'checkpoint',label:'First'},
    {id:'gate2',type:'checkpoint',label:'Second'},
    {id:'zero',type:'wait',durationSec:0,label:'Zero seconds'}];
  const app=prepare(p);
  assert.equal(app.$('overview-track').hidden,true);
  assert.equal(app.$('timeline-short').hidden,false);
  const second=app.$('timeline-short').children[1];
  second.click();
  assert.equal(app.getState().selectedId,'gate2');
  app.fire(second,'keydown',{altKey:true,key:'ArrowLeft'});
  assert.equal(app.getProject().steps[0].id,'gate2');
  assert.ok(app.bars().every(b=>b.style.width==='0%'));
  assert.equal(app.$('playhead').hidden,true);
});
test('invalid timing clears old segments and valid input restores them',()=>{
  const app=prepare();
  app.change('field-flowUlMin','');
  assert.equal(app.$('overview-track').hidden,true);
  assert.equal(app.bars().length,0);
  assert.equal(app.$('timeline-short').children.length,0);
  app.change('field-flowUlMin','120');
  assert.equal(app.bars()[0].dataset.seconds,'120');
  assert.equal(app.$('overview-track').hidden,false);
});
