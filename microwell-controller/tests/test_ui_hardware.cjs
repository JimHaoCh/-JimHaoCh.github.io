'use strict';
// Exercise actual UI handlers with a fake local service; no device is contacted.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./dom_helper.cjs');

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return data; } };
}
function state(app, value = 'running', extra = {}) {
  return Object.assign({ state:value, runId:'run-001', phase:'pulse_off', elapsedSeconds:12,
    valvePort:1, pumpPositionUl:98, formalVolumeUl:2, displacedVolumeUl:20,
    pulseIndex:22, physicalStopConfirmed:false, projectSnapshot:app.getProject(), events:[] }, extra);
}
async function prepare() {
  const app = createApp({ protocol:'http:' });
  await app.ready;
  app.change('pump-port','COM3');
  app.change('valve-port','COM4');
  app.document.querySelector('input[name="bus-mode"][value="isolated"]').checked = true;
  for (const name of ['routing','primed','pulsed']) app.$('ack-'+name).checked = true;
  const timers = new Map(); let timerId = 0;
  app.context.setTimeout = (fn,ms) => { timers.set(++timerId,{fn,ms}); return timerId; };
  app.context.clearTimeout = id => timers.delete(id);
  app.timers = timers;
  app.fireTimer = () => { const [id,timer] = timers.entries().next().value; timers.delete(id); return timer.fn(); };
  app.status = () => JSON.parse(JSON.stringify(app.context.MicrowellUI.getHardwareStatus()));
  app.send = async id => { const event = app.fire(app.$(id),'click'); await Promise.all(event.pending); };
  return app;
}
function service(app, handler) {
  app.context.fetch = async (path, options={}) => {
    app.requests.push([path,options]);
    if(path==='/api/info')return response({token:'test-token'});
    return handler(path,options);
  };
}

test('hardware start requires three current acknowledgements before any service request', async () => {
  const app=await prepare();app.$('ack-pulsed').checked=false;
  await app.send('run-hardware');
  assert.deepEqual(app.requests.map(([path])=>path),['/api/run-status']);
  assert.match(app.$('notice').textContent,/three checklist/);
  assert.equal(app.getState().hardwareActive,false);
});

test('explicit hardware start sends current named ports once, consumes checks, and locks simulation/editing', async () => {
  const app=await prepare();app.change('port-name-2','培養液 A');
  service(app,(path,options)=>{assert.equal(path,'/api/run');const body=JSON.parse(options.body);
    assert.equal(body.project.ports[1].name,'培養液 A');assert.equal(body.project.steps[0].chipPort,1);
    assert.deepEqual(body.acknowledgements,{routing:true,primed:true,pulsed:true});
    assert.equal(options.headers['X-Microwell-Token'],'test-token');return response(state(app));});
  await app.send('run-hardware');
  assert.equal(app.getState().hardwareActive,true);
  assert.equal(app.$('run-simulation').disabled,true);assert.equal(app.$('port-name-2').disabled,true);
  assert.equal(app.$('stop-simulation').disabled,true);assert.equal(app.$('stop-hardware').disabled,false);
  for(const name of ['routing','primed','pulsed'])assert.equal(app.$('ack-'+name).checked,false);
  app.fire(app.$('run-simulation'),'click');assert.equal(app.getRecord(),null);
  app.change('port-name-2','不可修改');assert.equal(app.getProject().ports[1].name,'培養液 A');
  assert.equal(app.requests.filter(([path])=>path==='/api/run').length,1);
  assert.match(app.$('hardware-run-output').textContent,/position-derived/);
  assert.match(app.$('hardware-run-output').textContent,/Between pulses/);
  assert.equal(app.timers.size,1);assert.equal([...app.timers.values()][0].ms,500);
});

test('hardware polling waits for each response and terminal completion stops polling without automatic restart', async () => {
  const app=await prepare();let resolvePoll;
  service(app,path=>path==='/api/run'?response(state(app)):new Promise(resolve=>{resolvePoll=resolve;}));
  await app.send('run-hardware');
  const pending=app.fireTimer();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(app.timers.size,0,'no overlapping timer while the status reply is pending');
  resolvePoll(response(state(app,'completed',{formalVolumeUl:200,elapsedSeconds:1668})));await pending;
  assert.equal(app.status().state,'completed');assert.equal(app.getState().locked,false);
  assert.equal(app.timers.size,0);assert.equal(app.requests.filter(([path])=>path==='/api/run').length,1);
  assert.equal(app.$('run-simulation').disabled,false);
});

