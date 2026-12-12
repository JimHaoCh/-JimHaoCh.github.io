'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./dom_helper.cjs');
const key = 'microwell-flow-history-v1';
const buttons = app => app.$('history-list').querySelectorAll('button');
const rows = app => JSON.parse(app.storage.get(key) || '[]');
const hardware = (id, extra={}) => ({
  runId:id, state:'completed', mode:'hardware-position-derived', elapsedSeconds:8, formalVolumeUl:10,
  projectSnapshot:{name:'Demo', hardware:{usbPairing:{serial:'never-archive-this'}}, steps:[{type:'infuse'}]},
  events:[{time:'2026-01-02T01:02:03Z', elapsedSeconds:8, message:'Step completed (position readback)', stepId:'s1'}],
  ...extra
});
async function exported(app) {
  const file = app.document.downloads.at(-1);
  const blob = app.blobs.get(file.href);
  assert.match(blob.type,/^text\/csv/);
  const bytes = Buffer.from(await blob.arrayBuffer());
  assert.deepEqual(bytes.subarray(0,3),Buffer.from([0xef,0xbb,0xbf]));
  return {name:file.filename, csv:bytes.subarray(3).toString('utf8')};
}

test('only terminal runs are archived; repeated polling is idempotent and USB configuration is omitted',()=>{
  const app = createApp();
  const push = app.context.MicrowellArchive.record;
  for (const state of ['running','idle','stopping','preflight','unknown']) push(hardware('id-1',{state}));
  push({mode:'simulation',status:'paused',id:'id-1'});
  assert.equal(buttons(app).length,0);
  const raw = hardware('id-1');
  push(raw); push(raw);
  raw.projectSnapshot.name = 'Edited';
  raw.events[0].message = 'Mutated';
  assert.equal(buttons(app).length,1);
  assert.equal(rows(app)[0].name,'Demo');
  assert.equal(rows(app)[0].events[0].stepId,'s1');
  assert.doesNotMatch(app.storage.get(key),/never-archive-this|Mutated|usbPairing/);
  const reloaded = createApp({storage:{[key]:app.storage.get(key)}});
  reloaded.context.MicrowellArchive.record(hardware('id-1'));
  assert.equal(buttons(reloaded).length,1);
  assert.equal(reloaded.requests.length,0);
});

test('run integration separates hardware faults, completed simulations, and interrupted simulations',async()=>{
  const app = createApp({protocol:'http:',initialHardwareStatus:hardware('hw',{state:'fault',error:'Example fault'})});
  await app.ready;
  assert.equal(rows(app)[0].status,'fault');
  assert.match(app.$('history-error').textContent,/Example fault/);
  const sim = createApp({storage:{[key]:app.storage.get(key)}});
  sim.click('run-simulation'); sim.frame(8000);
  assert.equal(rows(sim)[0].status,'completed');
  assert.equal(rows(sim)[0].mode,'simulation');
  assert.equal(rows(sim)[0].formal,200);
  sim.click('run-simulation'); sim.click('stop-simulation');
  assert.equal(rows(sim)[0].status,'interrupted');
  assert.equal(buttons(sim).length,3);
  sim.change('history-mode','hardware');
  assert.equal(buttons(sim).length,1);
  sim.click('lang-zh');
  assert.match(sim.$('history-list').textContent,/設備異常/);
  assert.match(sim.$('history-list').textContent,/實機/);
  sim.click('history-export-all');
  const summary = await exported(sim);
  assert.equal(summary.name,'microwell-history.csv');
  assert.equal(summary.csv.trim().split('\r\n').length,4);
  assert.match(summary.csv,/"simulation","protocol","interrupted"/);
  assert.match(summary.csv,/"hardware","protocol","fault"/);
});

