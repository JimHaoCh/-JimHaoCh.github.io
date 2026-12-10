'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../web/core.js');

const issue = (project, code) => core.validate(project).errors.some(item => item.code === code);
const plan = () => core.defaultProject();

test('default reagent 1–Wash–reagent 2 preserves one aggregate delivery per infusion', () => {
  const project = plan();
  const compiled = core.compile(project);
  assert.equal(compiled.actions.length, 12);
  const delivery = compiled.actions.filter(item => item.type === 'dispense' && item.phase === 'delivery');
  assert.equal(delivery.length, 2);
  assert.ok(delivery.every(item => item.deliveryMode === 'pulsed'));
  assert.deepEqual(delivery.map(item => [item.volumeUl, item.transitionUl, item.formalVolumeUl]), [[120, 20, 100], [120, 20, 100]]);
  assert.equal(compiled.totalDoseUl, 200);
  assert.equal(compiled.totalTransitionUl, 40);
  assert.equal(compiled.totalWasteUl, 100);
  assert.equal(compiled.totalSeconds, 1660);
  assert.deepEqual(compiled.perPortConsumption, { 1: 0, 2: 120, 3: 120, 4: 0, 5: 0, 6: 0, 7: 100, 8: 0 });
  assert.deepEqual(project.ports.map(port => [port.id, port.role]), [
    [1, 'chip'], [2, 'reagent'], [3, 'reagent'], [4, 'reagent'], [5, 'reagent'], [6, 'reagent'], [7, 'wash'], [8, 'waste']
  ]);
  assert.equal(compiled.excludesValveTime, true);
  assert.ok(compiled.actions.filter(item => item.type === 'select').every(item => item.durationSec === 0 && item.durationKnown === false));
});

test('renaming updates labels without changing physical routing or old run snapshots', () => {
  const project = plan();
  const before = core.compile(project);
  const routing = before.actions.map(item => [item.type, item.portId]);
  project.ports[1].name = '檢體 2026-12-10 α';
  const after = core.compile(project);
  assert.deepEqual(after.actions.map(item => [item.type, item.portId]), routing);
  assert.match(after.actions[0].label, /檢體 2026-12-10 α/);
  assert.equal(before.projectSnapshot.ports[1].name, 'Reagent 1');
  assert.equal(before.actions[0].label, 'Select P2 · Reagent 1');
  assert.ok(Object.isFrozen(before.projectSnapshot.ports[1]));
  assert.throws(() => { before.projectSnapshot.ports[1].name = 'changed'; }, TypeError);
});

test('physical ports may be displayed in another order while IDs remain authoritative', () => {
  const project = plan();
  project.ports.reverse();
  assert.equal(core.compile(project).actions[0].portId, 2);
  assert.equal(core.portLabel(project, 2), 'P2 · Reagent 1');
});

test('custom chip/wash/waste allocation changes only intended physical references', () => {
  const project = plan();
  project.ports[5] = { id: 6, name: '新晶片入口', role: 'chip' };
  project.ports[0] = { id: 1, name: '', role: 'unused' };
  project.steps.filter(step => step.type === 'infuse').forEach(step => { step.chipPort = 6; });
  const delivery = core.compile(project).actions.filter(action => action.phase === 'delivery' && action.type === 'dispense');
  assert.ok(delivery.every(action => action.portId === 6));
});

test('capacity includes transition; exactly usable volume passes, overfill cannot split silently', () => {
  const project = plan();
  project.steps[0].volumeUl = 230;
  assert.equal(core.validate(project).errors.length, 0);
  project.steps[0].volumeUl = 231;
  assert.ok(issue(project, 'CAPACITY'));
  assert.throws(() => core.compile(project), /Refilling within a step is not supported/);
  project.steps[0].volumeUl = 100;
  project.hardware.usableCapacityUl = 110;
  assert.ok(issue(project, 'CAPACITY'));
  project.hardware.usableCapacityUl = 275;
  assert.ok(issue(project, 'USABLE_CAPACITY'));
});