test('lost start response remains unknown and blocks blind restart; no automatic start retry occurs', async () => {
  const app=await prepare();service(app,()=>{throw new Error('connection lost after write');});
  await app.send('run-hardware');
  assert.equal(app.status().state,'unknown');assert.equal(app.getState().locked,true);
  assert.equal(app.$('run-hardware').disabled,true);assert.equal(app.$('stop-hardware').disabled,false);
  assert.match(app.$('hardware-run-state').textContent,/Commands not retried/);
  assert.equal(app.timers.size,0);
  await app.send('run-hardware');assert.equal(app.requests.filter(([path])=>path==='/api/run').length,1);
});

test('invalid workflow rejected by service does not claim motion or leave the UI falsely running', async () => {
  const app=await prepare();service(app,()=>response({error:'實機位移量必須為整數 µL'},400));
  await app.send('run-hardware');
  assert.equal(app.getState().locked,false);assert.equal(app.getState().hardwareActive,false);
  assert.match(app.$('hardware-run-state').textContent,/was not started/);
  assert.match(app.$('hardware-run-output').textContent,/整數 µL/);
  assert.equal(app.timers.size,0);
});

test('existing hardware run conflict requires a status read instead of permitting a second start', async () => {
  const app=await prepare();service(app,()=>response({error:'已有實機流程執行中。'},409));
  await app.send('run-hardware');
  assert.equal(app.status().state,'unknown');assert.equal(app.getState().locked,true);
  assert.equal(app.$('run-hardware').disabled,true);assert.equal(app.$('refresh-hardware').disabled,false);
  assert.equal(app.$('stop-hardware').disabled,false);
});

test('late poll response cannot overwrite a newer stop response; STOP acknowledgement is not physical confirmation', async () => {
  const app=await prepare();let resolvePoll;
  service(app,path=>{
    if(path==='/api/run')return response(state(app));
    if(path==='/api/run-stop')return response(state(app,'stopped',{stopAcknowledged:true}));
    return new Promise(resolve=>{resolvePoll=resolve;});
  });
  await app.send('run-hardware');const pending=app.fireTimer();await new Promise(resolve=>setImmediate(resolve));
  await app.send('stop-hardware');assert.equal(app.status().state,'stopped');
  resolvePoll(response(state(app,'running')));await pending;
  assert.equal(app.status().state,'stopped');assert.equal(app.getState().locked,false);
  assert.match(app.$('hardware-run-output').textContent,/Physical stop unconfirmed/);
  assert.equal(app.timers.size,0);
  assert.equal(app.requests.filter(([path])=>path==='/api/run-stop').length,1);
});

test('fault status with error text is a valid terminal state and preserves exportable hardware record', async () => {
  const app=await prepare();service(app,path=>response(state(app,path==='/api/run'?'running':'fault',path==='/api/run'?{}:{error:'幫浦位置回讀逾時',stopAcknowledged:false})));
  await app.send('run-hardware');await app.fireTimer();
  assert.equal(app.status().state,'fault');assert.equal(app.getState().locked,false);
  assert.match(app.$('hardware-run-output').textContent,/幫浦位置回讀逾時/);
  assert.match(app.$('hardware-run-output').textContent,/Physical stop unconfirmed/);
  app.click('export-hardware-log');const download=app.document.downloads.at(-1);
  const exported=JSON.parse(await app.blobs.get(download.href).text());
  assert.equal(exported.format,'microwell-hardware-log');assert.equal(exported.status.state,'fault');
  assert.equal(exported.status.projectSnapshot.ports[0].role,'chip');
});

test('unrecognized status pauses polling and keeps hardware state uncertain', async () => {
  const app=await prepare();service(app,path=>response(path==='/api/run'?state(app):{state:'unrecognized'}));
  await app.send('run-hardware');await app.fireTimer();
  assert.equal(app.status().state,'unknown');assert.equal(app.getState().locked,true);
  assert.equal(app.timers.size,0);assert.equal(app.$('stop-hardware').disabled,false);
});

