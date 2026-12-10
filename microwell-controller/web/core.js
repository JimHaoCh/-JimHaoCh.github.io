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
  const LOW_FLOW_WARNING = '低於 60 µL/min 時採反覆啟停取得平均流量，瞬時流量不連續且可能不穩定。';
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
      name: 'Microwell 多試劑流程',
      hardware: {
        pumpModel: 'HC-ZS-2-250-A-P2-1-4-R',
        valveModel: 'HC-JYF-X1-1.6-8-4-R',
        capacityUl: 250,
        usableCapacityUl: 250,
        pump: { port: '', address: 128, baudrate: 9600 },
        valve: { port: '', address: 128, baudrate: 9600 }
      },
      ports: [
        { id: 1, name: 'Microwell 晶片', role: 'chip' },
        { id: 2, name: '試劑 1', role: 'reagent' },
        { id: 3, name: '試劑 2', role: 'reagent' },
        { id: 4, name: '試劑 3', role: 'reagent' },
        { id: 5, name: '試劑 4', role: 'reagent' },
        { id: 6, name: '試劑 5', role: 'reagent' },
        { id: 7, name: 'Wash buffer', role: 'wash' },
        { id: 8, name: '廢液', role: 'waste' }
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

  function checkJsonTree(value) {
    const ancestors = new Set();
    let count = 0;
    function visit(item, depth) {
      count += 1;
      if (count > 100000 || depth > 32) throw new Error('流程資料過大或巢狀層級過深。');
      if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
      if (typeof item === 'number') {
        if (!Number.isFinite(item)) throw new Error('流程資料不能含 NaN 或 Infinity。');
        return;
      }
      if (typeof item !== 'object') throw new Error('流程資料只能包含 JSON 值。');
      if (ancestors.has(item)) throw new Error('流程資料不能含循環參照。');
      const proto = Object.getPrototypeOf(item);
      if (!Array.isArray(item) && proto !== Object.prototype && proto !== null) throw new Error('流程資料必須是一般 JSON 物件。');
      ancestors.add(item);
      Object.keys(item).forEach(key => {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new Error('流程資料含不允許的屬性名稱。');
        visit(item[key], depth + 1);
      });
      ancestors.delete(item);
    }
    visit(value, 0);
  }

  function validate(project) {
    const errors = [];
    const warnings = [];
    const problem = (code, message, context) => errors.push(Object.assign({ code, message }, context || {}));
    const warning = (code, message, context) => warnings.push(Object.assign({ code, message }, context || {}));
    try { checkJsonTree(project); }
    catch (error) { problem('JSON_DATA', error.message); return { errors, warnings }; }
    if (!object(project)) {
      problem('PROJECT_OBJECT', '流程必須是 JSON 物件。');
      return { errors, warnings };
    }
    if (project.format !== FORMAT) problem('FORMAT', '這不是 Microwell 工作流檔案。');
    if (project.version !== VERSION) problem('VERSION', '不支援此工作流格式版本。');
    if (typeof project.name !== 'string' || !project.name.trim() || project.name.length > LIMITS.title) {
      problem('PROJECT_NAME', '流程名稱須為 1–120 個字元。');
    }
    const hardware = object(project.hardware) ? project.hardware : {};
    if (!object(project.hardware)) problem('HARDWARE', '缺少硬體設定。');
    for (const field of ['pumpModel', 'valveModel']) {
      if (typeof hardware[field] !== 'string' || !hardware[field].trim() || hardware[field].length > LIMITS.title) {
        problem('MODEL_NAME', '幫浦與閥的型號必須是有效文字。');
      }
    }
    if (hardware.capacityUl !== 250) problem('NOMINAL_CAPACITY', '本設定僅適用額定 250 µL 的幫浦。');
    if (!finite(hardware.usableCapacityUl) || hardware.usableCapacityUl <= 0 || hardware.usableCapacityUl > 250) {
      problem('USABLE_CAPACITY', '可用容量須大於 0，且不可超過額定 250 µL。');
    }
    for (const device of ['pump', 'valve']) {
      const config = hardware[device];
      const deviceName = device === 'pump' ? '幫浦' : '切換閥';
      if (!object(config)) { problem('SERIAL_CONFIG', deviceName + '缺少串列通訊設定。'); continue; }
      if (typeof config.port !== 'string' || config.port.length > 256) problem('SERIAL_PORT', deviceName + '的串列埠格式不正確。');
      if (!integer(config.address) || config.address < 1 || config.address > 247 || config.address === 127) {
        problem('DEVICE_ADDRESS', deviceName + '位址須為 1–247 的整數，且不使用未確認語意的 127。');
      }
      if (!BAUDRATES.includes(config.baudrate)) problem('BAUDRATE', deviceName + '的鮑率不在支援的設定清單。');
    }
    if (object(hardware.pump) && object(hardware.valve) && typeof hardware.pump.port === 'string' &&
        typeof hardware.valve.port === 'string' && hardware.pump.port.trim() &&
        hardware.pump.port.trim().toLowerCase() === hardware.valve.port.trim().toLowerCase()) {
      if (hardware.pump.address === hardware.valve.address) warning('SHARED_ADDRESS', '同一串列埠的泵與閥位址相同；實機共線前須分別確認並配置唯一位址。');
      if (hardware.pump.baudrate !== hardware.valve.baudrate) warning('SHARED_BAUDRATE', '同一串列埠的泵與閥鮑率不同，實機共線設定尚未成立。');
    }

    const ports = new Map();
    const names = new Map();
    if (!Array.isArray(project.ports) || project.ports.length !== 8) problem('PORT_COUNT', '必須保留 1–8 共八個實體孔位。');
    if (Array.isArray(project.ports)) project.ports.forEach(port => {
      if (!object(port)) { problem('PORT_OBJECT', '孔位設定必須是物件。'); return; }
      const context = integer(port.id) ? { portId: port.id } : {};
      if (!integer(port.id) || port.id < 1 || port.id > 8 || ports.has(port.id)) {
        problem('PORT_ID', '實體孔號須為 1–8，且不可重複。', context);
      } else ports.set(port.id, port);
      if (!ROLES.includes(port.role)) problem('PORT_ROLE', '孔位用途不在支援清單。', context);
      if (typeof port.name !== 'string' || port.name.length > LIMITS.name) {
        problem('PORT_NAME', '孔位名稱最多 64 個字元。', context);
      } else if (port.role !== 'unused') {
        const normalized = normalizeName(port.name);
        if (!normalized) problem('PORT_NAME_EMPTY', '使用中的孔位必須命名。', context);
        else if (names.has(normalized)) problem('PORT_NAME_DUPLICATE', '使用中的孔位名稱重複：孔 ' + names.get(normalized) + ' 與孔 ' + port.id + '。', context);
        else names.set(normalized, port.id);
      }
    });
    for (let id = 1; id <= 8; id++) if (!ports.has(id)) problem('PORT_MISSING', '缺少實體孔 ' + id + '。', { portId: id });

    const steps = Array.isArray(project.steps) ? project.steps : [];
    if (!Array.isArray(project.steps)) problem('STEPS', '缺少工作流步驟陣列。');
    if (steps.length === 0) problem('STEPS_EMPTY', '請加入至少一個工作流片段。');
    if (steps.length > LIMITS.steps) problem('STEP_LIMIT', '工作流最多包含 ' + LIMITS.steps + ' 個片段。');
    const ids = new Set();
    let actionsCount = 0;
    let lastSource = null;
    let afterWash = false;
    function ref(step, field, role, context) {
      const id = step[field];
      if (!integer(id) || id < 1 || id > 8) {
        problem('PORT_REFERENCE', field + ' 必須指定實體孔 1–8。', context); return;
      }
      const port = ports.get(id);
      if (!port || port.role !== role) {
        const roleName = { reagent: '試劑／樣品', wash: '洗液', chip: '晶片', waste: '廢液' }[role];
        problem('PORT_ROLE_MISMATCH', '孔 ' + id + ' 必須設定為「' + roleName + '」用途。', Object.assign({}, context, { portId: id }));
      }
    }
    function quantity(value, label, context, allowZero) {
      if (!finite(value) || (allowZero ? value < 0 : value <= 0)) {
        problem('VOLUME', label + (allowZero ? '須為 0 或有限正數。' : '須為有限正數。'), context); return false;
      }
      return true;
    }
    function prepRate(value, label, volume, context) {
      if (!finite(value) || value <= 0) problem('PREPARATION_RATE', label + '須為有限正數，單位 µL/min。', context);
      else {
        if (finite(volume) && !Number.isFinite(volume * 60 / value)) problem('DURATION_OVERFLOW', label + '導致時間超出可計算範圍。', context);
        if (finite(volume) && volume > 0 && volume * 60 / value === 0) problem('DURATION_UNDERFLOW', label + '導致時間小於可計算範圍。', context);
        if (value < PULSE_BASE_FLOW_UL_MIN || !Number.isInteger(value / 60)) {
          warning('HARDWARE_FLOW_RESOLUTION', label + '無法以目前文件的整數 µL/s 速度直接表示；此設定僅可模擬，實機須另行預檢。', context);
        }
      }
    }
    function capacity(volume, context, label) {
      if (finite(volume) && finite(hardware.usableCapacityUl) && volume > hardware.usableCapacityUl + 1e-9) {
        problem('CAPACITY', label + '超過可用容量 ' + hardware.usableCapacityUl + ' µL；不能自動拆段補液。', context);
      }
    }
    steps.forEach((step, index) => {
      if (!object(step)) { problem('STEP_OBJECT', '第 ' + (index + 1) + ' 個片段格式錯誤。'); return; }
      const context = typeof step.id === 'string' ? { stepId: step.id } : {};
      if (typeof step.id !== 'string' || !step.id.trim() || step.id.length > 128 || ids.has(step.id)) {
        problem('STEP_ID', '片段識別碼不可空白或重複，且須小於 129 字元。', context);
      } else ids.add(step.id);
      if (step.type === 'infuse') {
        ref(step, 'sourcePort', 'reagent', context);
        ref(step, 'chipPort', 'chip', context);
        quantity(step.volumeUl, '正式新試劑量', context, false);
        quantity(step.transitionUl, '前段置換量', context, true);
        const total = finite(step.volumeUl) && finite(step.transitionUl) ? step.volumeUl + step.transitionUl : NaN;
        if (finite(step.volumeUl) && finite(step.transitionUl)) {
          if (!Number.isFinite(total)) problem('TOTAL_VOLUME', '前段置換與正式新試劑的加總超出可計算範圍。', context);
          else capacity(total, context, '前段置換與正式新試劑的單次排液量');
        }
        if (!finite(step.flowUlMin) || step.flowUlMin < 1) {
          problem('INFUSION_RATE', '正式注入平均流率須為至少 1 µL/min 的有限數值。', context);
        } else {
          if (finite(total) && total > 0 && total * 60 / step.flowUlMin === 0) problem('DURATION_UNDERFLOW', '正式注入流率導致時間小於可計算範圍。', context);
          if (step.flowUlMin < PULSE_BASE_FLOW_UL_MIN) warning('LOW_FLOW_PULSED', LOW_FLOW_WARNING, context);
          else if (!Number.isInteger(step.flowUlMin / 60)) warning('HARDWARE_FLOW_RESOLUTION', '連續注入流率無法以目前文件的整數 µL/s 速度直接表示；此設定僅可模擬，實機須另行預檢。', context);
        }
        if (own(step, 'pulseVolumeUl') && (!integer(step.pulseVolumeUl) || step.pulseVolumeUl < 1 || step.pulseVolumeUl > 250)) {
          problem('PULSE_VOLUME', '每次脈衝量須為 1–250 µL 的整數；未設定時使用 1 µL。', context);
        }
        if (finite(total) && total > 0 && !Number.isInteger(total)) {
          warning('HARDWARE_VOLUME_RESOLUTION', '本段總排液量含小數；模擬保留完整劑量，末次短脈衝或目標位置無法以目前文件的整數 µL 位置直接表示，實機須另行預檢。', context);
        }
        prepRate(step.aspirateFlowUlMin, '備液吸入流率', total, context);
        quantity(step.conditioningUl, '新試劑預洗量', context, true);
        if (!integer(step.conditioningCycles) || step.conditioningCycles < 0 || step.conditioningCycles > LIMITS.cycles) {
          problem('CONDITIONING_CYCLES', '新試劑預洗循環次數須為 0–100 的整數。', context);
        }
        const conditioningVolumePositive = finite(step.conditioningUl) && step.conditioningUl > 0;
        const conditioningCyclesPositive = integer(step.conditioningCycles) && step.conditioningCycles > 0;
        if (conditioningVolumePositive !== conditioningCyclesPositive) {
          problem('CONDITIONING_PAIR', '新試劑預洗量與循環次數必須同時為 0，或同時大於 0。', context);
        }
        if (conditioningCyclesPositive) {
          ref(step, 'wastePort', 'waste', context);
          capacity(step.conditioningUl, context, '每次新試劑預洗量');
          prepRate(step.aspirateFlowUlMin, '新試劑預洗流率', step.conditioningUl, context);
          if (finite(step.conditioningUl) && !Number.isInteger(step.conditioningUl)) warning('HARDWARE_VOLUME_RESOLUTION', '新試劑預洗量無法以目前文件的整數 µL 位置直接表示；模擬保留原量，實機須另行預檢。', context);
        } else if (afterWash || (lastSource !== null && lastSource !== step.sourcePort)) {
          warning('CONDITIONING_SKIPPED', '本段未安排新試劑對泵與公共流路的預洗；需依殘液校正決定是否加入。', context);
        }
        actionsCount += 4 + (integer(step.conditioningCycles) && step.conditioningCycles > 0 ? step.conditioningCycles * 4 : 0);
        lastSource = step.sourcePort;
        afterWash = false;
      } else if (step.type === 'wash') {
        ref(step, 'washPort', 'wash', context);
        ref(step, 'wastePort', 'waste', context);
        quantity(step.volumeUl, '每次清洗量', context, false);
        capacity(step.volumeUl, context, '每次清洗量');
        if (finite(step.volumeUl) && step.volumeUl > 0 && !Number.isInteger(step.volumeUl)) warning('HARDWARE_VOLUME_RESOLUTION', '清洗量無法以目前文件的整數 µL 位置直接表示；模擬保留原量，實機須另行預檢。', context);
        if (!integer(step.cycles) || step.cycles < 1 || step.cycles > LIMITS.cycles) problem('WASH_CYCLES', '清洗循環次數須為 1–100 的整數。', context);
        prepRate(step.aspirateFlowUlMin, '洗液吸入流率', step.volumeUl, context);
        prepRate(step.flowUlMin, '清洗排液流率', step.volumeUl, context);
        actionsCount += integer(step.cycles) && step.cycles > 0 ? step.cycles * 4 : 0;
        afterWash = true;
      } else if (step.type === 'wait') {
        if (!finite(step.durationSec) || step.durationSec < 0 || step.durationSec > 604800) problem('WAIT_DURATION', '等待時間須介於 0 秒與 7 天之間。', context);
        if (typeof step.label !== 'string' || !step.label.trim() || step.label.length > LIMITS.title) problem('WAIT_LABEL', '等待片段名稱須為 1–120 個字元。', context);
        actionsCount += 1;
      } else problem('STEP_TYPE', '不支援的片段類型。', context);
    });
    if (actionsCount > LIMITS.actions) problem('ACTION_LIMIT', '展開後的動作超過 ' + LIMITS.actions + ' 項，請縮短流程或降低循環次數。');
    warning('HARDWARE_UNVERIFIED', '實機操作仍待水路校正；脈衝啟停時序、閥位完成判準與定量需依實體設備驗證。');
    warning('TIME_ESTIMATE', '時間是理論吸排液與等待時間；脈衝包含末次停流等待，不含閥切換、到位確認、加減速或通訊延遲。');
    warning('INITIAL_STATE', '離線模擬以活塞可用液量 0 µL 開始；灌管、排泡與液體狀態須另行確認。');
    if (steps.some(step => object(step) && step.type === 'infuse')) warning('TRANSITION_UNCALIBRATED', '前段置換量與晶片入口的新試劑判定需依實際管路校正；預設數字僅為示例。');
    return { errors, warnings };
  }

  function assertValid(project) {
    const report = validate(project);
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
    return '孔 ' + id + (port && port.name ? '｜' + port.name : '');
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
      throw new TypeError('動作必須含有效的 durationSec。');
    }
    if (!finite(elapsedSec)) throw new TypeError('動作經過時間須為有限秒數。');
    const elapsed = Math.min(action.durationSec, Math.max(0, elapsedSec));
    const complete = elapsed >= action.durationSec;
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
          throw new TypeError('脈衝動作缺少有效的週期設定。');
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
    const report = assertValid(project);
    const projectSnapshot = deepFreeze(copy(project));
    const actions = [];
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
        label: '選通 ' + portLabel(projectSnapshot, portId) });
    }
    function aspirate(step, portId, volumeUl, flowUlMin, phase) {
      perPortConsumption[portId] += volumeUl;
      add(step, { type: 'aspirate', portId, volumeUl, flowUlMin, phase,
        deliveryMode: 'continuous', durationSec: volumeUl * 60 / flowUlMin, durationKnown: true, pistonFromUl: 0, pistonToUl: volumeUl,
        label: '從 ' + portLabel(projectSnapshot, portId) + ' 吸入 ' + volumeUl + ' µL' });
    }
    function dispense(step, portId, volumeUl, flowUlMin, phase, extra) {
      add(step, Object.assign({ type: 'dispense', portId, volumeUl, flowUlMin, phase,
        deliveryMode: 'continuous', durationSec: volumeUl * 60 / flowUlMin, durationKnown: true, pistonFromUl: volumeUl, pistonToUl: 0,
        label: '排至 ' + portLabel(projectSnapshot, portId) + '：' + volumeUl + ' µL' }, extra || {}));
    }
    projectSnapshot.steps.forEach(step => {
      if (step.type === 'infuse') {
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
            '；置換 ' + step.transitionUl + ' + 正式 ' + step.volumeUl + ' µL，' +
            (pulsed ? '啟停平均 ' + step.flowUlMin + ' µL/min（含末次停流）' : '連續排液 ' + step.flowUlMin + ' µL/min')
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
      } else {
        add(step, { type: 'wait', portId: null, phase: 'wait', durationSec: step.durationSec,
          durationKnown: true, label: step.label });
      }
    });
    if (!Number.isFinite(totalSeconds)) throw new Error('理論總時間超出可計算範圍。');
    return { actions, totalSeconds, totalDoseUl, totalTransitionUl, totalWasteUl,
      perPortConsumption, projectSnapshot, warnings: report.warnings, excludesValveTime: true };
  }

  function serialize(project) {
    assertValid(project);
    return JSON.stringify(project, null, 2) + '\n';
  }

  function parse(json) {
    if (typeof json !== 'string') throw new Error('請提供 JSON 文字。');
    const size = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(json).length : json.length * 3;
    if (size > LIMITS.jsonBytes) throw new Error('流程檔案不可超過 2 MiB。');
    let project;
    try { project = JSON.parse(json); }
    catch (_) { throw new Error('JSON 格式無法解析。'); }
    assertValid(project);
    return project;
  }

  return Object.freeze({ FORMAT, VERSION, ROLES, BAUDRATES, LIMITS,
    PULSE_BASE_FLOW_UL_MIN, LOW_FLOW_WARNING, newId, portLabel, deliveryAt,
    defaultProject, validate, compile, serialize, parse });
});