test('finite volumes whose sum overflows are rejected by validation before compilation', () => {
  const project = plan();
  project.steps[0].volumeUl = Number.MAX_VALUE;
  project.steps[0].transitionUl = Number.MAX_VALUE;
  assert.ok(Number.isFinite(project.steps[0].volumeUl));
  assert.ok(Number.isFinite(project.steps[0].transitionUl));
  assert.ok(issue(project, 'TOTAL_VOLUME'));
  assert.throws(() => core.compile(project), error => error.name === 'WorkflowValidationError' && error.errors.some(item => item.code === 'TOTAL_VOLUME'));
});

test('removing optional wash retains front displacement and allows no waste role when unused', () => {
  const project = plan();
  project.steps.splice(1, 1);
  project.ports[7].role = 'unused';
  project.ports[7].name = '';
  const compiled = core.compile(project);
  assert.equal(compiled.actions.length, 8);
  assert.equal(compiled.totalTransitionUl, 40);
  assert.equal(compiled.totalWasteUl, 0);
  assert.equal(compiled.perPortConsumption[7], 0);
});

test('wash requires wash and waste roles and cannot point into chip', () => {
  const project = plan();
  project.ports[7].role = 'unused';
  assert.ok(issue(project, 'PORT_ROLE_MISMATCH'));
  project.ports[7].role = 'waste';
  project.steps[1].wastePort = 1;
  assert.ok(issue(project, 'PORT_ROLE_MISMATCH'));
});

test('conditioning cycles use reagent and waste before one aggregate chip delivery', () => {
  const project = plan();
  project.steps = [project.steps[0]];
  project.steps[0].conditioningUl = 30;
  project.steps[0].conditioningCycles = 2;
  const compiled = core.compile(project);
  assert.equal(compiled.actions.length, 12);
  assert.equal(compiled.perPortConsumption[2], 180);
  assert.equal(compiled.totalWasteUl, 60);
  assert.equal(compiled.actions.filter(action => action.phase === 'delivery' && action.type === 'dispense').length, 1);
  assert.deepEqual(compiled.actions.slice(0, 4).map(action => action.portId), [2, 2, 8, 8]);
  project.steps[0].conditioningUl = 0;
  assert.ok(issue(project, 'CONDITIONING_PAIR'));
});

test('formal average flows from 1 use pulses below 60 and continuous flow at or above 60', () => {
  const project = plan();
  for (const rate of [1, 10, 59.999, 60, 120]) {
    project.steps[0].flowUlMin = rate;
    assert.equal(core.validate(project).errors.length, 0);
    const action = core.compile(project).actions.find(action => action.type === 'dispense' && action.phase === 'delivery');
    assert.equal(action.deliveryMode, rate < 60 ? 'pulsed' : 'continuous');
    assert.equal(action.flowUlMin, rate);
  }
  for (const rate of [0, 0.99, '10', true]) {
    project.steps[0].flowUlMin = rate;
    assert.ok(issue(project, 'INFUSION_RATE'));
  }
});

test('used names cannot be blank or duplicated, while unused names may be blank', () => {
  const project = plan();
  project.ports[0].name = '   ';
  assert.ok(issue(project, 'PORT_NAME_EMPTY'));
  project.ports[0].name = 'Sample A';
  project.ports[1].name = 'Ｓａｍｐｌｅ Ａ';
  assert.ok(issue(project, 'PORT_NAME_DUPLICATE'));
  project.ports[1].name = 'Sample B';
  assert.equal(core.validate(project).errors.length, 0);
  project.ports[0].name = '字'.repeat(65);
  assert.ok(issue(project, 'PORT_NAME'));
});

test('bad physical IDs, step IDs and role remaps invalidate rather than reroute', () => {
  const project = plan();
  project.ports[0].id = 2;
  assert.ok(issue(project, 'PORT_ID'));
  project.ports[0].id = 1;
  project.steps[2].id = project.steps[0].id;
  assert.ok(issue(project, 'STEP_ID'));
  project.steps[2].id = 'unique';
  project.ports[0].role = 'wash';
  assert.ok(issue(project, 'PORT_ROLE_MISMATCH'));
});

