'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./dom_helper.cjs');

const key = 'microwell-flow-history-v1';
const rows = app => JSON.parse(app.storage.get(key));
const buttons = app => app.$('history-list').querySelectorAll('button');
const uuid = '3df67a2e-5301-47b4-bdc7-0642eb897cf0';
const experiment = { id:'EXP-1', chipId:'Chip-42', operator:'Hardware', notes:'Observe line' };
const snapshot = () => ({name:'Trial', experiment:{...experiment},
  hardware:{usbPairing:{serial:'only-in-raw-log'}}, steps:[{id:'gate',type:'checkpoint',label:'Wait'}]});
const hw = () => ({ runId:uuid,state:'completed',archiveState:'complete',projectSnapshot:snapshot(),
  events:[{time:'2026-01-02T01:02:03Z', elapsedSeconds:8, kind:'checkpoint_confirmed', label:'Wait',
    message:'Manual checkpoint confirmed.', stepId:'gate'}]});
const search = (app,value) => {
  app.$('history-search').value = value;
  app.fire(app.$('history-search'),'input');
};
async function content(app, button) {
  const count = app.document.downloads.length;
  const click = app.fire(app.$(button),'click');
  await Promise.all(click.pending);
  assert.equal(app.document.downloads.length,count+1);
  const file = app.document.downloads.at(-1);
  return app.blobs.get(file.href).text();
}

test('experiment and chip IDs group independent runs without rewriting legacy archive entries',()=>{
  const app = createApp();
  const first = hw();
  app.context.MicrowellArchive.record(first);
  first.projectSnapshot.experiment.chipId = 'renamed';
  const second = hw();
  second.runId = 'other-run';
  second.projectSnapshot.experiment.chipId = 'Chip-44';
  second.projectSnapshot.steps = [{type:'prime',sourcePort:2,wastePort:8}];
  app.context.MicrowellArchive.record(second);
  const legacy = hw();
  legacy.runId = 'legacy';
  delete legacy.projectSnapshot.experiment;
  delete legacy.archiveState;
  app.context.MicrowellArchive.record(legacy);
  const copy = createApp({storage:{[key]:app.storage.get(key)}});
  assert.equal(buttons(copy).length,3);
  search(copy,'exp-1');
  assert.equal(buttons(copy).length,2);
  search(copy,'chip-42');
  assert.equal(buttons(copy).length,1);
  assert.match(buttons(copy)[0].textContent,/EXP-1.*Chip-42/);
  assert.match(copy.$('history-facts').textContent,/Experiment ID.*EXP-1.*Chip-42.*Hardware/);
  assert.match(copy.$('history-facts').textContent,/Archive complete/);
  copy.click('lang-zh');
  assert.match(copy.$('history-facts').textContent,/實驗編號.*EXP-1.*晶片編號.*Chip-42.*Hardware/);
  assert.match(copy.$('history-events').textContent,/Wait/);
  copy.change('history-task','prime');
  assert.equal(buttons(copy).length,0);
  search(copy,'EXP-1');
  assert.equal(buttons(copy).length,1);
  assert.match(buttons(copy)[0].textContent,/Chip-44/);
  assert.doesNotMatch(copy.storage.get(key),/only-in-raw-log|renamed/);
  assert.equal(copy.requests.length,0);
});