test('prime records show completed strokes apart from doses; CSV escapes quotes, formulas and line breaks',async()=>{
  const app = createApp();
  const raw = hardware('p1',{
    projectSnapshot:{name:'=SUM(1,2) "P2" <img>',ports:[{id:2,name:'試劑'},{id:8,name:'廢液'}],
      steps:[{type:'prime',sourcePort:2,wastePort:8,volumeUl:505,strokeUl:250,flowUlMin:60}]},
    state:'stopped', primeDischargedUl:250, formalVolumeUl:0,
    events:[{time:'2026-01-02T02:03:04Z',elapsedSeconds:2.625,primeIndex:1,primeCount:3,primeDischargedUl:250,volumeUl:250,portId:8,
      message:'  @CMD,"evil"\nsecond line'}]});
  app.context.MicrowellArchive.record(raw);
  assert.equal(rows(app)[0].formal,null);
  assert.equal(app.$('history-list').querySelector('img'),null);
  assert.match(app.$('history-facts').textContent,/P2 · 試劑 → P8 · 廢液/);
  assert.match(app.$('history-facts').textContent,/Completed discharge strokes250 µL/);
  assert.doesNotMatch(app.$('history-facts').textContent,/Reagent estimate/);
  app.change('history-task','protocol');
  assert.equal(buttons(app).length,0);
  app.change('history-task','prime');
  app.$('history-search').value='does-not-match'; app.fire(app.$('history-search'),'input');
  assert.equal(buttons(app).length,0);
  app.$('history-search').value='p1'; app.fire(app.$('history-search'),'input');
  assert.equal(buttons(app).length,1);
  app.click('history-export-events');
  const result = await exported(app);
  assert.equal(result.name,'microwell-events-p1.csv');
  assert.match(result.csv,/"p1","hardware","prime","stopped","'=SUM\(1,2\) ""P2"" <img>"/);
  assert.match(result.csv,/"'  @CMD,""evil""\nsecond line"/);
  assert.match(result.csv,/"505","250","60","250"/);
  assert.match(result.csv,/"1","3","250"/);
  assert.match(result.csv,/"2026-01-02T02:03:04.000Z","2.625"/);
});

test('a rejected CSV download leaves the original record available and does not touch run controls',()=>{
  const app = createApp();
  app.context.MicrowellArchive.record(hardware('kept'));
  const original = app.storage.get(key);
  app.context.URL.createObjectURL = () => { throw new Error('download blocked'); };
  app.click('history-export-all');
  assert.match(app.$('notice').textContent,/Could not export CSV/);
  assert.equal(app.storage.get(key),original);
  assert.equal(app.getState().locked,false);
  assert.equal(app.requests.length,0);
});

test('full storage keeps older records, marks the new record, and requires confirmation to free space',()=>{
  const app = createApp();
  const push = app.context.MicrowellArchive.record;
  for(let i=0;i<31;i++) push(hardware('r'+i));
  assert.equal(rows(app).length,30);
  assert.equal(rows(app).at(-1).id,'r0');
  assert.equal(buttons(app).length,31);
  assert.match(buttons(app)[0].textContent,/Not saved/);
  assert.equal(app.$('history-warning').hidden,false);
  buttons(app).at(-1).click();
  app.click('history-remove');
  app.click('history-cancel');
  assert.equal(rows(app).length,30);
  app.click('history-remove');
  app.click('history-confirm');
  assert.equal(rows(app).length,30);
  assert.equal(rows(app)[0].id,'r30');
  assert(!rows(app).some(r=>r.id==='r0'));
  push(hardware('r0'));
  assert.equal(buttons(app).length,30);
});

test('unavailable or malformed browser storage cannot overwrite old data or interrupt the run',async()=>{
  for (const config of [{failGet:true},{failSet:true},{storage:{[key]:'[invalid'}}]) {
    const app = createApp(config);
    app.context.MicrowellArchive.record(hardware('unsaved'));
    assert.equal(app.storage.get(key),config.storage?.[key]);
    assert.equal(app.$('history-warning').hidden,false);
    // A denied read also hides the persisted language, so the UI starts in zh-TW.
    assert.match(buttons(app)[0].textContent,config.failGet ? /尚未儲存/ : /Not saved/);
    app.click('history-export-events');
    assert.match((await exported(app)).csv,/unsaved/);
    app.click('run-simulation');
    app.frame(8000);
    assert.equal(app.getRecord().status,'completed');
    assert.equal(app.requests.length,0);
  }
});

test('event cap is disclosed and paged; a CSV exports the full retained range',async()=>{
  const app = createApp();
  const events = Array.from({length:1002},(_,i)=>({elapsedSeconds:i,message:'item#'+i}));
  app.context.MicrowellArchive.record(hardware('long',{events}));
  assert.equal(rows(app)[0].events.length,1000);
  assert.equal(app.$('history-truncated').hidden,false);
  assert.match(app.$('history-events').textContent,/item#1001/);
  app.click('history-earlier');
  assert.doesNotMatch(app.$('history-events').textContent,/item#1001/);
  app.click('history-later');
  assert.match(app.$('history-events').textContent,/item#1001/);
  app.click('history-export-events');
  const {csv} = await exported(app);
  assert.equal(csv.trim().split('\r\n').length,1001);
  assert.match(csv,/"item#2"/);
  assert.doesNotMatch(csv,/"item#1"/);
});
