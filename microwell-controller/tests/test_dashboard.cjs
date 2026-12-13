'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createApp}=require('./dom_helper.cjs');
const Core=require('../web/core.js');
const tab=(a,name)=>a.document.querySelector('[data-tab="'+name+'"]').click();
const pin={'microwell-start-page':'home'};

test('overview uses planned totals, unique lengths, and separate priming guidance without opening devices',()=>{
  const a=createApp();
  assert.equal(a.getState().activeTab,'protocol');
  const project=a.getProject();
  tab(a,'home');
  assert.deepEqual(['dose','displacement','waste','duration'].map(k=>a.$('home-'+k).textContent),
    ['200 µL','40 µL','100 µL','27:40']);
  assert.match(a.$('home-manual').textContent,/manual priming at P1/);
  assert.match(a.$('home-tubing-value').textContent,/0 \/ 6/);
  assert.equal(a.$('home-bars').children.length,4);
  a.click('home-action');
  assert.equal(a.getState().activeTab,'tubing');
  assert.equal(a.$('tube-route').value,'2');
  tab(a,'home');
  a.click('lang-zh');
  assert.match(a.$('home-title').textContent,/實驗總覽/);
  assert.match(a.$('home-next').textContent,/共用管/);
  assert.deepEqual(a.getProject(),project);
  assert.equal(a.requests.length,0);
});
test('shortage includes reserved liquid and direct waste, invalid edits clear all estimates',()=>{
  const p=Core.defaultProject();
  p.inventory={};
  for(const [id,availableUl,reserveUl] of [[2,125,10],[8,90,null]]){
    const {name,role}=p.ports[id-1];
    p.inventory[id]={name,role,availableUl,reserveUl};
  }
  const a=createApp({storage:{...pin,'microwell-flow-project-v1':Core.serialize(p)}});
  assert.equal(a.getState().activeTab,'home');
  assert.match(a.$('home-next').textContent,/P2, P8/);
  assert.match(a.$('home-bars').textContent,/Short by 5 µL/);
  assert.match(a.$('home-bars').textContent,/Short by 10 µL/);
  a.click('home-action');
  assert.equal(a.$('tool-stock-body').hidden,false);
  tab(a,'protocol');
  a.change('field-volumeUl','240');
  tab(a,'home');
  assert.equal(a.$('home-dose').textContent,'—');
  assert.equal(a.$('home-review').disabled,true);
  assert.doesNotMatch(a.$('home-bars').textContent,/Short by/);
  a.click('home-action');
  assert.equal(a.getState().activeTab,'protocol');
});
test('an effective bore change invalidates dashboard coverage without deleting measurements',()=>{
  const a=createApp();
  tab(a,'tubing');
  for(const [part,value] of [['source',10],['common',5],['outlet',15]])a.change('tube-'+part,String(value));
  tab(a,'home');a.click('home-dead');
  a.change('cal-first','5');a.change('cal-stable','16');a.click('cal-save');
  tab(a,'home');
  assert.match(a.$('home-dead-value').textContent,/1 \/ 2/);
  tab(a,'tubing');a.change('tube-common-id','0.6');
  tab(a,'home');
  assert.match(a.$('home-dead-value').textContent,/0 \/ 2 matched · settings changed/);
  assert.equal(a.getProject().calibration.dead.length,1);
  assert.equal(a.requests.length,0);
});
test('a failed manual check is called out only for the matching experiment and hardware',()=>{
  const a=createApp();
  tab(a,'setup');a.change('pump-port','COM3');a.change('valve-port','COM4');
  tab(a,'acceptance');
  for(const [id,val] of Object.entries({kind:'connection',operator:'Tester',outcome:'fail','pump-link':'fail',notes:'No response'}))
    a.change('accept-'+id,val);
  a.$('accept-observed').checked=true;
  a.fire(a.$('accept-observed'),'change');
  a.click('accept-save');tab(a,'home');
  assert.equal(a.$('home-mode').textContent,'Device check failed');
  a.click('home-action');
  assert.equal(a.getState().activeTab,'acceptance');
  tab(a,'setup');a.change('pump-port','COM9');tab(a,'home');
  assert.doesNotMatch(a.$('home-mode').textContent,/failed/);
  assert.equal(a.requests.length,0);
});
test('an interrupted run takes priority over a pinned home page and cannot be cleared there',async()=>{
  const a=createApp({storage:pin,protocol:'http:',initialHardwareStatus:{
    state:'fault',runId:'interrupted',recoveryRequired:true,events:[]}});
  await a.ready;
  assert.equal(a.getState().activeTab,'setup');
  tab(a,'home');
  assert.equal(a.$('home-mode').textContent,'Recovery required');
  assert.equal(a.$('home-review').disabled,true);
  a.click('home-action');
  assert.equal(a.getState().activeTab,'setup');
  assert.equal(a.requests.some(([url])=>url!=='/api/run-status'),false);
});
