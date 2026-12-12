/* Read-only rendering from simulation or the last hardware snapshot. */
(function () {
  'use strict';
  const UI = window.MicrowellI18n;
  const $ = id => document.getElementById('flow-' + id);
  const map = $('map');
  const headline = {
    checkpoint:'Manual confirmation required', confirmed:'Manual checkpoint confirmed.', aspirate:'Aspirating', dispense:'Dispensing', select:'Switching valve', wait:'Waiting',
    pulse_off:'Between pulses', paused:'Paused after step', completed:'Completed',
    interrupted:'Simulation interrupted', fault:'Hardware run fault',
    stopped:'Hardware interrupted · Check device state', stopping:'Stop requested · Awaiting service readback',
    unknown:'Status unknown', preflight:'Preflight checks', unconfirmed:'Awaiting readback',
    mismatch:'Valve target differs from readback'
  };
  const isPort = n => Number.isInteger(n) && n >= 1 && n <= 8;
  function simulationMotion(run, record, action) {
    if (run.paused) return run.checkpoint ? 'checkpoint' : 'paused';
    if (!run.running) return record.status === 'completed' ? 'completed' : 'interrupted';
    if (!action) return 'unknown';
    if (action.deliveryMode === 'pulsed' && !window.MicrowellCore.deliveryAt(action, run.elapsedAction).on) return 'pulse_off';
    return action.type;
  }
  function hardwareMotion(status) {
    if (status.state !== 'running') return headline[status.state] ? status.state : 'unknown';
    if (status.phase === 'checkpoint' && status.checkpoint === null) return 'confirmed';
    if (status.phase === 'checkpoint' || status.phase === 'pulse_off' || status.phase === 'wait') return status.phase;
    if (status.motion === 'select' || status.phase === 'select') return 'select';
    if (!['aspirate','dispense'].includes(status.motion) ||
        !isPort(status.motionPort) || !isPort(status.valvePort)) return 'unconfirmed';
    return status.motionPort === status.valvePort ? status.motion : 'mismatch';
  }

  // Keep the same schematic spacing and port indexing as the tubing editor.
  function positionValve(port) {
    const angle = (port - 2) * 45, r = angle * Math.PI / 180;
    const x = 42 - 30 * Math.cos(r), y = 32 - 30 * Math.sin(r);
    const arc = angle ? ' A30 30 0 0 ' + (angle > 0 && angle < 180 ? 1 : 0) + ' ' + x + ' ' + y : '';
    $('arc').setAttribute('d', 'M0 32H12' + arc);
    $('rotor').setAttribute('transform', 'rotate(' + angle + ' 42 32)');
  }

  // During each fluid action only the plunger needs per-frame updates.
  let lastState, lastPosition;
  function render({mode, run, lastRecord, hardwareStatus}) {
    const hardware = mode === 'hardware';
    if (hardware ? (!hardwareStatus || hardwareStatus.state === 'idle') : (!run || !lastRecord)) {
      if (!map.hidden) {
        map.dataset.motion = 'idle';
        map.hidden = true;
      }
      lastState = lastPosition = undefined;
      return;
    }
    if (map.hidden) map.hidden = false;
    const snapshot = (hardware ? hardwareStatus : lastRecord).projectSnapshot;
    const a = hardware ? hardwareStatus : run.compiled.actions[run.index];
    const motion = hardware ? hardwareMotion(a) : simulationMotion(run, lastRecord, a);
    const actual = hardware ? hardwareStatus.valvePort : run.valve;
    const target = hardware ? hardwareStatus.motionPort : a?.portId;
    const uncertain = hardware && ['fault','unknown','stopping','stopped'].includes(motion);
    const port = !uncertain && isPort(actual) ? actual : null;
    const selected = (motion === 'select' || motion === 'mismatch' || motion === 'unconfirmed') && isPort(target);
    const endpoint = selected ? target : port;
    const branch = snapshot?.ports?.find(p => p.id === endpoint);
    const priming = snapshot?.steps?.[0]?.type === 'prime';
    const stroke = priming && !uncertain && !['preflight','completed','interrupted'].includes(motion) &&
      a?.primeIndex > 0 && a.primeCount >= a.primeIndex && a.primeStrokeUl > 0;
    const state = JSON.stringify([mode,motion,port,endpoint,branch?.name,branch?.role,priming,
      stroke && a.primeIndex,stroke && a.primeCount,stroke && a.primeStrokeUl]);
    if (lastState !== state) {
      lastState = state;
      map.dataset.motion = motion;
      const done = hardware && priming ? 'Priming sequence ended · Check for air manually' :
        hardware ? 'Completed — position-based estimate' : 'Simulation completed';
      UI.put($('activity'), motion === 'completed' ? done : headline[motion]);
      UI.put($('note'), hardware ? 'Direction from commands · Flow and air are not measured' : 'Modeled direction and piston position');
      $('prime').hidden = !stroke;
      UI.put($('prime'), stroke ? UI.message('Priming {0}/{1} · {2} µL',a.primeIndex,a.primeCount,a.primeStrokeUl) : '');
      UI.put($('endpoint'), endpoint ? (selected ? UI.message('Target · P{0} · {1}',endpoint,branch?.name || '') :
        UI.raw('P' + endpoint + (branch?.name ? ' · ' + branch.name : ''))) : '—');
      UI.put($('valve-label'), port ? UI.message(hardware ? 'Readback · P{0}' : 'Valve · P{0}',port) : 'Valve · —');
      if (endpoint) {
        $('device').setAttribute('href', branch?.role === 'chip' ? '#tube-chip-icon' :
          branch?.role === 'waste' ? '#tube-waste-icon' : '#tube-bottle-icon');
      } else $('device').removeAttribute('href');
      // A commanded port alone does not establish a connection.
      const connected = port && port === endpoint && !['select','unconfirmed'].includes(motion);
      if (connected) positionValve(port);
      $('arc').setAttribute('visibility', connected ? 'visible' : 'hidden');
      $('rotor').setAttribute('visibility', connected ? 'visible' : 'hidden');
    }
    const position = uncertain ? null : hardware ? hardwareStatus.pumpPositionUl : run.piston;
    const capacity = snapshot?.hardware?.capacityUl || 250;
    const known = Number.isFinite(position) && position >= 0 && position <= capacity;
    const rounded = known ? Number(position.toFixed(2)) : null;
    if (rounded !== lastPosition) {
      lastPosition = rounded;
      UI.put($('pump-label'), known ? UI.message('Piston · {0} µL', rounded) : 'Piston · —');
      const pixels = known ? 37 * rounded / capacity : 0;
      $('fill').setAttribute('width',pixels);
      $('plunger').setAttribute('visibility',known ? 'visible' : 'hidden');
      $('plunger').setAttribute('transform','translate(' + pixels + ' 0)');
    }
  }
  window.MicrowellFlowMap = Object.freeze({render});
})();
