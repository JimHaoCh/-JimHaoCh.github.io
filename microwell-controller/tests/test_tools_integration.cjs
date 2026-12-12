'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createApp}=require('./dom_helper.cjs');
const tab=(app,name)=>app.document.querySelector('[data-tab="'+name+'"]').click();

test('tubing opens the matching route only; preflight warns when a different length invalidates a measurement',()=>{
  const app=createApp();
  const steps=app.getProject().steps;
  tab(app,'tubing');
  app.change('tube-route','4');
  assert.equal(app.$('tube-tools').disabled,true);
  app.change('tube-route','3');
  app.change('tube-outlet','10');
  app.click('tube-tools');
  assert.equal(app.$('cal-step').value,steps[2].id);
  app.change('cal-first','34');app.change('cal-stable','51.4');app.click('cal-save');
  app.click('cal-apply');
  assert.equal(app.getProject().steps[2].transitionUl,52);
  assert.equal(app.getProject().steps[0].transitionUl,steps[0].transitionUl);
  tab(app,'tubing');app.change('tube-outlet','15');
  tab(app,'protocol');app.click('review-run');
  assert.match(app.$('route-notes').textContent,/Step 3 .*Calibration settings have changed/);
  assert.equal(app.getProject().steps[2].transitionUl,52);
});

test('new experiment preserves calibration attribution but resets all supply and waste entries; undo restores both',()=>{
  const app=createApp();
  app.change('experiment-id','Trial-1');
  app.change('experiment-chipId','C1');
  app.click('tool-rate');app.change('rate-seconds','60');app.change('rate-volume','11');app.click('rate-save');
  app.click('tool-stock');
  app.change('stock-available-2','250');app.change('stock-reserve-2','8');app.change('stock-available-8','900');
  const previous=app.getProject();
  tab(app,'protocol');app.click('new-experiment');
  const next=app.getProject();
  assert.equal(next.inventory,undefined);
  assert.deepEqual(next.calibration,previous.calibration);
  assert.equal(next.calibration.flow[0].experimentId,'Trial-1');
  assert.equal(next.calibration.flow[0].chipId,'C1');
  app.click('undo');
  assert.deepEqual(app.getProject(),previous);
});

test('changed previous chip source invalidates the next reading even with a wash in between',()=>{
  const app=createApp();
  app.click('tool-dead');
  app.change('cal-step',app.getProject().steps[2].id);
  app.change('cal-first','11');app.change('cal-stable','31');app.click('cal-save');
  assert.equal(app.$('cal-apply').disabled,false);
  tab(app,'protocol');app.change('field-sourcePort','4');
  app.click('tool-dead');
  assert.equal(app.$('cal-apply').disabled,true);
  assert.equal(app.$('cal-state').classList.contains('cal-caution'),true);
  assert.deepEqual(app.requests,[]);
});
