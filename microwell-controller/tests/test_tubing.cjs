'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../web/core.js');

function close(actual, expected) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) < 1e-10,
    `Expected ${expected} µL, got ${actual}`);
}

test('default tubing is independent and missing lengths remain unknown', () => {
  const tubing = core.defaultTubing();
  assert.deepEqual(tubing, { innerDiameterMm: 0.8, commonCm: null, portsCm: {} });
  const { perCm, ...segments } = core.tubingVolumes(tubing, 2, 1);
  close(perCm, 5.026548245743669);
  assert.deepEqual(segments, {
    source: null, common: null, outlet: null, intake: null, delivery: null, total: null
  });
  tubing.portsCm[1] = 8;
  assert.deepEqual(core.defaultTubing().portsCm, {});
});

test('each path uses physical port IDs and counts the common segment once in its total', () => {
  const tubing = { innerDiameterMm: 0.8, commonCm: 5, portsCm: { 1: 10, 2: 20, 7: 4.5, 8: 1 } };
  const result = core.tubingVolumes(tubing, 2, 1);
  close(result.source, 100.53096491487338);
  close(result.common, 25.132741228718345);
  close(result.outlet, 50.26548245743669);
  close(result.intake, 125.66370614359172);
  close(result.delivery, 75.39822368615503);
  close(result.total, 175.92918860102841);
  const wash = core.tubingVolumes(tubing, '7', '8');
  close(wash.total, 10.5 * result.perCm);
  tubing.innerDiameterMm = 0.4;
  close(core.tubingVolumes(tubing, 2, 1).total, result.total / 4);
});

test('zero, missing and invalid lengths affect only paths containing that segment', () => {
  const tubing = { innerDiameterMm: 1, commonCm: 0, portsCm: { 1: 0, 2: 1, 3: null } };
  const full = core.tubingVolumes(tubing, 2, 1);
  assert.equal(full.total, full.source);
  assert.equal(full.delivery, 0);
  for (const source of [3, 4, 0, 9, '01', {}, [2]]) {
    const partial = core.tubingVolumes(tubing, source, 1);
    assert.equal(partial.source, null);
    assert.equal(partial.intake, null);
    assert.equal(partial.total, null);
    assert.equal(partial.delivery, 0);
  }
  tubing.portsCm[1] = -1;
  const badOutlet = core.tubingVolumes(tubing, 2, 1);
  assert.equal(badOutlet.delivery, null);
  assert.equal(badOutlet.intake, full.source);
  delete tubing.commonCm;
  const missingCommon = core.tubingVolumes(tubing, 2, 1);
  assert.equal(missingCommon.source, full.source);
  assert.equal(missingCommon.intake, null);
  assert.equal(missingCommon.total, null);
});

test('invalid tubing maps, diameters and lengths fail import and export without coercion', () => {
  const project = core.defaultProject();
  const valid = core.defaultTubing();
  for (const tubing of [
    null, [], {}, { ...valid, portsCm: [] }, { ...valid, portsCm: null },
    ...['0', '9', '01', 'P2', '1.5', 'name'].map(key => ({ ...valid, portsCm: { [key]: 1 } })),
    ...[0, -1, null, false, '0.8', {}].map(innerDiameterMm => ({ ...valid, innerDiameterMm })),
    ...[-1, true, '10', '', []].map(commonCm => ({ ...valid, commonCm })),
    ...[-1, false, '10', '', {}].map(length => ({ ...valid, portsCm: { 8: length } }))
  ]) {
    project.hardware.tubing = tubing;
    assert.throws(() => core.parse(JSON.stringify(project)), /Tubing/);
    assert.throws(() => core.serialize(project), /Tubing/);
  }
});

test('invalid diameters and floating-point range errors never become plausible volumes', () => {
  const project = core.defaultProject();
  for (const innerDiameterMm of [0, -1, '1', NaN, Infinity, Number.MIN_VALUE, Number.MAX_VALUE]) {
    const tubing = { innerDiameterMm, commonCm: 0, portsCm: { 1: 5, 2: 1 } };
    project.hardware.tubing = tubing;
    assert.throws(() => core.compile(project));
    assert.ok(Object.values(core.tubingVolumes(tubing, 2, 1)).every(value => value === null));
  }
  for (const length of [Infinity, NaN, Number.MAX_VALUE]) {
    const tubing = { innerDiameterMm: 0.8, commonCm: 1, portsCm: { 1: length } };
    project.hardware.tubing = tubing;
    assert.throws(() => core.serialize(project));
    assert.equal(core.tubingVolumes(tubing, 2, 1).outlet, null);
  }
  project.hardware.tubing = { innerDiameterMm: 0.8, commonCm: 1.5e307, portsCm: { 1: 1.5e307, 2: 1.5e307 } };
  const result = core.tubingVolumes(project.hardware.tubing, 2, 1);
  assert.ok(Number.isFinite(result.intake) && Number.isFinite(result.delivery));
  assert.equal(result.total, null);
  assert.throws(() => core.parse(JSON.stringify(project)), /numeric range/);
});

test('version 1 projects round-trip with or without tubing, preserving all actions and budgets', () => {
  const project = core.defaultProject();
  const legacy = core.parse(core.serialize(project));
  assert.deepEqual(legacy, project);
  assert.equal(Object.hasOwn(legacy.hardware, 'tubing'), false);
  const original = core.compile(legacy);
  for (const tubing of [
    core.defaultTubing(),
    { innerDiameterMm: 0.8, portsCm: { 2: null, 7: 0 } },
    { innerDiameterMm: 0.5, commonCm: 3.75, portsCm: { 1: 27, 2: 1000, 7: 17, 8: 4 } }
  ]) {
    project.hardware.tubing = tubing;
    const restored = core.parse(core.serialize(project));
    assert.deepEqual(restored, project);
    const compiled = core.compile(restored);
    assert.deepEqual(compiled.actions, original.actions);
    assert.deepEqual(compiled.perPortConsumption, original.perPortConsumption);
    assert.equal(compiled.totalSeconds, original.totalSeconds);
    assert.deepEqual(compiled.projectSnapshot.hardware.tubing, tubing);
    assert.ok(Object.isFrozen(compiled.projectSnapshot.hardware.tubing.portsCm));
  }
});
