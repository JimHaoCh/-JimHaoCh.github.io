'use strict';
// Exercise user actions against an in-memory HTTP fixture. No serial ports open.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./dom_helper.cjs');

const adapter = (port, serial_number) => ({
  port, serial_number, vid: 1027, pid: 24577, hardware_id: 'USB VID:PID=0403:6001',
  location: '1-' + port.slice(3), address: 128, baudrate: 9600
});
const pair = { pump: adapter('COM5', 'P1'), valve: adapter('COM6', 'V1') };
const idle = {state:'idle', recoveryRequired:false, events:[]};
const fault = {
  state:'fault', runId:'interrupted', recoveryRequired:true, valvePort:1, pumpPositionUl:97,
  physicalStopConfirmed:false, error:'The valve position changed or could not be verified. Further actions were cancelled.'
};
const response = (data, status=200) => ({ok:status===200,status,json:async()=>data});

async function setup({status=idle, ports=[pair.valve,pair.pump], storage, language='en'}={}){
  const requests=[];
  const replies={
    '/api/info':{token:'local'},
    '/api/run-status':status,
    '/api/ports':{ports},
    '/api/pair':pair,
    '/api/recover':idle,
    '/api/run':{state:'running',runId:'new-run',events:[]}
  };
  const app=createApp({protocol:'http:',language,storage,fetch:async (path,options)=>{
    if(options?.body)requests.push({path,body:JSON.parse(options.body),token:options.headers['X-Microwell-Token']});
    return response(replies[path],replies[path]?.rejected?400:200);
  }});
  await app.ready;
  app.posted=requests;
  app.replies=replies;
  app.send=async id=>Promise.all(app.fire(app.$(id),'click').pending);
  app.wire=mode=>{
    for(const input of app.document.querySelectorAll('input[name="bus-mode"]'))input.checked=input.value===mode;
    app.fire(app.document.querySelector('input[name="bus-mode"]:checked'),'change');
  };
  app.confirmStart=()=>{for(const name of ['routing','primed','pulsed'])app.$('ack-'+name).checked=true;};
  app.confirmRecovery=()=>{
    app.$('ack-recovery').checked=true;
    app.fire(app.$('ack-recovery'),'change');
  };
  return app;
}

test('one explicit read-only pairing applies returned roles, preserves metadata and verifies at start',async()=>{
  const app=await setup({language:'zh-TW'});
  await app.send('pair-usb');
  assert.equal(app.posted.length,1);
  assert.equal(app.posted[0].path,'/api/pair');
  assert.equal(app.posted[0].token,'local');
  assert.deepEqual(app.posted[0].body.ports,['COM6','COM5']);
  assert.equal(app.$('pump-port').value,'COM5');
  assert.equal(app.$('valve-port').value,'COM6');
  assert.match(app.$('pump-adapter').textContent,/序號 P1/);
  assert.match(app.$('pairing-result').textContent,/設備身分已核對/);
  app.click('lang-en');
  assert.equal(app.$('pump-port').value,'COM5');
  assert.match(app.$('pump-adapter').textContent,/USB location 1-5/);
  const saved=await setup({storage:Object.fromEntries(app.storage)});
  assert.deepEqual(saved.getProject().hardware.usbPairing,pair);
  assert.equal(saved.$('pump-probe-state').textContent,'Not checked');
  assert.deepEqual(saved.posted,[]);
  saved.confirmStart();
  await saved.send('run-hardware');
  assert.equal(saved.posted[0].body.wiring,'isolated');
  assert.deepEqual(saved.posted[0].body.project.hardware.usbPairing,pair);
});

test('USB discovery ignores non-USB serial ports and requires manual selection for ambiguous sets',async()=>{
  const app=await setup({ports:[{port:'COM1',vid:null,pid:null},pair.valve,pair.pump,adapter('COM9','aux')]});
  await app.send('pair-usb');
  assert.deepEqual(app.posted,[]);
  assert.match(app.$('pairing-result').textContent,/different serial ports/);
  app.change('valve-port','COM5');
  await app.send('pair-usb');
  assert.deepEqual(app.posted,[]);
  app.change('pump-port','COM6');
  await app.send('pair-usb');
  assert.deepEqual(app.posted[0].body.ports,['COM6','COM5']);
  assert.equal(app.$('pump-port').value,'COM5');
  app.change('pump-address','17');
  assert.equal(app.getProject().hardware.usbPairing,undefined);
  assert.equal(app.$('pairing-result').hidden,true);
  assert.equal(app.$('valve-probe-state').textContent,'Not checked');
  const two=await setup({ports:[{port:'COM1',vid:null,pid:null},pair.valve,pair.pump]});
  await two.send('pair-usb');
  assert.deepEqual(two.posted[0].body.ports,['COM6','COM5']);
});

