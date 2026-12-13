'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const {createApp} = require('./dom_helper.cjs');
const key = 'microwell-flow-project-v1';
const tab = (app, name) => app.document.querySelector('[data-tab="'+name+'"]').click();
const mixed = () => ({
  innerDiameterMm:0.8, commonCm:5, portsCm:{1:15,2:10,3:10,7:10,8:15},
  commonDiameterMm:0.6, portsDiameterMm:{1:0.5,2:0.4}
});
const withTubing = tubing => {
  const p = Core.defaultProject();
  p.hardware.tubing = tubing;
  return p;
};
const volume = (diameter, length) => 2.5*Math.PI*diameter*diameter*length;
const close = (v, expected) => assert.ok(Math.abs(v-expected)<1e-10, v+' vs '+expected);

test('physical port bores and the single common line determine the two paths and their union',()=>{
  const t=mixed();
  const a=volume(0.4,10), b=volume(0.6,5), c=volume(0.5,15);
  const v=Core.tubingVolumes(t,2,1);
  for(const [k,n] of Object.entries({source:a,common:b,outlet:c,intake:a+b,delivery:b+c,total:a+b+c}))close(v[k],n);
  close(Core.tubingVolumes(t,'7','8').total,volume(0.8,25)+b);
  t.innerDiameterMm=0.2;
  close(Core.tubingVolumes(t,2,1).total,v.total);
  close(Core.tubingVolumes(t,3,1).intake,volume(0.2,10)+b);
  t.portsDiameterMm[2]=null;
  t.commonDiameterMm=null;
  close(Core.tubingVolumes(t,2,1).total,volume(0.2,15)+c);
  delete t.portsCm[2];
  const partial=Core.tubingVolumes(t,2,1);
  assert.equal(partial.intake,null);
  close(partial.delivery,volume(0.2,5)+c);
});

test('only an explicit diameter uses the v2 file envelope and compilation leaves all actions unchanged',()=>{
  const p=withTubing({innerDiameterMm:0.8,portsCm:{1:15,2:10},commonCm:5});
  const {actions}=Core.compile(p);
  const old=Core.serialize(p);
  assert.equal(JSON.parse(old).version,1);
  assert.deepEqual(Core.parse(old),p);
  p.hardware.tubing=mixed();
  const json=Core.serialize(p);
  assert.equal(JSON.parse(json).version,2);
  assert.equal(p.version,1);
  assert.deepEqual(Core.parse(json),p);
  assert.deepEqual(Core.compile(Core.parse(json)).actions,actions);
});

test('all diameter overrides, even for unused ports or absent lengths, are validated',()=>{
  const invalidMaps=[null,[],false,'0.5',{'0':0.5},{'9':0.5},{'02':0.5},{P2:0.5}];
  const invalidIDs=['0.4',false,0,-1,{},[],1e-300,1e300];
  const invalid=[...invalidMaps.map(portsDiameterMm=>({portsDiameterMm})),
    ...invalidIDs.map(d=>({portsDiameterMm:{6:d}})),
    ...invalidIDs.map(commonDiameterMm=>({commonDiameterMm})),
    {portsDiameterMm:{1:2},portsCm:{1:1e307}},
    {commonDiameterMm:2,commonCm:1e307},
    {commonDiameterMm:2,commonCm:3e306,portsDiameterMm:{1:2,2:2},portsCm:{1:2e306,2:2e306}}];
  for(const change of invalid){
    const p=withTubing({...mixed(),...change});
    assert.throws(()=>Core.serialize(p),/Tubing/);
    assert.throws(()=>Core.parse(JSON.stringify(p)),/Tubing/);
  }
});