test('finite numerical values and native number types are required', () => {
  for (const value of [NaN, Infinity, -Infinity, true, '100', null, -1]) {
    const project = plan();
    project.steps[0].volumeUl = value;
    assert.ok(core.validate(project).errors.length > 0);
  }
  const project = plan();
  project.steps[0].aspirateFlowUlMin = Number.MIN_VALUE;
  assert.ok(issue(project, 'DURATION_OVERFLOW'));
});

test('malformed object-valued numerical settings return validation errors without coercion', () => {
  for (const field of ['volumeUl', 'transitionUl', 'conditioningUl', 'conditioningCycles', 'flowUlMin', 'aspirateFlowUlMin']) {
    const project = plan();
    project.steps[0][field] = { toString: null, valueOf: null };
    assert.doesNotThrow(() => core.validate(project));
    assert.ok(core.validate(project).errors.length > 0);
  }
  const project = plan();
  project.hardware.pump.port = 'COM3';
  project.hardware.valve.port = { toString: null };
  assert.doesNotThrow(() => core.validate(project));
  assert.ok(issue(project, 'SERIAL_PORT'));
});

test('serialization round trip preserves Chinese names and every physical association', () => {
  const project = plan();
  project.ports[0].name = '混合樣本 <A> & 對照';
  project.steps.push({ id: 'wait-1', type: 'wait', durationSec: 60.5, label: '拍照與反應' });
  const parsed = core.parse(core.serialize(project));
  assert.deepEqual(parsed, project);
  assert.notEqual(parsed, project);
  assert.equal(core.compile(parsed).totalSeconds, 1720.5);
});

test('invalid files, prototype data and circular objects are rejected without throwing from validate', () => {
  assert.throws(() => core.parse('{broken'), /JSON/);
  assert.throws(() => core.parse('null'), /JSON object/);
  assert.throws(() => core.parse('{"format":"ne501-timeline-preview"}'), /Microwell/);
  const project = plan();
  project.version = 2;
  assert.throws(() => core.parse(JSON.stringify(project)), /version/);
  const prototype = JSON.stringify(plan()).replace('"version":1', '"version":1,"__proto__":{"x":1}');
  assert.throws(() => core.parse(prototype), /disallowed/);
  const circular = plan(); circular.self = circular;
  assert.equal(core.validate(circular).errors[0].code, 'JSON_DATA');
  assert.throws(() => core.parse(' '.repeat(2 * 1024 * 1024 + 1)), /2 MiB/);
});

test('shared serial address is a hardware warning, not a block on offline planning', () => {
  const project = plan();
  project.hardware.pump.port = 'COM3';
  project.hardware.valve.port = 'com3';
  assert.equal(core.validate(project).errors.length, 0);
  assert.ok(core.validate(project).warnings.some(item => item.code === 'SHARED_ADDRESS'));
  assert.ok(core.compile(project).warnings.some(item => item.code === 'HARDWARE_UNVERIFIED'));
});

test('oversized loop expansion and invalid loop count are rejected', () => {
  const project = plan();
  project.steps[1].cycles = true;
  assert.ok(issue(project, 'WASH_CYCLES'));
  const template = Object.assign({}, project.steps[1], { cycles: 100 });
  project.steps = Array.from({ length: 26 }, (_, index) => Object.assign({}, template, { id: 'wash-' + index }));
  assert.ok(issue(project, 'ACTION_LIMIT'));
});

test('all aspirates and dispenses honor modeled empty/full piston transitions', () => {
  const project = plan();
  project.steps[2].conditioningUl = 20;
  project.steps[2].conditioningCycles = 2;
  let piston = 0;
  let selected = null;
  for (const action of core.compile(project).actions) {
    if (action.type === 'select') selected = action.portId;
    if (action.type === 'aspirate' || action.type === 'dispense') {
      assert.equal(selected, action.portId);
      assert.equal(piston, action.pistonFromUl);
      piston = action.pistonToUl;
      assert.ok(piston >= 0 && piston <= 250);
    }
  }
  assert.equal(piston, 0);
});

