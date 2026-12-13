'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const Core=require('../web/core.js');
const {createApp}=require('./dom_helper.cjs');
const key='microwell-tube-profiles-v1';
const draft='microwell-flow-project-v1';
const mixed=()=>({innerDiameterMm:0.8,portsCm:{2:10,1:15,4:0,7:2,8:4},commonCm:5,
  commonDiameterMm:0.5,portsDiameterMm:{1:0.3,7:0.5}});
const uniform=()=>({innerDiameterMm:0.8,portsCm:{1:15,2:10,4:10},commonCm:5});
const selected=(app,name)=>app.document.querySelector('[data-tab="'+name+'"]').click();
function open(profiles=[],t=mixed(),options={}){
  const p=Core.defaultProject();
  p.hardware.tubing=t;
  const a=createApp({storage:{[draft]:Core.serialize(p),[key]:JSON.stringify(profiles)},...options});
  selected(a,'tubing');
  a.click('tube-tab-profiles');
  return a;
}
function save(a,name){
  a.change('profile-name',name);
  a.click('profile-save');
}
const profile=()=>({name:'Uniform',tubing:uniform()});
const cols=(app,k)=>app.$('profile-rows').children[k].children.slice(1).map(cell=>cell.textContent);

test('named profiles persist only geometry, keep user text literal and reject duplicate names',()=>{
  const a=open();
  const before=a.getProject();
  assert.equal(a.$('profile-select').disabled,true);
  assert.deepEqual(cols(a,5),['70.69','—','—']);
  save(a,'  Bench 1 ');
  assert.equal(a.$('profile-select').value,'Bench 1');
  assert.equal(a.$('profile-apply').disabled,true);
  save(a,'ＢＥＮＣＨ 1');
  assert.match(a.$('profile-status').textContent,/unique/);
  save(a,' ');
  save(a,'x'.repeat(65));
  assert.deepEqual(JSON.parse(a.storage.get(key)),[{name:'Bench 1',tubing:mixed()}]);
  save(a,'<img> 測試');
  assert.equal(a.$('profile-select').children[1].textContent,'<img> 測試');
  a.click('lang-zh');
  assert.equal(a.$('profile-select').value,'<img> 測試');
  assert.match(a.$('profile-route').textContent,/路徑比較/);
  assert.match(a.$('profile-comparison').textContent,/目前配置/);
  assert.doesNotMatch(a.$('profile-comparison').textContent,/目前液量/);
  a.click('lang-en');
  assert.deepEqual(a.getProject(),before);
  const fresh=open([],mixed(),{storage:Object.fromEntries(a.storage)});
  assert.equal(fresh.$('profile-select').children.length,2);
  assert.equal(a.requests.length,0);
});
test('comparison tracks current route, unknowns, true zero and differences before rounding',()=>{
  const a=open([profile()]);
  assert.match(a.$('profile-route').textContent,/P2 → P1/);
  assert.deepEqual(cols(a,0),['50.27','50.27','0.00']);
  assert.deepEqual(cols(a,1),['9.82','25.13','+15.32']);
  assert.deepEqual(cols(a,2),['10.60','75.40','+64.80']);
  assert.deepEqual(cols(a,3),['60.08','75.40','+15.32']);
  assert.deepEqual(cols(a,4),['20.42','100.53','+80.11']);
  assert.deepEqual(cols(a,5),['70.69','150.80','+80.11']);
  assert.match(a.$('profile-dimensions').textContent,/P4.*0 cm/);
  a.click('tube-tab-route');
  a.change('tube-route','7');
  a.click('tube-tab-profiles');
  assert.match(a.$('profile-route').textContent,/P7 → P8/);
  assert.deepEqual(cols(a,0),['3.93','—','—']);
  assert.deepEqual(cols(a,5),['33.85','—','—']);
  a.click('tube-tab-route');
  a.change('tube-route','4');a.click('tube-tab-profiles');
  assert.deepEqual(cols(a,0),['0.00','50.27','+50.27']);
  assert.deepEqual(a.getProject().hardware.tubing,mixed());
});
test('apply needs explicit confirmation, affects all tubing only and can be undone in one operation',()=>{
  const a=open([profile(),{name:'Test',tubing:mixed()}]);
  const before=a.getProject();
  a.click('profile-apply');
  assert.equal(a.$('profile-prompt').hidden,false);
  assert.deepEqual(a.getProject(),before);
  a.click('profile-cancel');a.click('profile-confirm');
  assert.deepEqual(a.getProject(),before);
  a.click('profile-apply');
  a.change('profile-select','Test');
  assert.equal(a.$('profile-prompt').hidden,true);
  a.change('profile-select','Uniform');
  a.click('profile-apply');a.click('profile-confirm');
  const after={...before,hardware:{...before.hardware,tubing:uniform()}};
  assert.deepEqual(a.getProject(),after);
  assert.equal(JSON.parse(a.storage.get(draft)).version,1);
  assert.deepEqual(cols(a,5),['150.80','150.80','0.00']);
  assert.equal(a.$('profile-apply').disabled,true);
  a.click('tube-undo');
  assert.deepEqual(a.getProject(),before);
  assert.equal(JSON.parse(a.storage.get(draft)).version,2);
  assert.deepEqual(cols(a,5),['70.69','150.80','+80.11']);
  a.click('tube-redo');assert.deepEqual(a.getProject(),after);
  assert.equal(a.requests.length,0);
});
test('deleting a profile is separate from current settings, cancellable, and detects cross-tab changes',()=>{
  const a=open([profile()]);
  const before=a.getProject();
  a.click('profile-delete');a.click('profile-cancel');
  assert.deepEqual(JSON.parse(a.storage.get(key)),[profile()]);
  a.click('profile-delete');
  const other=[profile(),{name:'Other',tubing:mixed()}];
  a.storage.set(key,JSON.stringify(other));
  a.click('profile-confirm');
  assert.match(a.$('profile-status').textContent,/changed elsewhere/);
  assert.deepEqual(JSON.parse(a.storage.get(key)),other);
  a.click('profile-delete');a.click('profile-confirm');
  assert.deepEqual(JSON.parse(a.storage.get(key)),other.slice(1));
  a.click('profile-delete');a.click('profile-confirm');
  assert.equal(a.$('profile-select').disabled,true);
  assert.deepEqual(a.getProject(),before);
  assert.equal(a.requests.length,0);
});
test('damaged profiles and quota failures leave existing storage and project untouched',()=>{
  const a=open([profile()]);
  const before=a.getProject();
  for(const invalid of ['','{',JSON.stringify([{name:'bad',tubing:{...mixed(),innerDiameterMm:-1}}])]){
    a.storage.set(key,invalid);
    a.click('tube-tab-route');a.click('tube-tab-profiles');
    assert.equal(a.$('profile-save').disabled,true);
    assert.equal(a.$('profile-apply').disabled,true);
    assert.match(a.$('profile-status').textContent,/cannot be read/);
    assert.equal(a.storage.get(key),invalid);
  }
  assert.deepEqual(a.getProject(),before);
  const full=open([profile()],mixed(),{failSet:true});
  save(full,'foo');
  assert.match(full.$('profile-status').textContent,/Could not save/);
  assert.equal(full.$('profile-name').value,'foo');
  full.click('profile-delete');full.click('profile-confirm');
  assert.deepEqual(JSON.parse(full.storage.get(key)),[profile()]);
});
test('running a simulation locks all profile writes and cancels pending actions',()=>{
  const a=open([profile()]);
  a.click('profile-apply');
  selected(a,'protocol');
  a.click('run-simulation');
  selected(a,'tubing');a.click('tube-tab-profiles');
  for(const id of ['apply','save','delete','confirm'])assert.equal(a.$('profile-'+id).disabled,true);
  assert.equal(a.$('profile-prompt').hidden,true);
  a.click('stop-simulation');
  assert.equal(a.$('profile-confirm').disabled,true);
  assert.deepEqual(a.getProject().hardware.tubing,mixed());
});