test('eight-second HTTP deadline releases busy controls without retrying an uncertain start', async () => {
  const app=await prepare();app.context.AbortController=AbortController;
  service(app,(path,options)=>new Promise((resolve,reject)=>{
    options.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});
  }));
  const pending=app.send('run-hardware');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(app.timers.size,1);assert.equal([...app.timers.values()][0].ms,8000);
  app.fireTimer();await pending;
  assert.equal(app.status().state,'unknown');assert.equal(app.$('run-hardware').disabled,true);
  assert.equal(app.$('stop-hardware').disabled,false);assert.equal(app.$('refresh-hardware').disabled,false);
  assert.match(app.$('hardware-run-output').textContent,/8 seconds/);
  assert.equal(app.requests.filter(([path])=>path==='/api/run').length,1);assert.equal(app.timers.size,0);
});

test('explicitly reading an existing real run ends a local simulation and preserves mode separation', async () => {
  const app=await prepare();service(app,()=>response(state(app)));
  service(app,()=>response({state:'idle',events:[]}));
  await app.send('run-simulation');assert.equal(app.getState().running,true);
  service(app,()=>response(state(app)));
  await app.send('refresh-hardware');
  assert.equal(app.getState().running,false);assert.equal(app.getState().hardwareActive,true);
  assert.equal(app.getRecord().status,'interrupted');
  assert.ok(app.getRecord().events.some(event=>event.kind==='interrupted'&&/two execution modes are mutually exclusive/.test(event.message)));
  assert.equal(app.requests.filter(([path])=>path==='/api/run').length,0);
});

test('HTTP reload detects the server run before allowing simulation or a second hardware start', async () => {
  let resolveStatus;
  const app=createApp({protocol:'http:',fetch:()=>new Promise(resolve=>{resolveStatus=resolve;})});
  assert.equal(app.getState().hardwareDiscovering,true);
  assert.equal(app.$('run-simulation').disabled,true);assert.equal(app.$('run-hardware').disabled,true);
  app.fire(app.$('run-simulation'),'click');assert.equal(app.getRecord(),null);
  const snapshot=app.getProject();snapshot.name='先前分頁已啟動的流程';
  resolveStatus(response(state(app,'running',{projectSnapshot:snapshot})));
  await app.ready;
  assert.equal(app.getState().hardwareDiscovering,false);assert.equal(app.getState().hardwareActive,true);
  assert.equal(app.getState().activeTab,'run');assert.equal(app.getProject().name,'Microwell assay');
  assert.match(app.$('hardware-run-output').textContent,/先前分頁已啟動的流程/);
  assert.equal(app.$('stop-hardware').disabled,false);
  assert.deepEqual(app.requests.map(([path])=>path),['/api/run-status']);
});

test('an existing server run is checked again when simulation is explicitly started', async () => {
  const app=await prepare();service(app,()=>response(state(app)));
  await app.send('run-simulation');
  assert.equal(app.getRecord(),null);assert.equal(app.getState().running,false);
  assert.equal(app.getState().hardwareActive,true);assert.equal(app.getState().activeTab,'run');
  assert.match(app.$('notice').textContent,/has an active hardware run/);
  assert.equal(app.requests.filter(([path])=>path==='/api/run').length,0);
  assert.equal(app.timers.size,1);
});

test('status recovery from unknown resumes monitoring without resending the workflow', async () => {
  const app=await prepare();service(app,path=>{if(path==='/api/run')return response(state(app));throw new Error('status connection lost');});
  await app.send('run-hardware');await app.fireTimer();
  assert.equal(app.status().state,'unknown');assert.equal(app.timers.size,0);
  service(app,()=>response(state(app)));
  await app.send('refresh-hardware');
  assert.equal(app.status().state,'running');assert.equal(app.timers.size,1);
  assert.doesNotMatch(app.$('notice').textContent,/status.*unknown/i);
  assert.equal(app.requests.filter(([path])=>path==='/api/run').length,1);
});

