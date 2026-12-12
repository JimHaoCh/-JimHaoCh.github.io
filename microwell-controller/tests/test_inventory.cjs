'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const Core=require('../web/core.js');
const inventory=require('../web/inventory.js');
const plan=()=>Core.defaultProject();
const prime=(volumeUl=270)=>({id:'segmented',type:'prime',sourcePort:2,wastePort:8,
  volumeUl,strokeUl:250,flowUlMin:60});
const fill=(project,id,availableUl,reserveUl=null)=>{
  const {name,role}=project.ports.find(port=>port.id===id);
  project.inventory??={};
  project.inventory[id]={name,role,availableUl,reserveUl};
};
const at=(compiled,id,extra)=>inventory.estimate(compiled,extra).find(row=>row.id===id);

test('inventory schema accepts explicit zero and unknown, rejects invalid rows, roles, names and amounts',()=>{
  const p=plan();
  fill(p,2,0);fill(p,3,null,10);fill(p,8,null);
  assert.equal(inventory.valid(p.inventory),true);
  const entry=p.inventory[2];
  for(const invalid of [[],null,1,'2',{'9':entry},{'02':entry},{'1':{}},{'2':null},{'8':{...p.inventory[8],reserveUl:0}}]){
    assert.equal(inventory.valid(invalid),false);
  }
  for(const patch of [{name:'   '},{name:'💧'.repeat(33)},{name:'\ud800'},{availableUl:NaN},{availableUl:Infinity},
      {availableUl:Number.MAX_SAFE_INTEGER+1},{reserveUl:'1'},{reserveUl:-1},{role:'chip'},{extra:2}]){
    assert.equal(inventory.valid({2:{...entry,...patch}}),false);
  }
});

test('unknown stock is advisory; zero at a used port blocks only that job, untouched ports stay idle',()=>{
  const p=plan();
  const untouched=Core.compile(p);
  assert.equal(inventory.check(untouched),true);
  assert.equal(at(untouched,2).left,null);
  fill(p,2,null,2);fill(p,4,0,20);
  assert.equal(inventory.check(Core.compile(p)),true);
  assert.equal(at(Core.compile(p),4).state,'unused');
  fill(p,2,0);
  assert.equal(inventory.check(Core.compile(p)),false);
  assert.equal(at(Core.compile(p),2).free,-120);
  assert.equal(inventory.check(untouched),true);
});

test('supply covers target plus transition, conditioning and repeated wash with separate direct waste ports',()=>{
  const p=plan();
  p.ports[3].role='waste';
  Object.assign(p.steps[0],{conditioningUl:12,conditioningCycles:3,wastePort:4});
  p.steps[1].cycles=2;
  fill(p,2,161.25,5.25);fill(p,7,200);fill(p,4,36);fill(p,8,200);
  const compiled=Core.compile(p);
  assert.deepEqual([2,3,4,7,8].map(id=>at(compiled,id).planned),[156,120,36,200,200]);
  assert.equal(at(compiled,2).left,5.25);
  assert.equal(at(compiled,2).free,0);
  assert.equal(inventory.check(compiled),true);
  fill(p,2,161.24,5.25);
  assert.equal(inventory.check(Core.compile(p)),false);
  fill(p,2,172,2);fill(p,8,199.99);
  assert.equal(inventory.check(Core.compile(p)),false);
  assert.equal(inventory.check(compiled),true);
});

test('a renamed or repurposed port invalidates the inventory assumption instead of applying it to a new source',()=>{
  const p=plan();
  fill(p,2,0);
  p.ports[1].name='Other liquid';
  const c=Core.compile(p);
  assert.equal(at(c,2).stale,true);
  assert.equal(at(c,2).available,null);
  assert.equal(inventory.check(c),true);
  p.inventory[2].name=p.ports[1].name;
  p.inventory[2].role='wash';
  assert.equal(at(Core.compile(p),2).state,'unknown');
});

