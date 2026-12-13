'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const Core=require('../web/core.js');
const {createApp}=require('./dom_helper.cjs');
const tab=(a,id)=>a.document.querySelector('[data-tab="'+id+'"]').click();
const draft='microwell-flow-project-v1';
const project=a=>a.getProject().hardware.tubing;
function editor(){
  const a=createApp();tab(a,'tubing');
  return a;
}

test('PTFE presets use the same per-centimetre value as direct edits and retain the selected route',()=>{
  const a=editor();
  a.change('tube-route','4');a.change('tube-source','10');
  for(const [mm,rate,volume] of [['0.3','0.7069','7.07'],['0.5','1.9635','19.63'],['0.8','5.0265','50.27']]){
    a.change('tube-id-preset',mm);
    assert.equal(a.$('tube-rate').textContent,rate+' µL/cm');
    assert.equal(a.$('tube-source-volume').textContent,volume);
    assert.equal(a.$('tube-route').value,'4');
    assert.equal(a.$('tube-source-id').value,'');
    assert.equal(a.$('tube-source-id').getAttribute('placeholder'),mm);
  }
  a.change('tube-source-id-preset','custom');
  assert.equal(a.document.activeElement,a.$('tube-source-id'));
  a.change('tube-source-id','0.42');
  assert.equal(a.$('tube-source-id-preset').value,'custom');
  a.click('tube-tab-all');
  assert.equal(a.$('tube-all-4-id').value,'0.42');
  assert.equal(a.$('tube-all-4-volume').textContent,'13.85');
  assert.equal(a.$('tube-all-4-id-preset').value,'custom');
  a.change('tube-all-4-id-preset','');
  assert.equal(project(a).portsDiameterMm,undefined);
  assert.equal(a.$('tube-all-4-volume').textContent,'50.27');
  assert.equal(JSON.parse(a.storage.get(draft)).version,1);
});
test('all nine inputs share physical port settings, remain bilingual and keep unknowns distinct from zero',()=>{
  const a=editor(),initial=a.getProject();
  a.click('tube-tab-all');
  for(const k of ['common',1,2,3,4,5,6,7,8]){
    const prefix='tube-all-'+k+'-';
    assert.equal(a.$(prefix+'volume').textContent,'—');
    assert.equal(a.$(prefix+'rate').textContent,'5.0265');
  }
  a.change('tube-all-8-length',0);
  assert.equal(a.$('tube-all-8-volume').textContent,'0.00');
  a.change('tube-all-7-length','10');
  a.change('tube-all-7-id-preset','0.3');
  a.change('tube-all-common-length','5');
  a.change('tube-all-common-id-preset','0.5');
  assert.match(a.$('tube-count').textContent,/3 \/ 9/);
  a.click('lang-zh');
  assert.equal(a.$('tube-tab-all').textContent,'全部管路');
  assert.match(a.$('tube-all-7-id-preset').textContent,/沿用預設/);
  a.click('tube-tab-route');a.change('tube-route','7');
  assert.equal(a.$('tube-destination').value,'8');
  assert.equal(a.$('tube-in-volume').textContent,'16.89 µL');
  assert.equal(a.$('tube-total').textContent,'16.89 µL');
  assert.equal(a.$('tube-outlet-volume').textContent,'0.00');
  const p=a.getProject();
  delete p.hardware.tubing;
  assert.deepEqual(p,initial);
  assert.equal(a.requests.length,0);
});
test('default only affects inherited bores, explicit reset needs confirmation and undoes as one geometry change',()=>{
  const a=editor();
  a.click('tube-tab-all');
  for(const [row,mm] of [['1','0.3'],['common','0.5'],['2','0.8']]){
    a.change('tube-all-'+row+'-length','10');
    a.change('tube-all-'+row+'-id-preset',mm);
  }
  a.change('tube-all-default-preset','0.5');
  assert.equal(a.$('tube-all-2-volume').textContent,'50.27');
  assert.equal(a.$('tube-all-3-rate').textContent,'1.9635');
  const before=project(a);
  a.click('tube-reset-open');a.click('tube-reset-cancel');a.click('tube-reset-confirm');
  assert.deepEqual(project(a),before);
  a.click('tube-reset-open');a.change('tube-all-default','0.6');
  assert.equal(a.$('tube-reset-question').hidden,true);
  a.change('tube-all-default','0.5');
  a.click('tube-reset-open');a.click('tube-reset-confirm');
  assert.deepEqual(project(a),{innerDiameterMm:0.5,portsCm:{1:10,2:10},commonCm:10});
  assert.equal(JSON.parse(a.storage.get(draft)).version,1);
  a.click('tube-undo');
  assert.deepEqual(project(a),before);
  assert.equal(JSON.parse(a.storage.get(draft)).version,2);
  a.click('tube-redo');a.click('tube-tab-route');
  assert.equal(a.$('tube-total').textContent,'58.90 µL');
});
test('all-lines preview has no side effects, validates before commit, and rejects edits during simulation',()=>{
  const a=editor();
  a.click('tube-tab-all');
  a.change('tube-all-1-id-preset','0.3');
  const before=a.getProject();
  const length=a.$('tube-all-1-length');
  length.value='15';a.fire(length,'input');
  assert.equal(a.$('tube-all-1-volume').textContent,'10.60');
  assert.deepEqual(a.getProject(),before);
  for(const [k,v] of [['1-length','-1'],['1-id','0'],['common-id','1e220'],['default','']]){
    a.change('tube-all-'+k,v);
    assert.match(a.$('tube-all-error').textContent,/Previous value restored/);
    assert.deepEqual(a.getProject(),before);
  }
  a.click('tube-back');a.click('run-simulation');tab(a,'tubing');a.click('tube-tab-all');
  for(const k of ['tube-all-1-id-preset','tube-all-default','tube-all-common-length','tube-reset-open']){
    assert.equal(a.$(k).disabled,true);
    a.change(k,'0.5');
  }
  assert.deepEqual(a.getProject(),before);
  a.click('stop-simulation');
  assert.equal(a.$('tube-all-1-id-preset').disabled,false);
  assert.equal(a.requests.length,0);
});
test('preset edits flag affected calibrations but keep doses, steps and observations intact',()=>{
  const a=editor();
  for(const [k,n] of [['source',10],['common',5],['outlet',15]])a.change('tube-'+k,String(n));
  tab(a,'tools');a.click('tool-dead');
  a.change('cal-first','5');a.change('cal-stable','16');a.click('cal-save');
  const prior=a.getProject();
  tab(a,'tubing');a.click('tube-tab-all');
  a.change('tube-all-6-id-preset','0.3');
  assert.equal(a.$('tube-cal-review').hidden,true);
  a.change('tube-all-common-id-preset','0.5');
  assert.equal(a.$('tube-cal-review').hidden,false);
  assert.match(a.$('tube-cal-review').textContent,/Step 1/);
  assert.deepEqual(a.getProject().calibration,prior.calibration);
  assert.deepEqual(Core.compile(a.getProject()).actions,Core.compile(prior).actions);
  a.click('tube-undo');
  assert.equal(a.$('tube-cal-review').hidden,true);
});
