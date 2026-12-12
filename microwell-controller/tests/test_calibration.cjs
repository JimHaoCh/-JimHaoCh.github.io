'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createApp}=require('./dom_helper.cjs');
const Core=require('../web/core.js');
const Calibration=require('../web/calibration.js');
const key='microwell-flow-project-v1';
const tab=(app,name)=>app.document.querySelector('[data-tab="'+name+'"]').click();
const tool=(app,name='dead')=>{tab(app,'tools');app.click('tool-'+name);};
function displacement(app,first='15.5',stable='28.2'){
  app.change('cal-first',first);app.change('cal-stable',stable);app.click('cal-save');
}
function volume(app,qty,seconds='60'){
  app.change('rate-seconds',seconds);app.change('rate-volume',qty);app.click('rate-save');
}
function copy(item){return JSON.parse(JSON.stringify(item));}

test('legacy protocols have no calibration data and malformed records cannot be activated',()=>{
  const p=Core.defaultProject();
  assert.ok(!('calibration' in Core.parse(Core.serialize(p))));
  const at=new Date().toISOString();
  const base={id:'r',at,experimentId:'EXP-018',chipId:'',stepId:p.steps[0].id,key:'a',notes:'',sourcePort:2,chipPort:1,flowUlMin:10};
  const dead={...base,firstUl:0,stableUl:12.5};
  const flow={...base,id:'r2',seconds:30,massMg:5,density:0.5,volumeUl:10};
  p.calibration={dead:[dead],flow:[flow]};
  assert.ok(Calibration.valid(p.calibration));
  assert.deepEqual(Core.parse(Core.serialize(p)),p);
  for(const changes of [{firstUl:-0.2},{stableUl:0},{firstUl:16},{stableUl:'10'},
    {at:'yesterday'},{sourcePort:1},{chipPort:9},{flowUlMin:0},{notes:'a'.repeat(241)},
    {id:'r2'},{id:'\udc00'},{stepId:''},{key:''},{chipId:8},{experimentId:''},{apply:true}]){
    const q=copy(p);
    Object.assign(q.calibration.dead[0],changes);
    assert.throws(()=>Core.parse(JSON.stringify(q)));
  }
  for(const changes of [{massMg:null},{density:0},{seconds:0},{volumeUl:11},{seconds:1e-323}]){
    const q=copy(p);
    Object.assign(q.calibration.flow[0],changes);
    assert.throws(()=>Core.serialize(q));
  }
  for(const value of [null,[],{}, {dead:[],flow:null},{dead:[{}],flow:[]},
    {dead:[...Array(101)].map((_,i)=>({...dead,id:String(i)})),flow:[]}]){
    assert.equal(Calibration.valid(value),false);
  }
});

test('only explicit application changes the chosen displacement, without changing the dose or other steps',()=>{
  const app=createApp(), before=app.getProject();
  tool(app);
  assert.equal(app.$('cal-draw').textContent,'—');
  app.change('cal-step',before.steps[2].id);
  displacement(app);
  assert.deepEqual(app.getProject().steps,before.steps);
  assert.equal(app.$('cal-preview').hidden,false);
  const saved=app.getProject();
  assert.equal(saved.calibration.dead[0].stableUl,28.2);
  assert.equal(saved.calibration.dead[0].stepId,before.steps[2].id);
  assert.match(app.$('cal-change').textContent,/20 µL.*29 µL/);
  app.click('cal-apply');
  const expected=copy(before.steps);expected[2].transitionUl=29;
  assert.deepEqual(app.getProject().steps,expected);
  assert.equal(app.$('cal-apply').disabled,true);
  assert.equal(Core.compile(app.getProject()).totalDoseUl,200);
  app.click('tools-undo');
  assert.deepEqual(app.getProject(),saved);
  app.click('tools-redo');
  assert.deepEqual(app.getProject().steps,expected);
  assert.equal(app.requests.length,0);
});

test('displacement boundaries, missing geometry and manual record selection preserve stroke limits',()=>{
  const app=createApp();
  tool(app);
  for(const [first,stable] of [['',''],['-1','25'],['0','0'],['26','24'],['0',''],['','3']]){
    displacement(app,first,stable);
    assert.equal(app.getProject().calibration,undefined);
  }
  displacement(app,'0','150');
  const first=app.getProject().calibration.dead[0];
  assert.equal(app.$('cal-apply').disabled,false);
  displacement(app,'12','150.001');
  assert.equal(app.$('cal-apply').disabled,true);
  assert.match(app.$('cal-capacity').textContent,/251 µL.*250 µL/);
  app.click('cal-apply');
  assert.equal(app.getProject().steps[0].transitionUl,20);
  app.change('cal-record',first.id);
  app.click('cal-apply');
  assert.equal(app.getProject().steps[0].transitionUl,150);
  app.click('cal-delete');
  assert.equal(app.getProject().steps[0].transitionUl,150);
  assert.equal(app.getProject().calibration.dead.length,1);
});