function singleDelivery(values) {
  const project = plan();
  project.steps = [Object.assign(project.steps[0], values || {})];
  const compiled = core.compile(project);
  return { project, compiled, action: compiled.actions.find(action => action.type === 'dispense') };
}

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) <= Math.max(1, Math.abs(expected)) * 1e-12,
    `${actual} must be approximately ${expected}`);
}

test('10 µL/min means 1 second on at 60 and 5 seconds off, with no off-time delivery', () => {
  const { action, compiled } = singleDelivery({ volumeUl: 3, transitionUl: 0 });
  assert.equal(action.durationSec, 18);
  assert.equal(action.pulse.baseFlowUlMin, 60);
  assert.equal(action.pulse.onSeconds, 1);
  assert.equal(action.pulse.offSeconds, 5);
  assert.equal(action.pulse.cycleSeconds, 6);
  assert.equal(action.pulse.count, 3);
  assert.equal(action.pulse.includesFinalOff, true);
  for (const [time, expectedVolume, on, cycle] of [
    [0, 0, true, 0], [0.5, 0.5, true, 0], [1, 1, false, 0],
    [5.9, 1, false, 0], [6, 1, true, 1], [6.75, 1.75, true, 1],
    [7, 2, false, 1], [12.5, 2.5, true, 2], [13, 3, false, 2],
    [17.99, 3, false, 2], [18, 3, false, 3]
  ]) {
    const state = core.deliveryAt(action, time);
    close(state.deliveredUl, expectedVolume);
    close(state.pistonUl, 3 - expectedVolume);
    close(state.formalDeliveredUl, expectedVolume);
    assert.equal(state.phase, 'formal');
    assert.equal(state.on, on);
    assert.equal(state.cycleIndex, cycle);
    assert.equal(state.instantFlowUlMin, on ? 60 : 0);
    assert.equal(state.complete, time >= 18);
  }
  assert.equal(compiled.warnings.find(warning => warning.code === 'LOW_FLOW_PULSED').message,
    'Below 60 µL/min, delivery is pulsed and may be unstable. The set rate is a time average.');
});

test('formal dose is counted only after actual delivered volume crosses the transition boundary', () => {
  const { action } = singleDelivery({ volumeUl: 2.5, transitionUl: 1.5 });
  const before = core.deliveryAt(action, 6.25);
  close(before.deliveredUl, 1.25);
  close(before.transitionDeliveredUl, 1.25);
  assert.equal(before.formalDeliveredUl, 0);
  assert.equal(before.phase, 'transition');
  const boundary = core.deliveryAt(action, 6.5);
  assert.equal(boundary.phase, 'formal');
  assert.equal(boundary.formalDeliveredUl, 0);
  const after = core.deliveryAt(action, 6.75);
  close(after.transitionDeliveredUl, 1.5);
  close(after.formalDeliveredUl, 0.25);
  for (const time of [7, 9, 11.99]) {
    close(core.deliveryAt(action, time).formalDeliveredUl, 0.5);
    assert.equal(core.deliveryAt(action, time).on, false);
  }
  const done = core.deliveryAt(action, action.durationSec);
  assert.equal(done.transitionDeliveredUl, 1.5);
  assert.equal(done.formalDeliveredUl, 2.5);
});

