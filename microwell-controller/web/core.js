/* Microwell workflow model and planner. No device I/O is performed here. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MicrowellCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const FORMAT = 'microwell-workflow';
  const VERSION = 1;
  const ROLES = Object.freeze(['unused', 'reagent', 'wash', 'chip', 'waste']);
  const BAUDRATES = Object.freeze([1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200]);
  const LIMITS = Object.freeze({ name: 64, title: 120, steps: 500, cycles: 100, actions: 10000, jsonBytes: 2 * 1024 * 1024 });
  // The device's documented speed unit is integer µL/s. This is a planning
  // setting, not a measurement of instantaneous flow or startup performance.
  const PULSE_BASE_FLOW_UL_MIN = 60;
  const LOW_FLOW_WARNING = 'Below 60 µL/min, delivery is pulsed and may be unstable. The set rate is a time average.';
  let idCounter = 0;
  const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const integer = value => typeof value === 'number' && Number.isInteger(value);
  const copy = value => JSON.parse(JSON.stringify(value));
  const normalizeName = value => value.trim().normalize('NFKC').toLocaleLowerCase('en-US');

  function newId(prefix) {
    idCounter += 1;
    return String(prefix || 'step') + '-' + Date.now().toString(36) + '-' + idCounter.toString(36);
  }

  function defaultProject() {
    return {
      format: FORMAT,
      version: VERSION,
      name: 'Microwell assay',
      hardware: {
        pumpModel: 'HC-ZS-2-250-A-P2-1-4-R',
        valveModel: 'HC-JYF-X1-1.6-8-4-R',
        capacityUl: 250,
        usableCapacityUl: 250,
        pump: { port: '', address: 128, baudrate: 9600 },
        valve: { port: '', address: 128, baudrate: 9600 }
      },
      ports: [
        { id: 1, name: 'Microwell chip', role: 'chip' },
        { id: 2, name: 'Reagent 1', role: 'reagent' },
        { id: 3, name: 'Reagent 2', role: 'reagent' },
        { id: 4, name: 'Reagent 3', role: 'reagent' },
        { id: 5, name: 'Reagent 4', role: 'reagent' },
        { id: 6, name: 'Reagent 5', role: 'reagent' },
        { id: 7, name: 'Wash buffer', role: 'wash' },
        { id: 8, name: 'Waste', role: 'waste' }
      ],
      steps: [
        { id: newId('infuse'), type: 'infuse', sourcePort: 2, chipPort: 1,
          volumeUl: 100, transitionUl: 20, flowUlMin: 10, pulseVolumeUl: 1, aspirateFlowUlMin: 120,
          conditioningUl: 0, conditioningCycles: 0, wastePort: 8 },
        { id: newId('wash'), type: 'wash', washPort: 7, wastePort: 8,
          volumeUl: 100, cycles: 1, flowUlMin: 120, aspirateFlowUlMin: 120 },
        { id: newId('infuse'), type: 'infuse', sourcePort: 3, chipPort: 1,
          volumeUl: 100, transitionUl: 20, flowUlMin: 10, pulseVolumeUl: 1, aspirateFlowUlMin: 120,
          conditioningUl: 0, conditioningCycles: 0, wastePort: 8 }
      ]
    };
  }

  function defaultTubing() {
    return { innerDiameterMm: 0.8, commonCm: null, portsCm: {} };
  }

  // No port argument refers to the fixed common line. Existing v1 records
  // omit both overrides and therefore keep their original bore throughout.
  function tubingDiameter(tubing, portId) {
    const override = portId === undefined ? tubing?.commonDiameterMm : tubing?.portsDiameterMm?.[portId];
    return override ?? tubing?.innerDiameterMm;
  }

  function tubingPerCm(diameterMm) {
    if (!finite(diameterMm) || diameterMm <= 0) return null;
    // One centimetre is 10 mm, and 1 mm³ is 1 µL.
    const perCm = Math.PI * (diameterMm / 2) ** 2 * 10;
    return finite(perCm) && perCm > 0 ? perCm : null;
  }

  function segmentVolume(perCm, lengthCm) {
    if (perCm === null || !finite(lengthCm) || lengthCm < 0) return null;
    if (lengthCm === 0) return 0;
    const volume = perCm * lengthCm;
    return finite(volume) && volume > 0 ? volume : null;
  }

  function tubingVolumes(tubing, sourceId, outletId) {
    const perCm = tubingPerCm(tubing?.innerDiameterMm);
    const ports = tubing?.portsCm;
    function branch(id) {
      if (!object(ports) || !(integer(id) || typeof id === 'string') ||
          !/^[1-8]$/.test(id) || !own(ports, id)) return null;
      return segmentVolume(tubingPerCm(tubingDiameter(tubing, id)), ports[id]);
    }
    function sum(a, b) {
      return a !== null && b !== null && finite(a + b) ? a + b : null;
    }
    const source = branch(sourceId);
    const common = segmentVolume(tubingPerCm(tubingDiameter(tubing)), tubing?.commonCm);
    const outlet = branch(outletId);
    const intake = sum(source, common);
    const delivery = sum(common, outlet);
    // The common tube belongs to both phases, but is filled only once in the path total.
    return { perCm, source, common, outlet, intake, delivery, total: sum(intake, outlet) };
  }

  function validateTubing(tubing, problem) {
    if (!object(tubing) || !object(tubing.portsCm) ||
        Object.keys(tubing.portsCm).some(key => !/^[1-8]$/.test(key))) {
      problem('TUBING_PORTS', 'Tubing settings must include a port length map for P1–P8.');
      return;
    }
    if (own(tubing, 'portsDiameterMm') && (!object(tubing.portsDiameterMm) ||
        Object.keys(tubing.portsDiameterMm).some(key => !/^[1-8]$/.test(key)))) {
      problem('TUBING_DIAMETERS', 'Tubing diameter overrides must use physical ports P1–P8.');
      return;
    }
    const diameters = [tubing.innerDiameterMm, tubingDiameter(tubing),
      ...Object.keys(tubing.portsDiameterMm || {}).map(id => tubingDiameter(tubing, id))];
    if (diameters.some(value => !finite(value) || value <= 0)) {
      problem('TUBING_DIAMETER', 'Tubing inner diameter must be a positive number in mm.');
      return;
    }
    const lengths = Object.values(tubing.portsCm);
    if ([tubing.commonCm, ...lengths].some(value => value != null && (!finite(value) || value < 0))) {
      problem('TUBING_LENGTH', 'Tubing lengths must be nonnegative numbers in cm or blank.');
      return;
    }
    const common = segmentVolume(tubingPerCm(tubingDiameter(tubing)), tubing.commonCm ?? 0);
    const branches = Object.entries(tubing.portsCm).map(([id, length]) =>
      segmentVolume(tubingPerCm(tubingDiameter(tubing, id)), length ?? 0));
    // Check the largest possible route, including ports not used by the current steps.
    branches.sort((a, b) => b - a);
    if (diameters.some(value => tubingPerCm(value) === null) || common === null || branches.includes(null) ||
        !finite((branches[0] ?? 0) + common + (branches[1] ?? 0))) {
      problem('TUBING_RANGE', 'Tubing volume is outside the supported numeric range.');
    }
  }

  function checkJsonTree(value) {
    const ancestors = new Set();
    let count = 0;
    function visit(item, depth) {
      count += 1;
      if (count > 100000 || depth > 32) throw new Error('Protocol data is too large or nested too deeply.');
      if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
      if (typeof item === 'number') {
        if (!Number.isFinite(item)) throw new Error('Protocol data cannot contain NaN or Infinity.');
        return;
      }
      if (typeof item !== 'object') throw new Error('Protocol data may contain only JSON values.');
      if (ancestors.has(item)) throw new Error('Protocol data cannot contain circular references.');
      const proto = Object.getPrototypeOf(item);
      if (!Array.isArray(item) && proto !== Object.prototype && proto !== null) throw new Error('Protocol data must use plain JSON objects.');
      ancestors.add(item);
      Object.keys(item).forEach(key => {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new Error('Protocol data contains a disallowed property name.');
        visit(item[key], depth + 1);
      });
      ancestors.delete(item);
    }
    visit(value, 0);
  }

  // These are limits of this driver's parameter registers. Model-only values
  // stay in the original protocol so planning and simulation retain precision.
  function hardwareStepIssues(step) {
    const issues = [];
    const volumes = step.type === 'infuse'
      ? {volumeUl: 'Target volume', transitionUl: 'Line displacement', conditioningUl: 'Reagent conditioning volume'}
      : step.type === 'wash' ? {volumeUl: 'Wash volume'} : {};
    for (const [field, label] of Object.entries(volumes)) {
      if (finite(step[field]) && !integer(step[field])) {
        issues.push({code: 'HARDWARE_VOLUME_RESOLUTION', stepId: step.id, field,
          message: label + ' must be a whole number of µL for hardware. Simulation keeps the entered value.'});
      }
    }
    const rates = step.type === 'wash'
      ? {aspirateFlowUlMin: 'Wash aspiration rate', flowUlMin: 'Wash discharge rate'}
      : step.type === 'infuse' ? {aspirateFlowUlMin: 'Aspiration rate', flowUlMin: 'Continuous delivery rate'} : {};
    for (const [field, label] of Object.entries(rates)) {
      const rate = step[field];
      if (!finite(rate) || rate <= 0) continue;
      if (field === 'flowUlMin' && step.type === 'infuse' && rate >= 1 && rate < PULSE_BASE_FLOW_UL_MIN) continue;
      if (rate !== 60 && rate !== 120) {
        issues.push({code: 'HARDWARE_FLOW_RESOLUTION', stepId: step.id, field,
          message: label + ' supports 60 or 120 µL/min on this hardware driver. This setting is available for simulation only.'});
      }
    }
    return issues;
  }

  // Priming is a separate job. The public protocol APIs must never accept it
  // as a timeline step, even when an imported file contains only that step.
  function validate(project) {
    return validateJob(project, false);
  }

  function validateJob(project, primeOnly) {
    const errors = [];
    const warnings = [];
    const problem = (code, message, context) => errors.push(Object.assign({ code, message }, context || {}));
    const warning = (code, message, context) => warnings.push(Object.assign({ code, message }, context || {}));
    try { checkJsonTree(project); }
    catch (error) { problem('JSON_DATA', error.message); return { errors, warnings }; }
    if (!object(project)) {
      problem('PROJECT_OBJECT', 'The protocol must be a JSON object.');
      return { errors, warnings };
    }
    if (project.format !== FORMAT) problem('FORMAT', 'This is not a Microwell protocol file.');
    if (project.version !== VERSION) problem('VERSION', 'This protocol format version is not supported.');
    if (typeof project.name !== 'string' || !project.name.trim() || project.name.length > LIMITS.title) {
      problem('PROJECT_NAME', 'The protocol name must contain 1–120 characters.');
    }
    // Calibration is read-only evidence. The dose changes only when the operator
    // accepts an explicit preview in the editor. Inventory checks gate hardware only.
    if (own(project, 'calibration')) {
      const cal = typeof module === 'object' && module.exports ? require('./calibration.js') : window.MicrowellCalibration;
      if (!cal.valid(project.calibration)) problem('CALIBRATION', 'Invalid calibration records.');
    }
    if (own(project, 'inventory')) {
      const inv = typeof module === 'object' && module.exports ? require('./inventory.js') : window.MicrowellInventory;
      if (!inv.valid(project.inventory)) problem('INVENTORY', 'Invalid inventory settings.');
    }
    if (own(project, 'experiment')) {
      const info = project.experiment;
      const limits = { id: 64, chipId: 64, operator: 64, notes: 500 };
      if (!object(info) || Object.keys(info).length !== Object.keys(limits).length ||
          Object.entries(limits).some(([key, size]) =>
            !own(info, key) || typeof info[key] !== 'string' || info[key].length > size) ||
          !info.id.trim()) {
        problem('EXPERIMENT', 'Enter an experiment ID. IDs and operator names allow up to 64 characters each and notes up to 500.');
      }
    }
    const hardware = object(project.hardware) ? project.hardware : {};
    if (!object(project.hardware)) problem('HARDWARE', 'Hardware settings are missing.');
    if (own(hardware, 'tubing')) validateTubing(hardware.tubing, problem);
    for (const field of ['pumpModel', 'valveModel']) {
      if (typeof hardware[field] !== 'string' || !hardware[field].trim() || hardware[field].length > LIMITS.title) {
        problem('MODEL_NAME', 'Pump and valve model names must be valid text.');
      }
    }
    if (hardware.capacityUl !== 250) problem('NOMINAL_CAPACITY', 'This configuration supports only a nominal 250 µL pump.');
    if (!finite(hardware.usableCapacityUl) || hardware.usableCapacityUl <= 0 || hardware.usableCapacityUl > 250) {
      problem('USABLE_CAPACITY', 'Usable capacity must be greater than 0 and no more than the nominal 250 µL.');
    }
    for (const device of ['pump', 'valve']) {
      const config = hardware[device];
      const deviceName = device === 'pump' ? 'Pump' : 'Valve';
      if (!object(config)) { problem('SERIAL_CONFIG', deviceName + ' serial settings are missing.'); continue; }
      if (typeof config.port !== 'string' || config.port.length > 256) problem('SERIAL_PORT', deviceName + ' serial port format is invalid.');
      if (!integer(config.address) || config.address < 1 || config.address > 247 || config.address === 127) {
        problem('DEVICE_ADDRESS', deviceName + ' address must be an integer from 1 to 247, excluding the reserved address 127.');
      }
      if (!BAUDRATES.includes(config.baudrate)) problem('BAUDRATE', deviceName + ' baud rate is not supported.');
    }
    if (object(hardware.pump) && object(hardware.valve) && typeof hardware.pump.port === 'string' &&
        typeof hardware.valve.port === 'string' && hardware.pump.port.trim() &&
        hardware.pump.port.trim().toLowerCase() === hardware.valve.port.trim().toLowerCase()) {
      if (hardware.pump.address === hardware.valve.address) warning('SHARED_ADDRESS', 'Pump and valve use the same address on one serial port. Verify and configure unique addresses before using a shared bus.');
      if (hardware.pump.baudrate !== hardware.valve.baudrate) warning('SHARED_BAUDRATE', 'Pump and valve on one serial port have different baud rates. The shared-bus configuration is not ready.');
    }

    const ports = new Map();
    const names = new Map();
    if (!Array.isArray(project.ports) || project.ports.length !== 8) problem('PORT_COUNT', 'All eight physical ports, P1–P8, are required.');
    if (Array.isArray(project.ports)) project.ports.forEach(port => {
      if (!object(port)) { problem('PORT_OBJECT', 'Each port configuration must be an object.'); return; }
      const context = integer(port.id) ? { portId: port.id } : {};
      if (!integer(port.id) || port.id < 1 || port.id > 8 || ports.has(port.id)) {
        problem('PORT_ID', 'Physical port IDs must be unique integers from 1 to 8.', context);
      } else ports.set(port.id, port);
      if (!ROLES.includes(port.role)) problem('PORT_ROLE', 'The port role is not supported.', context);
      if (typeof port.name !== 'string' || port.name.length > LIMITS.name) {
        problem('PORT_NAME', 'A port name may contain at most 64 characters.', context);
      } else if (port.role !== 'unused') {
        const normalized = normalizeName(port.name);
        if (!normalized) problem('PORT_NAME_EMPTY', 'Every active port must have a name.', context);
        else if (names.has(normalized)) problem('PORT_NAME_DUPLICATE', 'Duplicate active port names: P' + names.get(normalized) + ' and P' + port.id + '.', context);
        else names.set(normalized, port.id);
      }
    });
    for (let id = 1; id <= 8; id++) if (!ports.has(id)) problem('PORT_MISSING', 'Physical port P' + id + ' is missing.', { portId: id });

    const steps = Array.isArray(project.steps) ? project.steps : [];
    if (!Array.isArray(project.steps)) problem('STEPS', 'The protocol steps array is missing.');
    if (steps.length === 0) problem('STEPS_EMPTY', 'Add at least one protocol step.');
    if (steps.length > LIMITS.steps) problem('STEP_LIMIT', 'A protocol may contain at most ' + LIMITS.steps + ' steps.');
    const ids = new Set();
    let actionsCount = 0;
    let lastSource = null;
    let afterWash = false;
    function ref(step, field, role, context) {
      const id = step[field];
      if (!integer(id) || id < 1 || id > 8) {
        problem('PORT_REFERENCE', field + ' must reference a physical port from P1 to P8.', context); return;
      }
      const port = ports.get(id);
      if (!port || port.role !== role) {
        const roleName = { reagent: 'Reagent', wash: 'Wash', chip: 'Chip inlet', waste: 'Waste' }[role];
        problem('PORT_ROLE_MISMATCH', 'P' + id + ' must have the ' + roleName + ' role.', Object.assign({}, context, { portId: id }));
      }
    }
    function quantity(value, label, context, allowZero) {
      if (!finite(value) || (allowZero ? value < 0 : value <= 0)) {
        problem('VOLUME', label + (allowZero ? ' must be zero or a finite positive number.' : ' must be a finite positive number.'), context); return false;
      }
      return true;
    }
    function prepRate(value, label, volume, context) {
      if (!finite(value) || value <= 0) problem('PREPARATION_RATE', label + ' must be a finite positive value in µL/min.', context);
      else {
        if (finite(volume) && !Number.isFinite(volume * 60 / value)) problem('DURATION_OVERFLOW', label + ' produces a duration above the supported numeric range.', context);
        if (finite(volume) && volume > 0 && volume * 60 / value === 0) problem('DURATION_UNDERFLOW', label + ' produces a duration below the supported numeric range.', context);
      }
    }
    function capacity(volume, context, label) {
      if (finite(volume) && finite(hardware.usableCapacityUl) && volume > hardware.usableCapacityUl + 1e-9) {
        problem('CAPACITY', label + ' exceeds the usable capacity of ' + hardware.usableCapacityUl + ' µL. Refilling within a step is not supported.', context);
      }
    }
    steps.forEach((step, index) => {
      if (!object(step)) { problem('STEP_OBJECT', 'Step ' + (index + 1) + ' has an invalid format.'); return; }
      const context = typeof step.id === 'string' ? { stepId: step.id } : {};
      if (typeof step.id !== 'string' || !step.id.trim() || step.id.length > 128 || ids.has(step.id)) {
        problem('STEP_ID', 'Step IDs must be nonempty, unique, and at most 128 characters.', context);
      } else ids.add(step.id);
      warnings.push(...hardwareStepIssues(step));
      if (primeOnly) {
        const keys = ['id', 'type', 'sourcePort', 'wastePort', 'volumeUl', 'strokeUl', 'flowUlMin'];
        if (steps.length !== 1 || step.type !== 'prime' || Object.keys(step).length !== keys.length ||
            !keys.every(key => own(step, key))) {
          problem('PRIME_FIELDS', 'The priming step has missing or unexpected fields.', context);
          return;
        }
        if (!integer(step.sourcePort) || step.sourcePort < 2 || step.sourcePort > 7 ||
            !['reagent', 'wash'].includes(ports.get(step.sourcePort)?.role) ||
            step.wastePort !== 8 || ports.get(8)?.role !== 'waste') {
          problem('PRIME_ROUTE', 'Use a reagent or wash source at P2–P7 and waste at P8 for priming.', context);
        }
        if (!integer(step.strokeUl) || step.strokeUl < 1 || !finite(hardware.usableCapacityUl) ||
            step.strokeUl > hardware.usableCapacityUl) {
          problem('PRIME_STROKE', 'Priming stroke must be a positive whole number of µL within usable capacity.', context);
        } else if (!integer(step.volumeUl) || step.volumeUl < 1 || step.volumeUl > step.strokeUl * LIMITS.cycles) {
          problem('PRIME_VOLUME', 'Priming total must be a positive whole number of µL within 100 strokes.', context);
        }
        if (step.flowUlMin !== 60 && step.flowUlMin !== 120) {
          problem('PRIME_RATE', 'Priming rate must be 60 or 120 µL/min.', context);
        }
      } else if (step.type === 'infuse') {
        ref(step, 'sourcePort', 'reagent', context);
        ref(step, 'chipPort', 'chip', context);
        quantity(step.volumeUl, 'Target volume', context, false);
        quantity(step.transitionUl, 'Line displacement', context, true);
        const total = finite(step.volumeUl) && finite(step.transitionUl) ? step.volumeUl + step.transitionUl : NaN;
        if (finite(step.volumeUl) && finite(step.transitionUl)) {
          if (!Number.isFinite(total)) problem('TOTAL_VOLUME', 'Target volume plus line displacement exceeds the supported numeric range.', context);
          else capacity(total, context, 'Target volume plus line displacement');
        }
        if (!finite(step.flowUlMin) || step.flowUlMin < 1) {
          problem('INFUSION_RATE', 'Average flow rate must be a finite value of at least 1 µL/min.', context);
        } else {
          if (finite(total) && total > 0 && total * 60 / step.flowUlMin === 0) problem('DURATION_UNDERFLOW', 'Average flow rate produces a duration below the supported numeric range.', context);
          if (step.flowUlMin < PULSE_BASE_FLOW_UL_MIN) warning('LOW_FLOW_PULSED', LOW_FLOW_WARNING, context);
        }
        if (own(step, 'pulseVolumeUl') && (!integer(step.pulseVolumeUl) || step.pulseVolumeUl < 1 || step.pulseVolumeUl > 250)) {
          problem('PULSE_VOLUME', 'Pulse volume must be a whole number from 1 to 250 µL; the default is 1 µL.', context);
        }
        prepRate(step.aspirateFlowUlMin, 'Aspiration rate', total, context);
        quantity(step.conditioningUl, 'Reagent conditioning volume', context, true);
        if (!integer(step.conditioningCycles) || step.conditioningCycles < 0 || step.conditioningCycles > LIMITS.cycles) {
          problem('CONDITIONING_CYCLES', 'Reagent conditioning cycles must be a whole number from 0 to 100.', context);
        }
        const conditioningVolumePositive = finite(step.conditioningUl) && step.conditioningUl > 0;
        const conditioningCyclesPositive = integer(step.conditioningCycles) && step.conditioningCycles > 0;
        if (conditioningVolumePositive !== conditioningCyclesPositive) {
          problem('CONDITIONING_PAIR', 'Reagent conditioning volume and cycles must both be zero, or both be greater than zero.', context);
        }
        if (conditioningCyclesPositive) {
          ref(step, 'wastePort', 'waste', context);
          capacity(step.conditioningUl, context, 'Reagent conditioning volume per cycle');
          prepRate(step.aspirateFlowUlMin, 'Reagent conditioning rate', step.conditioningUl, context);
        } else if (afterWash || (lastSource !== null && lastSource !== step.sourcePort)) {
          warning('CONDITIONING_SKIPPED', 'This step has no reagent conditioning of the pump and common path. Use carryover calibration to decide whether conditioning is needed.', context);
        }
        actionsCount += 4 + (integer(step.conditioningCycles) && step.conditioningCycles > 0 ? step.conditioningCycles * 4 : 0);
        lastSource = step.sourcePort;
        afterWash = false;
      } else if (step.type === 'wash') {
        ref(step, 'washPort', 'wash', context);
        ref(step, 'wastePort', 'waste', context);
        quantity(step.volumeUl, 'Wash volume per cycle', context, false);
        capacity(step.volumeUl, context, 'Wash volume per cycle');
        if (!integer(step.cycles) || step.cycles < 1 || step.cycles > LIMITS.cycles) problem('WASH_CYCLES', 'Wash cycles must be a whole number from 1 to 100.', context);
        prepRate(step.aspirateFlowUlMin, 'Wash aspiration rate', step.volumeUl, context);
        prepRate(step.flowUlMin, 'Wash discharge rate', step.volumeUl, context);
        actionsCount += integer(step.cycles) && step.cycles > 0 ? step.cycles * 4 : 0;
        afterWash = true;
      } else if (step.type === 'checkpoint') {
        if (Object.keys(step).length !== 3 || typeof step.label !== 'string' ||
            !step.label.trim() || step.label.length > LIMITS.title) {
          problem('CHECKPOINT', 'A checkpoint requires a 1–120 character instruction and no timing or delivery settings.', context);
        }
        actionsCount += 1;
      } else if (step.type === 'wait') {
        if (!finite(step.durationSec) || step.durationSec < 0 || step.durationSec > 604800) problem('WAIT_DURATION', 'Wait duration must be between 0 seconds and 7 days.', context);
        if (typeof step.label !== 'string' || !step.label.trim() || step.label.length > LIMITS.title) problem('WAIT_LABEL', 'The wait step name must contain 1–120 characters.', context);
        actionsCount += 1;
      } else problem('STEP_TYPE', 'This step type is not supported.', context);
    });
    if (actionsCount > LIMITS.actions) problem('ACTION_LIMIT', 'The expanded protocol exceeds ' + LIMITS.actions + ' actions. Shorten the protocol or reduce the cycle count.');
    warning('HARDWARE_UNVERIFIED', 'Hardware operation requires fluid-path calibration. Pulse timing, valve completion criteria, and delivered volume must be verified on the physical devices.');
    warning('TIME_ESTIMATE', 'Estimated time includes aspiration, delivery, waits, and the final pulse interval. It excludes valve switching, position confirmation, acceleration, and communication delays.');
    warning('INITIAL_STATE', 'Simulation starts with 0 µL in the pump. Line priming, air removal, and fluid state require separate confirmation.');
    if (primeOnly) warning('PRIME_TRAVEL', 'Priming volumes describe piston travel. Check for air manually, including the P1 chip line.');
    if (steps.some(step => object(step) && step.type === 'checkpoint')) warning('CHECKPOINT_TIME', 'Manual checkpoints require confirmation. Time spent at checkpoints is excluded from estimates.');
    if (steps.some(step => object(step) && step.type === 'infuse')) warning('TRANSITION_UNCALIBRATED', 'Line displacement and new reagent arrival at the chip inlet require calibration with the actual tubing. Default values are examples.');
    return { errors, warnings };
  }

  function assertValid(project, primeOnly = false) {
    const report = validateJob(project, primeOnly);
    if (report.errors.length) {
      const error = new Error(report.errors.map(item => item.message).join('\n'));
      error.name = 'WorkflowValidationError';
      error.errors = report.errors;
      throw error;
    }
    return report;
  }

  function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.values(value).forEach(deepFreeze);
      Object.freeze(value);
    }
    return value;
  }

  function portLabel(project, id) {
    const port = project && Array.isArray(project.ports) ? project.ports.find(item => item.id === id) : null;
    return 'P' + id + (port && port.name ? ' · ' + port.name : '');
  }

  function pulsePlan(volumeUl, averageFlowUlMin, pulseVolumeUl) {
    const count = volumeUl <= pulseVolumeUl ? 1 : Math.ceil(volumeUl / pulseVolumeUl);
    const lastVolumeUl = volumeUl - (count - 1) * pulseVolumeUl;
    const cycleSeconds = pulseVolumeUl * 60 / averageFlowUlMin;
    const onSeconds = pulseVolumeUl * 60 / PULSE_BASE_FLOW_UL_MIN;
    const lastCycleSeconds = lastVolumeUl * 60 / averageFlowUlMin;
    const lastOnSeconds = lastVolumeUl * 60 / PULSE_BASE_FLOW_UL_MIN;
    return {
      baseFlowUlMin: PULSE_BASE_FLOW_UL_MIN, averageFlowUlMin, pulseVolumeUl,
      cycleSeconds, onSeconds, offSeconds: cycleSeconds - onSeconds,
      count, lastVolumeUl, lastCycleSeconds, lastOnSeconds,
      lastOffSeconds: lastCycleSeconds - lastOnSeconds,
      // Including the proportional final hold makes V / total time equal the
      // requested average. Actual liquid delivery finishes before that hold.
      includesFinalOff: true,
      dutyCycle: averageFlowUlMin / PULSE_BASE_FLOW_UL_MIN,
      hardwareVolumeRepresentable: Number.isInteger(volumeUl)
    };
  }

  /**
   * Evaluate the theoretical fluid state at an action-local time. A pulse is
   * on over [start, start + onSeconds), then off. Dose advances only while on.
   * cycleIndex is zero-based; after the final hold it equals pulse.count.
   * No device readback or pressure/flow measurement is implied by this model.
   */
  function deliveryAt(action, elapsedSec = 0) {
    if (!object(action) || !finite(action.durationSec) || action.durationSec < 0) {
      throw new TypeError('The action must have a valid durationSec.');
    }
    if (!finite(elapsedSec)) throw new TypeError('Action elapsed time must be a finite number of seconds.');
    const elapsed = Math.min(action.durationSec, Math.max(0, elapsedSec));
    const complete = action.type !== 'checkpoint' && elapsed >= action.durationSec;
    const fluid = action.type === 'dispense' || action.type === 'aspirate';
    let deliveredUl = 0;
    let on = false;
    let cycleIndex = null;
    let instantFlowUlMin = 0;
    if (fluid && finite(action.volumeUl) && action.volumeUl > 0) {
      if (action.deliveryMode === 'pulsed') {
        const pulse = action.pulse;
        if (!object(pulse) || !finite(pulse.cycleSeconds) || pulse.cycleSeconds <= 0 ||
            !integer(pulse.count) || pulse.count < 1 || !finite(pulse.pulseVolumeUl) ||
            pulse.pulseVolumeUl <= 0 || !finite(pulse.baseFlowUlMin) || pulse.baseFlowUlMin <= 0 ||
            !finite(pulse.lastVolumeUl) || pulse.lastVolumeUl <= 0) {
          throw new TypeError('The pulsed action is missing valid cycle settings.');
        }
        if (complete) {
          cycleIndex = pulse.count;
          deliveredUl = action.volumeUl;
        } else {
          cycleIndex = Math.min(pulse.count - 1, Math.floor(elapsed / pulse.cycleSeconds));
          const cycleElapsed = Math.max(0, elapsed - cycleIndex * pulse.cycleSeconds);
          const cycleVolume = cycleIndex === pulse.count - 1 ? pulse.lastVolumeUl : pulse.pulseVolumeUl;
          const onSeconds = cycleVolume * 60 / pulse.baseFlowUlMin;
          deliveredUl = Math.min(action.volumeUl,
            cycleIndex * pulse.pulseVolumeUl + Math.min(cycleVolume, cycleElapsed * pulse.baseFlowUlMin / 60));
          on = cycleElapsed < onSeconds;
          instantFlowUlMin = on ? pulse.baseFlowUlMin : 0;
        }
      } else {
        deliveredUl = complete ? action.volumeUl : action.volumeUl * (elapsed / action.durationSec);
        on = !complete;
        instantFlowUlMin = on ? action.flowUlMin : 0;
      }
    }
    const delivery = action.type === 'dispense' && finite(action.formalVolumeUl);
    const transitionUl = delivery && finite(action.transitionUl) ? action.transitionUl : 0;
    const transitionDeliveredUl = delivery ? Math.min(transitionUl, deliveredUl) : 0;
    const formalDeliveredUl = delivery ? Math.min(action.formalVolumeUl, Math.max(0, deliveredUl - transitionUl)) : 0;
    const phase = delivery ? (deliveredUl < transitionUl ? 'transition' : 'formal') : action.phase;
    const pistonUl = !fluid ? null : action.type === 'aspirate' ?
      Math.min(action.pistonToUl, action.pistonFromUl + deliveredUl) :
      Math.max(action.pistonToUl, action.pistonFromUl - deliveredUl);
    return { deliveredUl, pistonUl, formalDeliveredUl, transitionDeliveredUl,
      phase, on, cycleIndex, instantFlowUlMin, complete };
  }

  function compile(project) {
    return buildPlan(project, assertValid(project));
  }

  function compilePrime(project, step) {
    // Use the configured ports and hardware without copying the draft timeline
    // into the job. A draft may be empty or contain unfinished experimental steps.
    const job = { format: project?.format, version: project?.version, name: project?.name,
      hardware: project?.hardware, ports: project?.ports, steps: [step] };
    if (project && own(project, 'experiment')) job.experiment = project.experiment;
    if (project && own(project, 'inventory')) job.inventory = project.inventory;
    return buildPlan(job, assertValid(job, true));
  }

  function buildPlan(project, report) {
    const projectSnapshot = deepFreeze(copy(project));
    const actions = [];
    const strokes = [];
    const perPortConsumption = {};
    for (let id = 1; id <= 8; id++) perPortConsumption[id] = 0;
    let totalSeconds = 0;
    let totalDoseUl = 0;
    let totalTransitionUl = 0;
    let totalWasteUl = 0;
    function add(step, values) {
      const action = Object.assign({ id: step.id + '/action-' + (actions.length + 1), stepId: step.id }, values);
      totalSeconds += action.durationSec;
      actions.push(action);
      return action;
    }
    function select(step, portId, phase) {
      add(step, { type: 'select', portId, phase, durationSec: 0, durationKnown: false,
        label: 'Select ' + portLabel(projectSnapshot, portId) });
    }
    function aspirate(step, portId, volumeUl, flowUlMin, phase) {
      perPortConsumption[portId] += volumeUl;
      add(step, { type: 'aspirate', portId, volumeUl, flowUlMin, phase,
        deliveryMode: 'continuous', durationSec: volumeUl * 60 / flowUlMin, durationKnown: true, pistonFromUl: 0, pistonToUl: volumeUl,
        label: 'Aspirate from ' + portLabel(projectSnapshot, portId) + ': ' + volumeUl + ' µL' });
    }
    function dispense(step, portId, volumeUl, flowUlMin, phase, extra) {
      add(step, Object.assign({ type: 'dispense', portId, volumeUl, flowUlMin, phase,
        deliveryMode: 'continuous', durationSec: volumeUl * 60 / flowUlMin, durationKnown: true, pistonFromUl: volumeUl, pistonToUl: 0,
        label: 'Dispense to ' + portLabel(projectSnapshot, portId) + ': ' + volumeUl + ' µL' }, extra || {}));
    }
    projectSnapshot.steps.forEach(step => {
      if (step.type === 'prime') {
        const primeCount = Math.ceil(step.volumeUl / step.strokeUl);
        for (let primeIndex = 1; primeIndex <= primeCount; primeIndex++) {
          const primeStrokeUl = Math.min(step.strokeUl, step.volumeUl - (primeIndex - 1) * step.strokeUl);
          strokes.push(primeStrokeUl);
          const start = actions.length;
          select(step, step.sourcePort, 'prime');
          aspirate(step, step.sourcePort, primeStrokeUl, step.flowUlMin, 'prime');
          select(step, step.wastePort, 'prime');
          dispense(step, step.wastePort, primeStrokeUl, step.flowUlMin, 'prime');
          totalWasteUl += primeStrokeUl;
          for (let i = start; i < actions.length; i++) {
            Object.assign(actions[i], { primeIndex, primeCount, primeStrokeUl });
          }
        }
      } else if (step.type === 'infuse') {
        for (let cycle = 0; cycle < step.conditioningCycles; cycle++) {
          select(step, step.sourcePort, 'conditioning');
          aspirate(step, step.sourcePort, step.conditioningUl, step.aspirateFlowUlMin, 'conditioning');
          select(step, step.wastePort, 'conditioning');
          dispense(step, step.wastePort, step.conditioningUl, step.aspirateFlowUlMin, 'conditioning');
          totalWasteUl += step.conditioningUl;
        }
        const volume = step.volumeUl + step.transitionUl;
        select(step, step.sourcePort, 'preparation');
        aspirate(step, step.sourcePort, volume, step.aspirateFlowUlMin, 'preparation');
        select(step, step.chipPort, 'delivery');
        const pulsed = step.flowUlMin < PULSE_BASE_FLOW_UL_MIN;
        const deliverySettings = pulsed ? {
          deliveryMode: 'pulsed',
          pulse: pulsePlan(volume, step.flowUlMin, own(step, 'pulseVolumeUl') ? step.pulseVolumeUl : 1)
        } : { deliveryMode: 'continuous' };
        dispense(step, step.chipPort, volume, step.flowUlMin, 'delivery', {
          ...deliverySettings,
          formalVolumeUl: step.volumeUl, transitionUl: step.transitionUl, sourcePort: step.sourcePort,
          label: portLabel(projectSnapshot, step.sourcePort) + ' → ' + portLabel(projectSnapshot, step.chipPort) +
            '; displacement ' + step.transitionUl + ' + target ' + step.volumeUl + ' µL; ' +
            (pulsed ? 'pulsed average ' + step.flowUlMin + ' µL/min (includes final interval)' : 'continuous delivery ' + step.flowUlMin + ' µL/min')
        });
        totalDoseUl += step.volumeUl;
        totalTransitionUl += step.transitionUl;
      } else if (step.type === 'wash') {
        for (let cycle = 0; cycle < step.cycles; cycle++) {
          select(step, step.washPort, 'wash');
          aspirate(step, step.washPort, step.volumeUl, step.aspirateFlowUlMin, 'wash');
          select(step, step.wastePort, 'wash');
          dispense(step, step.wastePort, step.volumeUl, step.flowUlMin, 'wash');
          totalWasteUl += step.volumeUl;
        }
      } else if (step.type === 'checkpoint') {
        // A checkpoint adds no modeled time. Only explicit confirmation may finish it.
        add(step, { type: 'checkpoint', portId: null, phase: 'checkpoint', durationSec: 0,
          durationKnown: false, label: step.label });
      } else {
        add(step, { type: 'wait', portId: null, phase: 'wait', durationSec: step.durationSec,
          durationKnown: true, label: step.label });
      }
    });
    if (!Number.isFinite(totalSeconds)) throw new Error('The estimated total duration exceeds the supported numeric range.');
    // Air and fluid can both move during priming. Consumption and waste then
    // represent nominal plunger displacement, not measured liquid volumes.
    return { actions, totalSeconds, totalDoseUl, totalTransitionUl, totalWasteUl,
      ...(strokes.length ? { strokes, volumeBasis: 'nominal-piston' } : {}),
      perPortConsumption, projectSnapshot, warnings: report.warnings, excludesValveTime: true };
  }

  // Keep the in-memory planner / hardware job at v1. Files with explicit
  // segment IDs use a v2 envelope so older readers cannot silently apply
  // the default diameter to every segment.
  function hasSegmentDiameters(project) {
    const t = project?.hardware?.tubing;
    return t?.commonDiameterMm != null || Object.values(t?.portsDiameterMm || {}).some(n => n != null);
  }
  function serialize(project, compact = false) {
    assertValid(project);
    const file = hasSegmentDiameters(project) ? {...project, version:2} : project;
    return compact ? JSON.stringify(file) : JSON.stringify(file, null, 2) + '\n';
  }

  function parse(json) {
    if (typeof json !== 'string') throw new Error('Provide JSON text.');
    const size = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(json).length : json.length * 3;
    if (size > LIMITS.jsonBytes) throw new Error('The protocol file must not exceed 2 MiB.');
    let project;
    try { project = JSON.parse(json); }
    catch (_) { throw new Error('The JSON text could not be parsed.'); }
    if (project?.version === 2 && hasSegmentDiameters(project)) project.version = VERSION;
    assertValid(project);
    return project;
  }

  return Object.freeze({ FORMAT, VERSION, ROLES, BAUDRATES, LIMITS,
    PULSE_BASE_FLOW_UL_MIN, LOW_FLOW_WARNING, newId, portLabel, deliveryAt,
    defaultProject, defaultTubing, tubingDiameter, tubingPerCm, segmentVolume, tubingVolumes, validateTubing, validate, hardwareStepIssues, compile, compilePrime, hasSegmentDiameters, serialize, parse });
});
