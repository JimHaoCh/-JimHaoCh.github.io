'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../web/core.js');
const {createApp} = require('./dom_helper.cjs');

const checkpoint = (id='check', label='Inspect outlet') => ({id, type:'checkpoint', label});
const experiment = {id:'E-01', chipId:'C-01', operator:'A', notes:'Trial'};
function project(...steps) {
  return {...Core.defaultProject(), experiment:{...experiment}, steps};
}
function simulate(...steps) {
  const storage = {'microwell-flow-project-v1':JSON.stringify(project(...steps))};
  const app = createApp({storage});
  app.$('simulation-speed').value='600';
  app.click('run-simulation');
  return app;
}

test('optional experiment travels with protocol and independent prime, malformed metadata fails closed',()=>{
  const legacy = Core.defaultProject();
  assert.deepEqual(Core.parse(Core.serialize(legacy)),legacy);
  const job=project(checkpoint());
  const prime={id:'p',type:'prime',sourcePort:2,wastePort:8,strokeUl:250,flowUlMin:60,volumeUl:300};
  const plan=Core.compilePrime(job, prime);
  assert.deepEqual(plan.projectSnapshot.experiment,experiment);
  assert.deepEqual(plan.projectSnapshot.steps,[prime]);
  assert.deepEqual(Core.compile(job).projectSnapshot.experiment,experiment);
  assert.ok(Object.isFrozen(plan.projectSnapshot.experiment));
  for(const ex of [null,{},[],{...experiment,id:' '},{...experiment,extra:true},
    {...experiment,operator:1},{...experiment,chipId:'A'.repeat(65)},{...experiment,notes:'A'.repeat(501)}]){
    assert.throws(()=>Core.compile({...job,experiment:ex}), /experiment ID/);
    assert.throws(()=>Core.compilePrime({...job,experiment:ex},prime), /experiment ID/);
  }
});

test('a checkpoint never gains volume, duration or inferred completion from time',()=>{
  const base=Core.defaultProject(),initial=Core.compile(base);
  base.steps.splice(1,0,checkpoint('check','X'.repeat(120)));
  const plan=Core.compile(Core.parse(Core.serialize(base)));
  for(const field of ['totalSeconds','totalDoseUl','totalTransitionUl','totalWasteUl','perPortConsumption']){
    assert.deepEqual(plan[field],initial[field]);
  }
  const gate=plan.actions.find(a=>a.type==='checkpoint');
  assert.equal(gate.durationKnown,false);
  assert.equal(gate.portId,null);
  assert.equal(Core.deliveryAt(gate,100000).complete,false);
  assert.ok(plan.warnings.some(w=>w.code==='CHECKPOINT_TIME'));
  for(const bad of [{durationSec:0},{volumeUl:1},{label:null},{label:' '},{label:'x'.repeat(121)}]){
    assert.throws(()=>Core.compile(project({...checkpoint(),...bad})),/checkpoint requires/);
  }
});

test('new checkpoints are editable and exportable without any timing or flow controls',()=>{
  const app=createApp();
  app.click('add-checkpoint');
  assert.equal(app.getProject().steps[1].type,'checkpoint');
  assert.equal(app.document.getElementById('field-durationSec'),null);
  assert.equal(app.document.getElementById('field-volumeUl'),null);
  app.change('checkpoint-label','   Verify P1 <img src=x>   ');
  const step=app.getProject().steps[1];
  assert.deepEqual(step,checkpoint(step.id,'Verify P1 <img src=x>'));
  assert.match(app.$('clips').textContent,/Checkpoint.*Verify P1/);
  assert.match(app.$('plan-summary').textContent,/excl. checkpoints/);
  app.click('review-run');
  assert.match(app.$('review-panel').textContent,/Manual confirmation required/);
  assert.equal(app.document.querySelectorAll('img').length,0);
  assert.deepEqual(Core.parse(Core.serialize(app.getProject())).steps[1],step);
});