test('fractional last pulse preserves total dose and its proportional final off interval', () => {
  const { action, compiled } = singleDelivery({ volumeUl: 2.5, transitionUl: 0 });
  assert.equal(action.pulse.count, 3);
  assert.equal(action.pulse.lastVolumeUl, 0.5);
  assert.equal(action.pulse.lastOnSeconds, 0.5);
  assert.equal(action.pulse.lastOffSeconds, 2.5);
  assert.equal(action.pulse.lastCycleSeconds, 3);
  assert.equal(action.pulse.hardwareVolumeRepresentable, false);
  assert.equal(action.durationSec, 15);
  close(action.volumeUl / action.durationSec * 60, 10);
  close(core.deliveryAt(action, 12.25).deliveredUl, 2.25);
  for (const time of [12.5, 14.9]) {
    const state = core.deliveryAt(action, time);
    assert.equal(state.deliveredUl, 2.5);
    assert.equal(state.pistonUl, 0);
    assert.equal(state.on, false);
    assert.equal(state.complete, false);
  }
  assert.equal(core.deliveryAt(action, 15).complete, true);
  assert.ok(compiled.warnings.some(warning => warning.code === 'HARDWARE_VOLUME_RESOLUTION'));
  assert.ok(compiled.warnings.some(warning => warning.code === 'HARDWARE_UNVERIFIED'));
});

test('a target smaller than one selected pulse remains exact instead of rounding up', () => {
  const { action } = singleDelivery({ volumeUl: 0.5, transitionUl: 0, pulseVolumeUl: 2 });
  assert.equal(action.pulse.count, 1);
  assert.equal(action.pulse.pulseVolumeUl, 2);
  assert.equal(action.pulse.lastVolumeUl, 0.5);
  assert.equal(action.durationSec, 3);
  close(core.deliveryAt(action, 0.25).deliveredUl, 0.25);
  assert.equal(core.deliveryAt(action, 2).deliveredUl, 0.5);
  assert.equal(core.deliveryAt(action, 3).formalDeliveredUl, 0.5);
});

test('changing pulse size preserves requested average, total volume, and capacity constraints', () => {
  const { project, action } = singleDelivery({ volumeUl: 9, transitionUl: 1, pulseVolumeUl: 3, flowUlMin: 30 });
  assert.equal(action.pulse.count, 4);
  assert.equal(action.pulse.lastVolumeUl, 1);
  assert.equal(action.pulse.onSeconds, 3);
  assert.equal(action.pulse.offSeconds, 3);
  assert.equal(action.durationSec, 20);
  close(core.deliveryAt(action, 19.5).formalDeliveredUl, 9);
  project.steps[0].volumeUl = 250;
  assert.ok(issue(project, 'CAPACITY'));
  assert.throws(() => core.compile(project), /Refilling within a step is not supported/);
});

test('pulse setting requires positive integer microlitres and has a stable optional default', () => {
  for (const value of [0, -1, 0.5, 1.5, 251, '1', true, null, {}]) {
    const project = plan();
    project.steps[0].pulseVolumeUl = value;
    assert.ok(issue(project, 'PULSE_VOLUME'), `invalid pulse value ${JSON.stringify(value)}`);
  }
  for (const value of [1, 10, 250]) {
    const { action } = singleDelivery({ pulseVolumeUl: value });
    assert.equal(action.pulse.pulseVolumeUl, value);
  }
  const project = plan();
  delete project.steps[0].pulseVolumeUl;
  assert.equal(core.compile(project).actions.find(action => action.type === 'dispense').pulse.pulseVolumeUl, 1);
});

test('59.99 stays pulsed, 60 becomes continuous, and direct 90 is not silently quantized', () => {
  const near = singleDelivery({ flowUlMin: 59.99 }).action;
  assert.equal(near.deliveryMode, 'pulsed');
  assert.ok(near.pulse.offSeconds > 0);
  close(near.volumeUl / near.durationSec * 60, 59.99);
  const { action, compiled } = singleDelivery({ flowUlMin: 60, transitionUl: 20, volumeUl: 100 });
  assert.equal(action.deliveryMode, 'continuous');
  assert.equal(action.pulse, undefined);
  assert.equal(action.durationSec, 120);
  assert.equal(core.deliveryAt(action, 10).phase, 'transition');
  assert.equal(core.deliveryAt(action, 25).formalDeliveredUl, 5);
  assert.equal(core.deliveryAt(action, 25).instantFlowUlMin, 60);
  assert.equal(core.deliveryAt(action, 120).instantFlowUlMin, 0);
  assert.ok(!compiled.warnings.some(warning => warning.code === 'LOW_FLOW_PULSED'));
  const direct = singleDelivery({ flowUlMin: 90 });
  assert.equal(direct.action.deliveryMode, 'continuous');
  assert.equal(direct.action.flowUlMin, 90);
  assert.ok(direct.compiled.warnings.some(warning => warning.code === 'HARDWARE_FLOW_RESOLUTION'));
});