test('tubing, device and protocol changes invalidate measurements without deleting them',()=>{
  const app=createApp();
  tab(app,'tubing');
  app.change('tube-source','10');app.change('tube-common','5');app.change('tube-outlet','15');
  tool(app);displacement(app);
  assert.match(app.$('cal-draw').textContent,/75\.398/);
  assert.match(app.$('cal-delivery').textContent,/100\.531/);
  tool(app,'rate');volume(app,'10');
  const saved=app.getProject();
  const changed=[
    p=>{p.hardware.tubing.innerDiameterMm=0.5;},
    p=>{p.hardware.tubing.commonCm=4;},
    p=>{p.hardware.tubing.portsCm[2]=11;},
    p=>{p.hardware.tubing.portsCm[1]=20;},
    p=>{p.hardware.pump.port='COM8';},
    p=>{p.steps[0].flowUlMin=20;},
    p=>{p.steps[0].pulseVolumeUl=2;},
    p=>{p.ports[1].name='Replacement';}
  ];
  for(const change of changed){
    const updated=copy(saved);change(updated);
    const next=createApp({storage:{[key]:Core.serialize(updated)}});
    tool(next);
    assert.equal(next.$('cal-apply').disabled,true,String(change));
    assert.match(next.$('cal-state').textContent,/Setup changed/);
    assert.equal(next.getProject().calibration.dead.length,1);
    tool(next,'rate');
    assert.equal(next.$('rate-mean').textContent,'—');
    assert.match(next.$('rate-state').textContent,/Setup changed/);
  }
});

test('timed volume and net mass require positive inputs, sample CV uses n−1, flow settings remain unchanged',()=>{
  const app=createApp();tool(app,'rate');
  const before=app.getProject();
  for(const [qty,time] of [['5','0'],['-5','30'],['5',''],['0','1']])volume(app,qty,time);
  assert.equal(app.getProject().calibration,undefined);
  volume(app,'4','30');
  assert.equal(app.$('rate-mean').textContent,'8');
  assert.equal(app.$('rate-error').textContent,'-20%');
  assert.equal(app.$('rate-cv').textContent,'—');
  app.change('rate-source','mass');
  assert.equal(app.$('rate-mass-group').hidden,false);
  app.change('rate-seconds','60');app.change('rate-mass','10.8');
  assert.equal(app.$('rate-save').disabled,true);
  app.change('rate-density','0');
  assert.equal(app.$('rate-save').disabled,true);
  app.change('rate-density','0.9');app.click('rate-save');
  assert.equal(app.$('rate-mean').textContent,'10');
  assert.equal(app.$('rate-error').textContent,'0%');
  assert.equal(app.$('rate-cv').textContent,'28.284%');
  assert.deepEqual(app.getProject().steps,before.steps);
  const saved=app.getProject().calibration.flow;
  assert.equal(saved[1].massMg,10.8);assert.equal(saved[1].density,0.9);
  assert.equal(saved[1].volumeUl,12);
  const restored=createApp({storage:Object.fromEntries(app.storage)});
  tool(restored,'rate');
  assert.equal(restored.$('rate-mean').textContent,'10');
  restored.change('rate-step',before.steps[2].id);
  assert.equal(restored.$('rate-mean').textContent,'—');
  restored.change('rate-step',before.steps[0].id);
  restored.click('rate-delete');
  assert.equal(restored.$('rate-mean').textContent,'8');
  assert.equal(app.requests.length,0);
});

test('calibration fields, user text and CSV stay safe under language changes and simulation locks',async()=>{
  const app=createApp();tool(app);
  app.change('cal-notes',' =example, "測試" <img src=x>');
  app.change('cal-first','3.5');app.click('lang-zh');
  assert.equal(app.$('cal-first').value,'3.5');
  app.change('cal-stable','12.4');app.click('cal-save');
  assert.match(app.$('cal-state').textContent,/設定相符/);
  assert.match(app.$('cal-comment').textContent,/<img src=x>/);
  assert.equal(app.document.querySelectorAll('img').length,0);
  app.click('cal-export');
  const entry=app.document.downloads.at(-1);
  const content=await app.blobs.get(entry.href).text();
  assert.match(content,/"'=example, ""測試""/);
  assert.match(content,/"3.5","12.4","13"/);
  const before=app.getProject();
  tab(app,'protocol');app.click('run-simulation');tool(app);
  for(const id of ['cal-first','cal-step','cal-apply','cal-delete','rate-save'])assert.equal(app.$(id).disabled,true,id);
  app.click('cal-apply');app.click('cal-delete');
  assert.deepEqual(app.getProject(),before);
  app.click('stop-simulation');
  assert.equal(app.requests.length,0);
});

test('new experiments retain the recorded experiment and chip IDs in both calibration histories',async()=>{
  const app=createApp();
  app.change('experiment-id','EXP-SETUP');app.change('experiment-chipId','A05');
  tool(app);displacement(app);tool(app,'rate');volume(app,8);
  app.change('rate-volume','15');
  tab(app,'protocol');app.click('new-experiment');
  assert.notEqual(app.getProject().experiment.id,'EXP-SETUP');
  for(const [prefix,kind] of [['cal','dead'],['rate','flow']]){
    tool(app,prefix==='cal'?'dead':'rate');
    assert.equal(app.$('rate-volume').value,'');
    const row=app.getProject().calibration[kind][0];
    assert.equal(row.experimentId,'EXP-SETUP');
    assert.equal(row.chipId,'A05');
    assert.match(app.$(prefix+'-record').textContent,/\d{4}-\d{2}-\d{2} \d{2}:\d{2}.*EXP-SETUP.*A05/);
    assert.match(app.$(prefix+'-comment').textContent,/EXP-SETUP.*A05/);
    app.click(prefix+'-export');
    const entry=app.document.downloads.at(-1);
    assert.match(await app.blobs.get(entry.href).text(),/"EXP-SETUP","A05"/);
  }
});