test('600× playback stops at each checkpoint, including the final step; elapsed wall time is discarded',()=>{
  const app=simulate(checkpoint(),{type:'wait',id:'w',durationSec:60,label:'Observe'},checkpoint('end','Inspect final position'));
  app.frame(3600);
  assert.equal(app.getState().paused,true);
  assert.equal(app.getState().locked,true);
  assert.equal(app.$('sim-checkpoint-label').textContent,'Inspect outlet');
  assert.equal(app.$('sim-checkpoint').hidden,false);
  assert.equal(app.$('pause-simulation').disabled,true);
  assert.equal(app.$('stop-simulation').disabled,false);
  app.fire(app.$('pause-simulation'),'click');
  app.frame(3600);
  assert.equal(app.$('run-clock').textContent,'00:00');
  assert.ok(!app.getRecord().events.some(e=>e.kind==='action_complete'));
  app.click('sim-confirm-checkpoint');
  app.frame(0.05);
  assert.equal(app.$('run-clock').textContent,'00:30');
  app.frame(5);
  assert.equal(app.$('sim-checkpoint-label').textContent,'Inspect final position');
  assert.equal(app.getRecord().status,'paused');
  app.click('sim-confirm-checkpoint');
  assert.equal(app.getRecord().status,'completed');
  assert.equal(app.$('run-clock').textContent,'01:00');
  assert.deepEqual(app.getRecord().events.filter(e=>e.kind==='checkpoint_confirmed').map(e=>e.stepId),['check','end']);
  assert.equal(app.requests.length,0);
});

test('a second click cannot clear an adjacent checkpoint, and STOP blocks any further confirmation',()=>{
  const app=simulate(checkpoint(),checkpoint('second'));
  app.frame(0);
  app.click('sim-confirm-checkpoint');
  app.frame(0);
  app.fire(app.$('sim-confirm-checkpoint'),'click',{detail:2});
  assert.equal(app.getRecord().status,'paused');
  assert.doesNotMatch(app.$('playhead').style.left,/NaN/);
  app.click('stop-simulation');
  app.fire(app.$('sim-confirm-checkpoint'),'click');
  app.frame(1000);
  assert.equal(app.getRecord().status,'interrupted');
  assert.equal(app.getRecord().interruptedAction.stepId,'second');
  assert.equal(app.$('sim-checkpoint').hidden,true);
});

function response(data,status=200){return {status,ok:status===200,json:async()=>data};}
function pending(extra={}){
  return {state:'running',phase:'checkpoint',stepId:'check',runId:'R1',projectSnapshot:project(checkpoint()),
    checkpoint:{stepId:'check',label:'Inspect outlet'},events:[],...extra};
}
async function service(handler,initial=pending(),capabilities=['manual_checkpoint']){
  const app=createApp({protocol:'http:',initialHardwareStatus:initial});
  await app.ready;
  app.context.fetch=async (path,options={})=>{
    app.requests.push([path,options]);
    if(path==='/api/info')return response({token:'authenticated',capabilities});
    return handler(path,options);
  };
  app.send=async id=>Promise.all(app.fire(app.$(id),'click').pending);
  app.status=()=>app.context.MicrowellUI.getHardwareStatus().state;
  app.writes=()=>app.requests.filter(([path])=>path==='/api/run-confirm');
  return app;
}

test('a stale or mismatched service snapshot cannot be confirmed',async()=>{
  const app=await service(()=>{throw new Error('unexpected write');},pending({stepId:'different'}));
  assert.equal(app.$('hw-confirm-checkpoint').disabled,true);
  await app.send('hw-confirm-checkpoint');
  assert.equal(app.writes().length,0);
});

test('reloaded hardware asks for explicit run-scoped confirmation and permits STOP during a slow request',async()=>{
  let resolve;
  const app=await service(path=>path==='/api/run-stop'?response(pending({state:'stopped',checkpoint:null})):
    new Promise(done=>{resolve=done;}));
  assert.equal(app.$('hw-checkpoint').hidden,false);
  assert.equal(app.$('hw-checkpoint-label').textContent,'Inspect outlet');
  assert.equal(app.writes().length,0);
  const confirming=app.send('hw-confirm-checkpoint');
  await new Promise(done=>setImmediate(done));
  assert.equal(app.$('hw-confirm-checkpoint').disabled,true);
  assert.equal(app.$('stop-hardware').disabled,false);
  await app.send('hw-confirm-checkpoint');
  assert.equal(app.writes().length,1);
  const [,options]=app.writes()[0];
  assert.deepEqual(JSON.parse(options.body),{runId:'R1',stepId:'check'});
  assert.equal(options.headers['X-Microwell-Token'],'authenticated');
  await app.send('stop-hardware');
  resolve(response(pending({checkpoint:null})));
  await confirming;
  assert.equal(app.status(),'stopped');
  assert.equal(app.$('hw-checkpoint').hidden,true);
});