test('uncertain stop is not replayed, but fresh running status permits a new explicit stop request', async () => {
  const app=await prepare();let stops=0;
  service(app,path=>{
    if(path==='/api/run-stop'){stops++;if(stops===1)throw new Error('stop request lost');return response(state(app,'stopped'));}
    return response(state(app));
  });
  await app.send('run-hardware');await app.send('stop-hardware');
  assert.equal(app.status().state,'unknown');assert.equal(stops,1);assert.equal(app.timers.size,0);
  await app.send('refresh-hardware');assert.equal(stops,1);assert.equal(app.$('stop-hardware').disabled,false);
  await app.send('stop-hardware');assert.equal(stops,2);assert.equal(app.status().state,'stopped');
});

test('unreachable server at HTTP reload is shown as unknown instead of an idle apparatus', async () => {
  const app=createApp({protocol:'http:',fetch:async()=>{throw new Error('local host unavailable');}});
  await app.ready;
  assert.equal(app.getState().hardwareActive,true);assert.equal(app.$('run-simulation').disabled,true);
  assert.match(app.$('hardware-run-state').textContent,/status.*unknown/i);
  assert.equal(app.$('refresh-hardware').disabled,false);
  assert.deepEqual(app.requests.map(([path])=>path),['/api/run-status']);
});

test('standalone file mode never probes a local service while loading', async () => {
  const app=createApp();await app.ready;
  assert.deepEqual(app.requests,[]);assert.equal(app.getState().locked,false);
});

test('standalone STOP redirected by the service attaches UI monitoring to the existing workflow', async () => {
  const app=await prepare();service(app,path=>{
    assert.equal(path,'/api/stop');return response(state(app,'stopping',{command_acknowledged:false,physical_stop_confirmed:false}));
  });
  await app.send('stop-pump');
  assert.equal(app.status().state,'stopping');assert.equal(app.getState().hardwareActive,true);
  assert.equal(app.$('run-simulation').disabled,true);assert.equal(app.timers.size,1);
  assert.match(app.$('hardware-run-state').textContent,/Stop requested/);
  assert.equal(app.requests.filter(([path])=>path==='/api/stop').length,1);
  assert.equal(app.requests.filter(([path])=>path==='/api/run-stop').length,0);
});

test('stop and unknown alerts survive navigation; terminal status never restarts from a tab change', async () => {
  const app=await prepare();
  service(app,path=>response(state(app,path==='/api/run-stop'?'stopped':'running',{stopAcknowledged:true})));
  await app.send('run-hardware');
  for(const tab of ['setup','protocol','run']){
    app.document.querySelector('[data-tab="'+tab+'"]').click();
    assert.equal(app.$('stop-hardware').hidden,false);assert.equal(app.$('stop-hardware').disabled,false);
  }
  await app.send('stop-hardware');const count=app.requests.length;
  for(const tab of ['setup','protocol','run']){
    app.document.querySelector('[data-tab="'+tab+'"]').click();
    assert.equal(app.$('global-run-alert').hidden,false);
    assert.match(app.$('global-run-state').textContent,/Physical stop unconfirmed/);
    assert.match(app.$('global-run-alert').textContent,/STOP acknowledged/);
  }
  assert.equal(app.status().state,'stopped');assert.equal(app.requests.length,count);
  assert.equal(app.$('stop-hardware').disabled,true);
});

test('View run returns to unresolved hardware after an earlier completed simulation', async () => {
  const app=await prepare();service(app,()=>response({state:'idle',events:[]}));
  app.$('simulation-speed').value='1';await app.send('run-simulation');app.frame(1660);
  assert.equal(app.getRecord().status,'completed');
  for(const name of ['routing','primed','pulsed'])app.$('ack-'+name).checked=true;
  service(app,path=>response(state(app,path==='/api/run-stop'?'stopped':'running',{stopAcknowledged:true})));
  await app.send('run-hardware');await app.send('stop-hardware');
  app.document.querySelector('[data-tab="setup"]').click();app.click('view-active-run');
  assert.equal(app.$('hardware-monitor').hidden,false);assert.equal(app.$('simulation-monitor').hidden,true);
  assert.equal(app.$('global-run-alert').hidden,false);
});