test('pairing errors retain previous settings without claiming a verified identity or starting motion',async()=>{
  const app=await setup();
  await app.send('pair-usb');
  const previous=app.getProject();
  app.replies['/api/pair']={pump:pair.valve,valve:pair.valve};
  await app.send('pair-usb');
  assert.deepEqual(app.getProject(),previous);
  assert.equal(app.$('pump-probe-state').textContent,'Not checked');
  assert.match(app.$('pairing-result').textContent,/Unexpected device identity/);
  app.click('lang-zh');
  assert.match(app.$('pairing-result').textContent,/設備身分不符/);
  assert.deepEqual(app.posted.map(r=>r.path),['/api/pair','/api/pair']);
});

test('independent ports must differ even with different addresses; shared mode retains one-bus operation',async()=>{
  const app=await setup();
  await app.send('pair-usb');
  app.wire('shared');
  assert.equal(app.getProject().hardware.usbPairing,undefined);
  assert.equal(app.$('pair-usb').disabled,true);
  app.change('valve-port','com5');
  app.change('pump-address','17');
  app.wire('isolated');
  app.confirmStart();
  await app.send('run-hardware');
  assert.equal(app.posted.length,1);
  assert.match(app.$('notice').textContent,/different serial ports/);
  app.wire('shared');
  app.confirmStart();
  await app.send('run-hardware');
  assert.equal(app.posted[1].body.wiring,'shared');
  assert.equal(app.posted[1].path,'/api/run');
});

test('fault hides outdated readbacks, drops the sleep claim and blocks a new hardware start',async()=>{
  const app=await setup({status:{state:'running',runId:fault.runId,pumpAgeSeconds:0.2,valveAgeSeconds:0.13,
    valvePort:1,sleepProtected:true,events:[]}});
  assert.equal(app.$('pump-age').textContent,'0.2 s');
  assert.equal(app.$('valve-age').textContent,'0.13 s');
  assert.equal(app.$('sleep-protection').hidden,false);
  app.replies['/api/run-status']={...fault,faultDevice:'valve',error:'The device response timed out or its frame is incomplete.'};
  await app.send('refresh-hardware');
  for(const id of ['hardware-error','global-run-alert'])assert.match(app.$(id).textContent,/Valve · The device response timed out/);
  app.click('lang-zh');
  for(const id of ['hardware-error','global-run-alert'])assert.match(app.$(id).textContent,/切換閥 · 設備回覆逾時/);
  app.replies['/api/run-status'].faultDevice='pump';
  await app.send('refresh-hardware');
  for(const id of ['hardware-error','global-run-alert'])assert.match(app.$(id).textContent,/幫浦 · 設備回覆逾時/);
  app.click('lang-en');
  assert.equal(app.$('hardware-active-port').textContent,'Readback unconfirmed');
  assert.equal(app.$('pump-age').textContent,'Unconfirmed');
  assert.equal(app.$('sleep-protection').hidden,true);
  assert.match(app.$('hardware-run-output').textContent,/Last valve reading/);
  assert.equal(app.$('run-hardware').disabled,true);
  assert.equal(app.$('stop-pump').disabled,false);
  assert.equal(app.$('probe-valve').disabled,false);
  app.confirmStart();
  await app.send('run-hardware');
  assert.deepEqual(app.posted,[]);
});

test('recovery after restart requires new operator confirmation and successful read-only verification',async()=>{
  const app=await setup({status:fault,language:'zh-TW'});
  assert.equal(app.getState().activeTab,'setup');
  assert.match(app.$('global-run-alert').textContent,/閥位改變/);
  assert.equal(app.$('open-recovery').hidden,false);
  assert.equal(app.$('recover-hardware').disabled,true);
  await app.send('recover-hardware');
  assert.deepEqual(app.posted,[]);
  await app.send('pair-usb');
  app.confirmRecovery();
  app.click('lang-en');
  assert.equal(app.$('ack-recovery').checked,true);
  app.replies['/api/recover']={rejected:true,error:'USB pairing changed. Pair the adapters again before starting.'};
  await app.send('recover-hardware');
  assert.equal(app.$('ack-recovery').checked,false);
  assert.equal(app.$('run-hardware').disabled,true);
  assert.match(app.$('recovery-feedback').textContent,/USB pairing changed/);
  app.replies['/api/recover']=idle;
  app.confirmRecovery();
  await app.send('recover-hardware');
  assert.equal(app.$('run-hardware').disabled,false);
  assert.equal(app.$('recovery-panel').hidden,true);
  assert.deepEqual(app.posted.map(r=>r.path),['/api/pair','/api/recover','/api/recover']);
  const recovery=app.posted.at(-1).body;
  assert.equal(recovery.confirmed,true);
  assert.equal(recovery.wiring,'isolated');
  assert.deepEqual(recovery.usbPairing,pair);
});

test('offline planning never attempts USB pairing or recovery',async()=>{
  const app=createApp();
  await app.ready;
  for(const id of ['pair-usb','recover-hardware']){
    assert.equal(app.$(id).disabled,true);
    await Promise.all(app.fire(app.$(id),'click').pending);
  }
  assert.deepEqual(app.requests,[]);
});
