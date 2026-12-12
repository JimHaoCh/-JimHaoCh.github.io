'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../web/core.js');

const prime = (settings = {}) => ({
  id: 'prime-1', type: 'prime', sourcePort: 2, wastePort: 8,
  volumeUl: 603, strokeUl: 250, flowUlMin: 120, ...settings
});

test('a multi-stroke prime empties each stroke into P8 with an exact final partial stroke', () => {
  const project = core.defaultProject();
  const original = core.serialize(project);
  const step = prime();
  const plan = core.compilePrime(project, step);
  assert.deepEqual(plan.strokes, [250, 250, 103]);
  assert.equal(plan.actions.length, 12);
  assert.equal(new Set(plan.actions.map(a => a.id)).size, 12);
  for (const [index, amount] of plan.strokes.entries()) {
    const group = plan.actions.slice(index * 4, index * 4 + 4);
    assert.deepEqual(group.map(a => [a.type, a.portId]), [
      ['select', 2], ['aspirate', 2], ['select', 8], ['dispense', 8]
    ]);
    for (const action of group) {
      assert.equal(action.stepId, step.id);
      assert.equal(action.phase, 'prime');
      assert.equal(action.primeIndex, index + 1);
      assert.equal(action.primeCount, 3);
      assert.equal(action.primeStrokeUl, amount);
      assert.equal(core.deliveryAt(action, action.durationSec).formalDeliveredUl, 0);
      assert.equal(core.deliveryAt(action, action.durationSec).transitionDeliveredUl, 0);
    }
    const [, draw,, eject] = group;
    for (const action of [draw, eject]) {
      assert.equal(action.volumeUl, amount);
      assert.equal(action.flowUlMin, 120);
      assert.equal(action.deliveryMode, 'continuous');
      assert.equal(action.durationSec, amount / 2);
      const halfway = core.deliveryAt(action, action.durationSec / 2);
      assert.equal(halfway.pistonUl, amount / 2);
      assert.equal(halfway.phase, 'prime');
    }
    assert.equal(core.deliveryAt(draw, 0).pistonUl, 0);
    assert.equal(core.deliveryAt(draw, draw.durationSec).pistonUl, amount);
    assert.equal(core.deliveryAt(eject, 0).pistonUl, amount);
    assert.equal(core.deliveryAt(eject, eject.durationSec).pistonUl, 0);
  }
  assert.equal(plan.volumeBasis, 'nominal-piston');
  assert.equal(plan.totalSeconds, 603);
  assert.equal(plan.excludesValveTime, true);
  assert.equal(plan.totalDoseUl, 0);
  assert.equal(plan.totalTransitionUl, 0);
  assert.equal(plan.totalWasteUl, 603);
  assert.deepEqual(plan.perPortConsumption, {1:0, 2:603, 3:0, 4:0, 5:0, 6:0, 7:0, 8:0});
  assert.ok(plan.warnings.some(w => w.code === 'PRIME_TRAVEL'));
  assert.equal(core.serialize(project), original);
  assert.deepEqual(plan.projectSnapshot.steps, [step]);
  step.sourcePort = 6;
  project.ports[1].name = 'Edited';
  assert.equal(plan.projectSnapshot.steps[0].sourcePort, 2);
  assert.equal(plan.projectSnapshot.ports[1].name, 'Reagent 1');
  assert.ok(Object.isFrozen(plan.projectSnapshot.steps[0]));
});

test('all valid source IDs and both rates support exact multiples, short strokes and the 100-stroke bound', () => {
  const project = core.defaultProject();
  project.hardware.usableCapacityUl = 201.5;
  project.ports.reverse();
  for (let sourcePort = 2; sourcePort <= 7; sourcePort++) {
    for (const flowUlMin of [60, 120]) {
      for (const volumeUl of [1, 200, 201, 202, 402, 20100]) {
        const plan = core.compilePrime(project, prime({sourcePort, flowUlMin, volumeUl, strokeUl:201}));
        assert.equal(plan.strokes.length, Math.ceil(volumeUl / 201));
        assert.ok(plan.strokes.every(v => Number.isInteger(v) && v > 0 && v <= 201));
        assert.equal(plan.strokes.reduce((a,b) => a+b), volumeUl);
        assert.equal(plan.actions.length, plan.strokes.length * 4);
        assert.equal(plan.actions.at(-1).portId, 8);
        assert.equal(plan.perPortConsumption[sourcePort], volumeUl);
        assert.equal(plan.totalSeconds, 120 * volumeUl / flowUlMin);
      }
    }
  }
});