test('wash, conditioning, and aspiration retain their own continuous preparation flow', () => {
  const project = plan();
  project.steps[0].conditioningUl = 20;
  project.steps[0].conditioningCycles = 1;
  const actions = core.compile(project).actions;
  for (const action of actions.filter(action => (action.type === 'aspirate' || action.type === 'dispense') && action.phase !== 'delivery')) {
    assert.equal(action.deliveryMode, 'continuous');
    assert.equal(action.pulse, undefined);
    assert.equal(action.flowUlMin, 120);
    const state = core.deliveryAt(action, action.durationSec / 2);
    close(state.deliveredUl, action.volumeUl / 2);
    close(state.pistonUl, action.volumeUl / 2);
    assert.equal(state.formalDeliveredUl, 0);
    assert.equal(state.transitionDeliveredUl, 0);
    assert.equal(state.instantFlowUlMin, 120);
  }
});

test('version 1 saved projects retain old physical routing and names when pulse settings are absent', () => {
  const project = plan();
  project.ports = [
    { id: 1, name: '既有樣品甲', role: 'reagent' },
    { id: 2, name: '既有樣品乙', role: 'reagent' },
    { id: 3, name: '', role: 'unused' },
    { id: 4, name: '', role: 'unused' },
    { id: 5, name: '', role: 'unused' },
    { id: 6, name: '既有洗液', role: 'wash' },
    { id: 7, name: '既有晶片', role: 'chip' },
    { id: 8, name: '既有廢液', role: 'waste' }
  ];
  project.steps[0].sourcePort = 1;
  project.steps[0].chipPort = 7;
  project.steps[1].washPort = 6;
  project.steps[2].sourcePort = 2;
  project.steps[2].chipPort = 7;
  delete project.steps[0].pulseVolumeUl;
  delete project.steps[2].pulseVolumeUl;
  const parsed = core.parse(core.serialize(project));
  assert.deepEqual(parsed, project);
  const compiled = core.compile(parsed);
  assert.equal(compiled.actions[0].label, 'Select P1 · 既有樣品甲');
  assert.deepEqual(compiled.actions.map(action => action.portId), [1, 1, 7, 7, 6, 6, 8, 8, 2, 2, 7, 7]);
  assert.ok(compiled.actions.filter(action => action.phase === 'delivery' && action.type === 'dispense')
    .every(action => action.pulse.pulseVolumeUl === 1));
  assert.deepEqual(compiled.projectSnapshot.ports, project.ports);
});

test('delivery evaluation clamps times, completes zero-duration actions, and rejects malformed times', () => {
  const { action, compiled } = singleDelivery();
  const before = core.deliveryAt(action, -1);
  assert.equal(before.deliveredUl, 0);
  assert.equal(before.pistonUl, 120);
  const after = core.deliveryAt(action, action.durationSec + 1000);
  assert.equal(after.deliveredUl, 120);
  assert.equal(after.formalDeliveredUl, 100);
  assert.equal(after.pistonUl, 0);
  assert.equal(after.complete, true);
  const selected = core.deliveryAt(compiled.actions[0], 0);
  assert.equal(selected.complete, true);
  assert.equal(selected.deliveredUl, 0);
  assert.equal(selected.pistonUl, null);
  assert.equal(selected.on, false);
  for (const time of [NaN, Infinity, '1', null]) assert.throws(() => core.deliveryAt(action, time), TypeError);
  assert.throws(() => core.deliveryAt({ type: 'dispense', durationSec: -1 }, 0), TypeError);
});
