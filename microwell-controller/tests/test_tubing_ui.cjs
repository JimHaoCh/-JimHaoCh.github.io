'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./dom_helper.cjs');
const Core = require('../web/core.js');
const key = 'microwell-flow-project-v1';
const tab = (app, name) => app.document.querySelector('[data-tab="'+name+'"]').click();

test('tube shortcut uses the selected step, matches reassigned port roles and preserves each physical length', () => {
  const project = Core.defaultProject();
  project.ports.find(p => p.id === 5).role = 'chip';
  project.steps[0].chipPort = 5;
  project.steps[0].sourcePort = 4;
  project.hardware.tubing = {innerDiameterMm:0.8, commonCm:5, portsCm:{1:15,4:10,5:5}};
  const app = createApp({storage:{[key]:Core.serialize(project)}});
  app.click('view-tubing');
  assert.equal(app.getState().activeTab, 'tubing');
  assert.equal(app.$('tube-route').value, '4');
  assert.equal(app.$('tube-destination').value, '5');
  assert.equal(app.$('tube-total').textContent, '100.53 µL');
  app.change('tube-destination', '1');
  assert.equal(app.$('tube-total').textContent, '150.80 µL');
  app.change('tube-outlet', '18');
  app.change('tube-destination', '5');
  assert.equal(app.$('tube-outlet').value, '5');
  assert.deepEqual(app.getProject().hardware.tubing.portsCm, {1:18,4:10,5:5});
  assert.deepEqual(app.getProject().steps, project.steps);
  app.click('tube-back');
  app.document.querySelectorAll('.clip-select')[1].click();
  app.click('view-tubing');
  assert.equal(app.$('tube-route').value, '7');
  assert.equal(app.$('tube-destination').value, '8');
  assert.equal(app.$('tube-outlet').value, '');
  assert.equal(app.requests.length, 0);
});

test('reject invalid diameter or length on commit, keep saved data and translate validation feedback', () => {
  const app = createApp();
  tab(app, 'tubing');
  app.change('tube-source','15');
  const draft = app.storage.get(key);
  for (const [name,value] of [['tube-id',''],['tube-id','0'],['tube-common','-1'],['tube-source','-4'],['tube-id','1e290']]) {
    app.change(name,value);
    assert.equal(app.$('tube-error').hidden,false);
    assert.match(app.$('tube-error').textContent,/Previous value restored/);
    assert.equal(app.storage.get(key),draft);
    assert.equal(app.$('tube-source').value,'15');
    assert.equal(app.$('tube-id').value,'0.8');
  }
  app.click('lang-zh');
  assert.match(app.$('tube-error').textContent,/還原/);
  app.change('tube-source','0');
  assert.equal(app.$('tube-error').hidden,true);
  assert.equal(app.$('tube-source-volume').textContent,'0.00');
  app.change('tube-source','');
  assert.equal(app.$('tube-source-volume').textContent,'—');
});

test('a missing route does not silently select an unrelated port', () => {
  const app = createApp();
  app.change('port-role-1','unused');
  app.change('port-role-8','unused');
  tab(app,'tubing');
  assert.equal(app.$('tube-no-route').hidden,false);
  assert.equal(app.$('tube-layout').hidden,true);
  app.click('tube-setup');
  assert.equal(app.getState().activeTab,'setup');
  app.change('port-role-8','waste');
  tab(app,'tubing');
  assert.equal(app.$('tube-route').value,'7');
  assert.equal(app.$('tube-destination').value,'8');
});

test('a long path flags usable capacity, while a large union of short paths does not', () => {
  const app = createApp();
  app.change('usable-capacity','100');
  tab(app,'tubing');
  app.change('tube-source','10');
  app.change('tube-common','5');
  app.change('tube-outlet','10');
  assert.equal(app.$('tube-total').textContent,'125.66 µL');
  assert.equal(app.$('tube-capacity').hidden,true);
  app.change('tube-outlet','15');
  assert.equal(app.$('tube-capacity').hidden,false);
  app.change('tube-common','');
  assert.equal(app.$('tube-capacity').hidden,true);
});

test('tube edits are locked during simulation, including a programmatic change', () => {
  const app = createApp();
  app.click('run-simulation');
  assert.equal(app.getState().running,true);
  const before = app.getProject();
  tab(app,'tubing');
  for (const id of ['tube-id','tube-source','tube-common','tube-outlet','tube-undo','tube-redo'])
    assert.equal(app.$(id).disabled,true);
  app.change('tube-source','20');
  assert.deepEqual(app.getProject(),before);
  assert.equal(app.getState().running,true);
  app.click('stop-simulation');
  assert.equal(app.$('tube-source').disabled,false);
  assert.equal(app.requests.length,0);
});