test('lost confirmation reply performs one read and no automatic resend',async()=>{
  const app=await service(path=>{
    if(path==='/api/run-confirm')throw new Error('lost reply');
    assert.equal(path,'/api/run-status');
    return response(pending({state:'completed',checkpoint:null}));
  });
  await app.send('hw-confirm-checkpoint');
  assert.equal(app.status(),'completed');
  assert.equal(app.writes().length,1);
  assert.equal(app.$('hw-confirm-checkpoint').disabled,true);
  assert.deepEqual(app.requests.map(([path])=>path),['/api/run-status','/api/info','/api/run-confirm','/api/run-status']);
});

test('failed confirmation and status recheck leave run locked with STOP available',async()=>{
  const app=await service(path=>{
    if(path==='/api/run-confirm')return response({error:'stale token'},403);
    throw new Error('disconnected');
  });
  await app.send('hw-confirm-checkpoint');
  assert.equal(app.status(),'unknown');
  assert.equal(app.getState().locked,true);
  assert.equal(app.$('stop-hardware').disabled,false);
  assert.equal(app.$('hw-confirm-checkpoint').disabled,true);
  assert.equal(app.writes().length,1);
});

test('older launchers cannot start checkpoint protocols',async()=>{
  const app=await service(()=>{throw new Error('unexpected write');},{state:'idle'},[]);
  app.change('pump-port','COM3');
  app.change('valve-port','COM4');
  app.document.querySelector('input[name="bus-mode"][value="isolated"]').checked=true;
  app.click('add-checkpoint');
  for(const name of ['routing','primed','pulsed'])app.$('ack-'+name).checked=true;
  await app.send('run-hardware');
  assert.equal(app.requests.filter(([path])=>path==='/api/run').length,0);
  assert.match(app.$('notice').textContent,/does not support manual checkpoints/);
});

test('a pointer press on a gate consumed in another window cannot authorize the next gate',async()=>{
  let next=pending({stepId:'next',checkpoint:{stepId:'next',label:'Confirm next'},
    projectSnapshot:project(checkpoint(),checkpoint('next','Confirm next'))});
  const app=await service(path=>response(path==='/api/run-status'?next:{...next,checkpoint:null}));
  app.fire(app.$('hw-confirm-checkpoint'),'pointerdown');
  await app.send('refresh-hardware');
  assert.equal(app.$('hw-checkpoint-label').textContent,'Confirm next');
  await app.send('hw-confirm-checkpoint');
  assert.equal(app.writes().length,0);
  app.fire(app.$('hw-confirm-checkpoint'),'pointerdown');
  await app.send('hw-confirm-checkpoint');
  assert.equal(app.writes().length,1);
  assert.deepEqual(JSON.parse(app.writes()[0][1].body),{runId:'R1',stepId:'next'});
  assert.equal(app.$('hw-checkpoint').hidden,true);
});

test('STOP during a manual refresh prevents a late status from rearming the checkpoint',async()=>{
  let resolve;
  const app=await service(path=>path==='/api/run-stop'?response(pending({state:'stopped',checkpoint:null})):
    new Promise(done=>{resolve=done;}));
  const refresh=app.send('refresh-hardware');
  assert.equal(app.$('stop-hardware').disabled,false);
  assert.equal(app.$('hw-confirm-checkpoint').disabled,true);
  await app.send('stop-hardware');
  resolve(response(pending()));
  await refresh;
  assert.equal(app.status(),'stopped');
  assert.equal(app.$('hw-confirm-checkpoint').disabled,true);
  assert.equal(app.writes().length,0);
});
