'use strict';
/* Exercise the actual UI accounting and boundary routines without a browser. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Core = require('../web/core.js');
const source = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');
const start = source.indexOf('  function advanceAction(');
const end = source.indexOf('  function tick(', start);
assert.ok(start >= 0 && end > start, 'UI accounting routines must remain discoverable for verification');
const routines = source.slice(start, end);

function context(compiled) {
  const ctx = {
    Core,
    run: { compiled, index: 0, elapsedAction: 0, elapsed: 0, piston: 0, dose: 0,
      actionStartPiston: 0, actionStartDose: 0, completedSteps: [], running: true,
      paused: false, pauseRequested: false, actionStarted: true },
    lastRecord: { status: 'running' },
    events: [],
    logEvent(kind, message, extra) { ctx.events.push({ kind, message, extra }); },
    renderClips() {},
    renderLocks() {}
  };
  vm.createContext(ctx);
  vm.runInContext(routines, ctx);
  return ctx;
}

test('UI formal volume starts after front displacement in one pulsed logical delivery action', () => {
  const compiled = Core.compile(Core.defaultProject());
  const action = compiled.actions.find(item => item.phase === 'delivery' && item.type === 'dispense');
  const ctx = context(compiled);
  ctx.run.actionStartPiston = 120;
  ctx.advanceAction(action, 119);
  assert.equal(ctx.run.dose, 0);
  ctx.advanceAction(action, 1);
  assert.equal(ctx.run.dose, 0);
  ctx.advanceAction(action, 300);
  assert.equal(ctx.run.dose, 50);
  assert.equal(ctx.run.piston, 50);
  ctx.advanceAction(action, 300);
  assert.equal(ctx.run.dose, 100);
  assert.equal(ctx.run.piston, 0);
  assert.equal(ctx.run.elapsedAction, 720);
});

test('UI wash and conditioning never increase formal chip dose', () => {
  const project = Core.defaultProject();
  project.steps[2].conditioningUl = 30;
  project.steps[2].conditioningCycles = 1;
  const compiled = Core.compile(project);
  for (const phase of ['wash', 'conditioning']) {
    const action = compiled.actions.find(item => item.phase === phase && item.type === 'dispense');
    const ctx = context(compiled);
    ctx.run.dose = 100;
    ctx.run.actionStartDose = 100;
    ctx.run.actionStartPiston = action.volumeUl;
    ctx.advanceAction(action, action.durationSec);
    assert.equal(ctx.run.dose, 100);
    assert.equal(ctx.run.piston, 0);
  }
});

test('UI pause waits through preparation and the full pulsed delivery, then stops before next step', () => {
  const compiled = Core.compile(Core.defaultProject());
  const ctx = context(compiled);
  ctx.run.pauseRequested = true;
  for (let i = 0; i < 3; i++) {
    ctx.run.index = i;
    ctx.finishAction(compiled.actions[i]);
    assert.equal(ctx.run.running, true, 'preparation/selection must not satisfy the step boundary');
    assert.equal(ctx.run.paused, false);
  }
  ctx.run.index = 3;
  ctx.finishAction(compiled.actions[3]);
  assert.equal(ctx.run.running, false);
  assert.equal(ctx.run.paused, true);
  assert.equal(ctx.run.index, 4);
  assert.equal(ctx.run.actionStarted, false, 'next step must not begin before resume');
  assert.equal(ctx.lastRecord.status, 'paused');
  assert.equal(ctx.run.completedSteps.length, 1);
  assert.equal(ctx.run.completedSteps[0], compiled.projectSnapshot.steps[0].id);
});