test('prime cannot enter a protocol, bypass the single-fill limit or append a subsequent delivery', () => {
  const project = core.defaultProject();
  const infusion = project.steps[0];
  infusion.volumeUl = 251;
  for (const steps of [[], [infusion], [{id:'x', type:'invalid'}]]) {
    project.steps = steps;
    assert.throws(() => core.compile(project));
    const plan = core.compilePrime(project, prime());
    assert.ok(plan.actions.every(a => a.phase === 'prime' && a.portId !== 1));
    assert.deepEqual(plan.projectSnapshot.steps, [prime()]);
    assert.throws(() => core.compile(project));
  }
  for (const steps of [[prime()], [prime(), ...core.defaultProject().steps]]) {
    project.steps = steps;
    assert.ok(core.validate(project).errors.some(error => error.code === 'STEP_TYPE'));
    assert.throws(() => core.compile(project, true), /not supported/);
    assert.throws(() => core.serialize(project), /not supported/);
    assert.throws(() => core.parse(JSON.stringify(project)), /not supported/);
  }
});

test('priming refuses malformed fields, unsafe routing and quantities outside register or cycle limits', () => {
  const project = core.defaultProject();
  for (const step of [null, [], {}, prime({type:'wash'}), prime({id:' '}), prime({id:'a'.repeat(129)}),
    prime({chipPort:1}), prime({strokes:[10,500]}), prime({actions:[]}), prime({aspirateFlowUlMin:120})]) {
    assert.throws(() => core.compilePrime(project, step));
  }
  for (const key of Object.keys(prime())) {
    const step = prime();
    delete step[key];
    assert.throws(() => core.compilePrime(project, step));
  }
  for (const [key, invalid] of Object.entries({
    sourcePort:[1, 8, 9, '2', 2.1], wastePort:[1, 2, 7, '8'],
    volumeUl:[0, -1, 0.5, 25001, 1e300, '100'], strokeUl:[0, -1, 2.5, 251, '250'],
    flowUlMin:[1, 59.99, 61, 180, '60']
  })) {
    for (const value of [...invalid, true, false, null, NaN, Infinity, {}, []]) {
      assert.throws(() => core.compilePrime(project, prime({[key]:value})));
    }
  }
  project.hardware.usableCapacityUl = 125.9;
  assert.throws(() => core.compilePrime(project, prime({volumeUl:1, strokeUl:126})), /stroke/);
  assert.throws(() => core.compilePrime(project, prime({volumeUl:101, strokeUl:1})), /100 strokes/);
});

test('physical mapping and hardware validation still apply when the experimental timeline is empty', () => {
  for (const change of [
    p => {p.ports[0].role = 'reagent';},
    p => {p.ports[1].role = 'chip';},
    p => {p.ports[1].role = 'unused';},
    p => {p.ports[7].role = 'chip';},
    p => {p.ports[7].id = 6;},
    p => {p.ports[1].name = '';},
    p => {p.ports[3].name = p.ports[2].name;},
    p => {p.hardware.capacityUl = 500;},
    p => {p.hardware.usableCapacityUl = 251;},
    p => {p.hardware.valve.address = 127;},
    p => {p.hardware.pump.baudrate = 900;},
    p => {p.hardware.tubing = {innerDiameterMm:0, portsCm:{}};}
  ]) {
    const project = core.defaultProject();
    project.steps = [];
    change(project);
    const sourcePort = project.ports[0].role === 'reagent' ? 1 : 2;
    assert.throws(() => core.compilePrime(project, prime({sourcePort})));
  }
});