test('hardware totals, names and low-flow warning remain tied to the service snapshot', async () => {
  const app=await prepare(),snapshot=app.getProject();
  snapshot.name='Completed protocol';snapshot.ports[1].name='Original sample';
  const second=snapshot.steps[2];snapshot.steps[0].flowUlMin=60;second.flowUlMin=60;
  service(app,()=>response(state(app,'completed',{projectSnapshot:snapshot,stepId:second.id,formalVolumeUl:200,displacedVolumeUl:40,warning:'Below 60 µL/min, delivery is pulsed and may be unstable. The set rate is a time average.'})));
  await app.send('refresh-hardware');
  app.change('port-name-3','Next sample');app.change('field-flowUlMin','5');
  assert.match(app.$('hardware-current-route').textContent,/P3 · Reagent 2/);
  assert.doesNotMatch(app.$('hardware-current-route').textContent,/Next sample/);
  assert.equal(app.$('hardware-volume').textContent,'200 / 200 µL');
  assert.match(app.$('hardware-displacement').textContent,/40 µL/);
  assert.equal(app.$('hardware-average-flow').textContent,'60 µL/min');
  assert.equal(app.$('hardware-warning').hidden,true);
});

test('a lost start acknowledgement remains globally unknown across tabs and locks edits', async () => {
  const app=await prepare();service(app,()=>{throw new Error('lost acknowledgement');});
  await app.send('run-hardware');
  for(const tab of ['setup','protocol','run']){
    app.document.querySelector('[data-tab="'+tab+'"]').click();
    assert.equal(app.$('global-run-alert').hidden,false);
    assert.match(app.$('global-run-alert').textContent,/Device status unknown/);
    assert.equal(app.$('port-name-2').disabled,true);assert.equal(app.$('stop-hardware').disabled,false);
  }
  assert.equal(app.requests.filter(([path])=>path==='/api/run').length,1);
});

test('an unknown new start cannot reuse the preceding STOP receipt or position', async ()=>{
  const app=await prepare();
  service(app,()=>response(state(app,'stopped',{stopAcknowledged:true})));
  await app.send('run-hardware');
  assert.equal(app.status().stopAcknowledged,true);
  for(const name of ['routing','primed','pulsed'])app.$('ack-'+name).checked=true;
  service(app,()=>{throw new Error('lost response');});
  await app.send('run-hardware');
  assert.equal(app.status().state,'unknown');
  assert.equal(app.status().stopAcknowledged,undefined);
  assert.equal(app.status().runId,undefined);
  assert.doesNotMatch(app.$('hardware-run-output').textContent,/98 µL|STOP acknowledgement: Received/);
});

test('a delayed start reply cannot replace a cancelled job when STOP arrived first', async ()=>{
  const app=await prepare();
  let resolveStart, startId;
  app.context.fetch=async(path,options)=>{
    if(path==='/api/info')return response({token:'test',capabilities:['start_interlock']});
    if(path==='/api/run'){
      startId=JSON.parse(options.body).startId;
      return new Promise(resolve=>{resolveStart=resolve;});
    }
    assert.equal(path,'/api/run-stop');
    assert.equal(JSON.parse(options.body).startId,startId);
    return response({state:'idle',events:[]});
  };
  const pending=app.send('run-hardware');
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(startId);
  assert.equal(app.$('stop-hardware').disabled,false);
  await app.send('stop-hardware');
  resolveStart(response({error:'This start request was already used or cancelled.'},409));
  await pending;
  assert.equal(app.status().state,'idle');
  assert.equal(app.getState().locked,false);
  assert.match(app.$('notice').textContent,/cancelled/);
  assert.equal(app.timers.size,0);
});

test('after a launcher restart historical readbacks never borrow a route or total from the draft',async()=>{
  const app=await prepare();
  const p=app.getProject();
  service(app,()=>response({state:'fault',runId:'interrupted',restarted:true,recoveryRequired:true,
    stepId:p.steps[0].id,formalVolumeUl:9,valvePort:1,pumpPositionUl:37,stopWritePrevented:true,events:[]}));
  await app.send('refresh-hardware');
  assert.equal(app.$('hardware-volume').textContent,'9 µL');
  assert.equal(app.$('hardware-average-flow').textContent,'—');
  assert.equal(app.$('hardware-current-route').textContent,'No active protocol snapshot');
  assert.ok(!app.$('hardware-run-output').textContent.includes(p.ports[0].name));
  assert.match(app.$('recovery-report').textContent,/STOP write blocked/);
  assert.match(app.$('recovery-report').textContent,/37 µL/);
});