test('hardware and checkpoint metadata in CSV are inert; retained record JSON preserves literals',async()=>{
  const app = createApp();
  const task = hw();
  task.archiveState = 'incomplete';
  task.projectSnapshot.experiment = {id:'=EXP',chipId:' +TEST',operator:'@USER',notes:'-tag,"quoted"\nline two'};
  task.events[0].label = '=ABC("<img>")';
  app.context.MicrowellArchive.record(task);
  assert.equal(app.$('history-events').querySelector('img'),null);
  assert.match(app.$('history-facts').textContent,/Archive incomplete/);
  for (const id of ['history-export-all','history-export-events']) {
    const csv = await content(app,id);
    assert.match(csv,/"experiment_id","chip_id","operator","experiment_notes","archive_state"/);
    assert.match(csv,/"'=EXP","' \+TEST","'@USER","'-tag,""quoted""\nline two","incomplete"/);
    if (id === 'history-export-events') {
      assert.match(csv,/"checkpoint_label"/);
      assert.match(csv,/"checkpoint_confirmed".*"checkpoint".*"'=ABC\(""\<img\>""\)"/);
    }
  }
  assert.match(app.$('history-export-json').textContent,/Browser record/);
  const exported = JSON.parse(await content(app,'history-export-json'));
  assert.deepEqual(exported.record.experiment,task.projectSnapshot.experiment);
  assert.equal(exported.record.events[0].label,task.events[0].label);
  assert.equal(app.requests.length,0);
});

test('full simulation JSON remains available in this tab beyond the browser event cap; refresh labels the retained subset',async()=>{
  const app = createApp({defaultLanguage:true});
  const raw = {id:'sim-1',mode:'simulation',status:'completed',projectSnapshot:snapshot(),
    events:[...Array.from({length:1000},(_,i)=>({message:'part-'+i})),
      {kind:'action_start',actionType:'checkpoint',stepId:'gate',message:'Wait'},
      {kind:'checkpoint_confirmed',actionType:'checkpoint',stepId:'gate',message:'Checkpoint confirmed.'}]};
  app.context.MicrowellArchive.record(raw);
  raw.projectSnapshot.experiment.notes = 'changed after run';
  assert.match(app.$('history-events').textContent,/Wait/);
  assert.equal(app.$('history-truncated').hidden,false);
  assert.equal(rows(app)[0].events.at(-1).label,'Wait');
  assert.equal(rows(app)[0].events.length,1000);
  assert.doesNotMatch(app.storage.get(key),/only-in-raw-log/);
  const log = JSON.parse(await content(app,'history-export-json'));
  assert.equal(log.events.length,1002);
  assert.equal(log.events[0].message,'part-0');
  assert.deepEqual(log.projectSnapshot.experiment,experiment);
  const copy = createApp({storage:{[key]:app.storage.get(key)}});
  assert.match(copy.$('history-export-json').textContent,/Browser record/);
  const subset = JSON.parse(await content(copy,'history-export-json'));
  assert.equal(subset.record.truncated,true);
  assert.equal(subset.record.events.length,1000);
  assert.equal(copy.requests.length,0);
});

test('device log requires a selected UUID, explicit request and local session authentication',async()=>{
  const status = hw();
  const archive = {format:'microwell-run-archive',version:1,runId:uuid,archiveState:'complete',
    projectSnapshot:snapshot(),events:status.events,summary:{state:'completed'}};
  const app = createApp({protocol:'http:',fetch:async(path,options)=>{
    const data = {'/api/run-status':status,'/api/info':{token:'test',version:'0.1.9'},'/api/run-archive':archive}[path];
    assert(data);
    if (path === '/api/run-archive') {
      assert.equal(options.method,'POST');
      assert.equal(options.headers['X-Microwell-Token'],'test');
      assert.deepEqual(JSON.parse(options.body),{runId:uuid});
    }
    return {ok:true,status:200,json:async()=>data};
  }});
  await app.ready;
  assert.deepEqual(app.requests.map(([path])=>path),['/api/run-status']);
  assert.match(app.$('history-export-json').textContent,/Device archive/);
  const log = JSON.parse(await content(app,'history-export-json'));
  assert.equal(log.runId,uuid);
  assert.deepEqual(app.requests.map(([path])=>path),['/api/run-status','/api/info','/api/run-archive']);
  const invalid = hw();
  invalid.runId = '../test';
  app.context.MicrowellArchive.record(invalid);
  search(app,'../test');
  assert.match(app.$('history-export-json').textContent,/Browser record/);
  await content(app,'history-export-json');
  assert.equal(app.requests.length,3);
});