test('mixed editor and priming preserve port identity and the original dose',()=>{
  const app=createApp();
  tab(app,'tubing');
  const original=app.getProject().steps;
  for(const [name,d,cm] of [['source',0.4,10],['common',0.6,5],['outlet',0.5,15]]){
    app.change('tube-'+name,cm);
    app.change('tube-'+name+'-id',d);
  }
  assert.equal(app.$('tube-total').textContent,'56.16 µL');
  assert.match(app.$('tube-ids').textContent,/A 0\.4.*B 0\.6.*C 0\.5/);
  assert.equal(app.$('tube-version-note').hidden,false);
  assert.equal(JSON.parse(app.storage.get(key)).version,2);
  app.change('tube-route','7');
  assert.equal(app.$('tube-source-id').value,'');
  assert.equal(app.$('tube-common-id').value,'0.6');
  assert.equal(app.$('tube-outlet-id').value,'');
  app.change('tube-route','2');
  assert.equal(app.$('tube-outlet-id').value,'0.5');
  app.change('tube-source-id','');
  assert.equal(app.$('tube-source-id').getAttribute('placeholder'),'0.8');
  assert.equal(app.$('tube-source-volume').textContent,'50.27');
  app.click('tube-undo');
  assert.equal(app.$('tube-source-volume').textContent,'12.57');
  app.click('tube-prime-open');
  assert.match(app.$('prime-geometry').textContent,/26\.70/);
  assert.match(app.$('prime-dimensions').textContent,/0\.4 mm.*0\.6 mm/);
  app.click('prime-copy');
  assert.equal(app.$('prime-total').value,'27');
  app.click('prime-back');
  app.click('tube-back');
  app.click('review-run');
  assert.match(app.$('route-notes').textContent,/29\.452/);
  assert.deepEqual(app.getProject().steps,original);
  assert.equal(app.requests.length,0);
});

test('invalid segment overrides restore the draft and a running simulation locks all three fields',()=>{
  const app=createApp({storage:{[key]:Core.serialize(withTubing(mixed()))}});
  tab(app,'tubing');
  const fields=['tube-source-id','tube-common-id','tube-outlet-id'];
  const initial=app.getProject();
  for(const field of fields){
    app.change(field,'0');
    assert.equal(app.$('tube-error').hidden,false);
    assert.deepEqual(app.getProject(),initial);
  }
  app.click('tube-back');
  app.click('run-simulation');
  tab(app,'tubing');
  for(const field of fields){
    assert.equal(app.$(field).disabled,true);
    app.change(field,0.2);
  }
  assert.deepEqual(app.getProject(),initial);
});

test('effective diameters govern calibration identity, including equivalent legacy measurements',()=>{
  const app=createApp();
  tab(app,'tubing');
  app.change('tube-source','10');app.change('tube-common','5');app.change('tube-outlet','15');
  tab(app,'tools');app.click('tool-dead');
  app.change('cal-first','5');app.change('cal-stable','16');app.click('cal-save');
  assert.equal(app.$('cal-apply').disabled,false);
  const saved=app.getProject();
  const tuple=JSON.parse(saved.calibration.dead[0].key);
  assert.equal(tuple[0],'route-v1');
  assert.deepEqual(tuple[1],[2,'reagent',saved.ports[1].name,10]);
  assert.equal(tuple[3],0.8);
  const check=(overrides,changed)=>{
    const next=JSON.parse(JSON.stringify(saved));
    Object.assign(next.hardware.tubing,overrides);
    const ui=createApp({storage:{[key]:Core.serialize(next)}});
    tab(ui,'tools');ui.click('tool-dead');
    assert.equal(ui.$('cal-apply').disabled,changed);
    assert.deepEqual(ui.getProject().calibration,saved.calibration);
  };
  check({portsDiameterMm:{6:0.5}},false);
  check({innerDiameterMm:0.4,portsDiameterMm:{1:0.8,2:0.8},commonDiameterMm:0.8},false);
  check({portsDiameterMm:{1:0.5}},true);
  check({portsDiameterMm:{2:0.5}},true);
  check({commonDiameterMm:0.5},true);
});