test('priming checks its own planned strokes while combined totals remain advisory, even with an invalid draft',()=>{
  const p=plan();
  fill(p,2,300,10);fill(p,8,350);
  const before=JSON.stringify(p);
  const c=Core.compilePrime(p,prime()),next=Core.compile(p);
  assert.equal(inventory.check(c),true);
  assert.equal(at(c,2).free,20);
  assert.equal(at(c,8).planned,270);
  assert.equal(at(c,2,next).planned,390);
  assert.equal(at(c,2,next).free,-100);
  assert.equal(at(c,8,next).free,-20);
  assert.equal(JSON.stringify(p),before);
  assert.equal(inventory.check(Core.compilePrime(p,prime(291))),false);
  p.steps=[];
  assert.equal(inventory.check(Core.compilePrime(p,prime())),true);
  fill(p,8,269);
  assert.equal(inventory.check(Core.compilePrime(p,prime())),false);
});

const {createApp}=require('./dom_helper.cjs');
function openStock(app){
  app.document.querySelector('[data-tab="tools"]').click();
  app.click('tool-stock');
}

test('supply UI commits per-port values, shows deficits, allows undo and never decrements during simulation',()=>{
  const app=createApp();
  openStock(app);
  assert.equal(app.$('stock-summary').dataset.state,'unknown');
  app.change('stock-available-2','128');
  app.change('stock-reserve-2','12');
  assert.equal(app.$('stock-row-2').dataset.state,'short');
  assert.equal(app.$('stock-left-2').textContent,'8');
  assert.match(app.$('stock-balance-2').textContent,/Short 4 µL/);
  app.change('stock-reserve-2','-5');
  assert.equal(app.$('stock-reserve-2').value,'12');
  assert.equal(app.$('stock-error').hidden,false);
  app.click('tools-undo');
  assert.equal(app.$('stock-reserve-2').value,'');
  app.change('stock-available-3','120');
  app.change('stock-available-7','130');
  app.change('stock-available-8','100');
  assert.equal(app.$('stock-summary').dataset.state,'ok');
  const before=app.getProject().inventory;
  app.click('tools-back');app.click('run-simulation');
  assert.ok(app.$('stock-available-2').disabled);
  app.frame(3000);
  assert.equal(app.getRecord().status,'completed');
  assert.deepEqual(app.getProject().inventory,before);
  assert.deepEqual(app.getRecord().projectSnapshot.inventory,before);
  assert.deepEqual(app.requests,[]);
});

test('a hardware review highlights insufficient stock and leaves the simulation option available',async()=>{
  const app=createApp({protocol:'http:'});await app.ready;
  openStock(app);app.change('stock-available-2','115');
  app.click('tools-back');app.click('review-run');
  assert.equal(app.$('stock-review').dataset.state,'short');
  assert.match(app.$('stock-review').textContent,/P2 · short 5 µL/);
  assert.equal(app.$('run-hardware').disabled,true);
  app.click('stock-edit-review');
  assert.equal(app.$('tool-stock-body').hidden,false);
  app.change('stock-available-2','120');
  app.click('tools-back');app.click('review-run');
  assert.equal(app.$('stock-review').dataset.state,'unknown');
  app.click('review-back');assert.equal(app.$('run-simulation').disabled,false);
  assert.deepEqual(app.requests.map(req=>req[0]),['/api/run-status']);
});

test('priming shows a nonblocking combined forecast, then separately blocks an excessive priming job',async()=>{
  const app=createApp({protocol:'http:'});await app.ready;
  openStock(app);app.change('stock-available-2','100');app.change('stock-available-8','100');
  app.click('tools-back');app.click('view-tubing');app.click('tube-prime-open');
  app.change('prime-total','80');
  const acknowledge=()=>{for(const name of ['route','zero','waste']){
    const control=app.$('prime-ack-'+name);control.checked=true;app.fire(control,'change');
  }};
  acknowledge();
  assert.equal(app.$('stock-prime').dataset.state,'ok');
  assert.match(app.$('stock-prime').textContent,/Prime 80 \+ protocol 120 = 200 µL/);
  assert.match(app.$('stock-prime').textContent,/Combined plan/);
  assert.equal(app.$('prime-start').disabled,false);
  app.change('prime-total','101');
  acknowledge();
  assert.equal(app.$('stock-prime').dataset.state,'short');
  assert.equal(app.$('prime-start').disabled,true);
  assert.equal(app.$('prime-simulate').disabled,false);
  assert.deepEqual(app.requests.map(req=>req[0]),['/api/run-status']);
});
