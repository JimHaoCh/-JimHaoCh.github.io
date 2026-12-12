/* Read-only experiment archive. Do not retain complete projects or device settings. */
(function () {
  'use strict';
  const UI = window.MicrowellI18n;
  const key = 'microwell-flow-history-v1';
  const limit = 30, eventLimit = 1000, pageSize = 15;
  const $ = id => document.getElementById('history-' + id);
  const put = (id, value) => UI.put($(id), value);
  const text = value => typeof value === 'string' ? value : '';
  const number = value => Number.isFinite(value) ? value : null;
  const date = value => Number.isFinite(Date.parse(text(value))) ? new Date(value).toISOString() : '';
  const unit = (value, suffix) => Number.isFinite(value) ? Number(value.toFixed(3)) + ' ' + suffix : '—';
  const statusLabels = {completed:'Completed', stopped:'Stopped', interrupted:'Stopped', fault:'Fault'};
  const modes = {simulation:'Simulation', hardware:'Hardware'};
  const tasks = {protocol:'Protocol run', prime:'Line priming'};
  const runKey = row => row.mode + '/' + row.id;
  const own = (dict, value) => Object.prototype.hasOwnProperty.call(dict, value);
  let download, showNotice;
  let saved = [], pending = [], selected = null, eventEnd = 0, unavailable = false, overflow = false;
  const ignored = new Set();

  function element(tag, label, cls) {
    const node = document.createElement(tag);
    if (label != null) UI.put(node, label);
    if (cls) node.className = cls;
    return node;
  }
  function localTime(stamp) {
    const when = new Date(stamp);
    const pad = n => String(n).padStart(2, '0');
    return when.getFullYear() + '-' + pad(when.getMonth()+1) + '-' + pad(when.getDate()) +
      ' ' + pad(when.getHours()) + ':' + pad(when.getMinutes()) + ':' + pad(when.getSeconds());
  }

  // Whitelist the fields needed for review. Keep physical and simulated volumes distinct.
  const eventFields = {
    portId:'port', sourcePort:'source_port', volumeUl:'action_uL', flowUlMin:'flow_uL_min',
    primeIndex:'prime_index', primeCount:'prime_count', primeDischargedUl:'prime_cumulative_strokes_uL',
    pulseIndex:'pulse_index', commandedVolumeUl:'commanded_uL', elapsedCycleSeconds:'cycle_s', latenessSeconds:'lateness_s'
  };
  const eventNumbers = Object.keys(eventFields);
  function summarize(raw, mode, status, id) {
    const snapshot = raw.projectSnapshot || {};
    const steps = Array.isArray(snapshot.steps) ? snapshot.steps : [];
    const prime = steps[0]?.type === 'prime' ? steps[0] : null;
    const log = Array.isArray(raw.events) ? raw.events : [];
    const events = log.slice(-eventLimit).map(item => {
      const e = {at:date(item.wallTime || item.time), seconds:number(item.simulationSeconds ?? item.elapsedSeconds),
        kind:text(item.kind), stepId:text(item.stepId), actionId:text(item.actionId),
        actionType:text(item.actionType), message:text(item.message)};
      for (const k of eventNumbers) if (Number.isFinite(item[k])) e[k] = item[k];
      return e;
    });
    const end = events[events.length - 1];
    const port = id => 'P' + id + ' · ' + text(snapshot.ports?.find(p => p.id === id)?.name);
    return {id, mode, status, name:text(snapshot.name), task:prime ? 'prime' : 'protocol',
      at:date(raw.completedAt || raw.interruptedAt) || end?.at || new Date().toISOString(),
      seconds:number(raw.elapsedSeconds ?? end?.seconds), steps:steps.length,
      formal:prime ? null : number(raw.formalVolumeUl), displacement:prime ? null : number(raw.displacedVolumeUl),
      route:prime ? port(prime.sourcePort) + ' → ' + port(prime.wastePort) : '',
      primeTotal:number(prime?.volumeUl), primeStroke:number(prime?.strokeUl),
      primeRate:number(prime?.flowUlMin), discharged:prime ? number(raw.primeDischargedUl) : null,
      error:text(raw.error), truncated:Boolean(raw.eventsTruncated || log.length > eventLimit), events};
  }
  function readStorage() {
    try {
      const data = localStorage.getItem(key);
      const rows = data == null ? [] : JSON.parse(data);
      if (!Array.isArray(rows) || rows.length > limit || rows.some(row =>
        !row || !text(row.id) || !date(row.at) || !own(modes, row.mode) || !own(tasks, row.task) ||
        !own(statusLabels, row.status) || typeof row.name !== 'string' ||
        !Array.isArray(row.events) || row.events.length > eventLimit || row.events.some(e => typeof e?.message !== 'string')
      )) throw new Error('Invalid archive');
      unavailable = false;
      saved = rows;
    } catch (_) {
      // A read error must never turn into a write of an empty replacement archive.
      unavailable = true;
    }
  }
  function persist(rows) {
    if (unavailable) return false;
    try {
      localStorage.setItem(key, JSON.stringify(rows));
      saved = rows;
      return true;
    } catch (_) { return false; }
  }
  function flush() {
    pending = pending.filter(row => !saved.some(entry => runKey(entry) === runKey(row)));
    while (pending.length && saved.length < limit) {
      if (!persist([pending[pending.length - 1], ...saved])) break;
      pending.pop();
    }
  }
  function record(raw) {
    // Storage and display failures must not propagate into either run engine.
    try {
      const mode = raw?.mode === 'simulation' ? 'simulation' : 'hardware';
      const id = text(mode === 'simulation' ? raw.id : raw?.runId);
      const status = mode === 'simulation' ? raw.status : raw?.state;
      if (!id || !own(statusLabels, status)) return;
      const match = mode + '/' + id;
      if (ignored.has(match) || pending.some(r => runKey(r) === match) || saved.some(r => runKey(r) === match)) return;
      readStorage();
      if (saved.some(r => runKey(r) === match)) return;
      if (pending.length < limit) {
        pending.unshift(summarize(raw, mode, status, id));
        flush();
      } else {
        overflow = true;
      }
      render();
    } catch (_) {
      if ($('warning')) warn('Run history is unavailable. Export the original log from the run monitor.');
    }
  }

  // Prefix spreadsheet formulas even when hidden behind whitespace, then quote all fields.
  function cell(value) {
    let field = String(value ?? '');
    if (typeof value === 'string' && /^[\s\u0000-\u001f\u200b]*[=+\-@＝＋－＠\t\r\n]/u.test(field)) field = "'" + field;
    return '"' + field.replace(/"/g, '""') + '"';
  }
  function csv(name, rows) {
    try {
      const body = '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
      download(name, body, 'text/csv;charset=utf-8');
    } catch (_) { showNotice('Could not export CSV. Check browser download settings.', true); }
  }
  const summaryHeader = ['run_id','mode','task','status','protocol','recorded_utc','elapsed_s','steps_planned',
    'new_reagent_estimate_uL','displacement_estimate_uL','prime_route','prime_planned_uL','prime_stroke_limit_uL',
    'prime_rate_uL_min','prime_completed_strokes_uL','events_kept','events_truncated','error'];
  function summary(row) {
    return [row.id,row.mode,row.task,row.status,row.name,row.at,row.seconds,row.steps,row.formal,
      row.displacement,row.route,row.primeTotal,row.primeStroke,row.primeRate,row.discharged,
      row.events.length,row.truncated,row.error];
  }
  function exportEvents() {
    if (!selected) return;
    const header = [...summaryHeader,'event_utc','event_elapsed_s','event_kind','step_id','action_id','action_type',
      ...Object.values(eventFields),'message'];
    const lead = summary(selected);
    const data = selected.events.map(e => [...lead,e.at,e.seconds,e.kind,e.stepId,e.actionId,e.actionType,
      ...eventNumbers.map(k => e[k]), e.message]);
    if (!data.length) data.push([...lead, ...Array(header.length - lead.length).fill('')]);
    const safe = selected.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0,80);
    csv('microwell-events-' + safe + '.csv', [header,...data]);
  }
  function warn(message) {
    put('warning', message);
    $('warning').hidden = !message;
  }
  function askDelete(open) {
    $('confirm-box').hidden = !open;
    $('remove').hidden = open;
  }
  function removeSelected() {
    if (!selected || $('confirm-box').hidden) return;
    const id = runKey(selected);
    askDelete(false);
    if (pending.includes(selected)) pending = pending.filter(row => row !== selected);
    else {
      readStorage();
      if (!persist(saved.filter(row => runKey(row) !== id))) {
        warn('Could not save this change. Existing records were kept.');
        return;
      }
    }
    ignored.add(id);
    flush();
    render();
  }

  function renderEvents() {
    const events = selected.events;
    const start = Math.max(0, eventEnd - pageSize);
    put('event-count', eventEnd ? UI.message('Events {0}–{1} of {2}',start+1,eventEnd,events.length) : 'No recorded events');
    $('earlier').disabled = start === 0;
    $('later').disabled = eventEnd === events.length;
    $('truncated').hidden = !selected.truncated;
    $('events').replaceChildren();
    for (const e of events.slice(start, eventEnd)) {
      const li = element('li');
      const completed = e.kind === 'action_complete';
      const description = completed ? e.message.replace(/ · Simulation action completed$/, '') : e.message;
      const action = e.actionType === 'wait' ? UI.raw(description) : UI.system(description.split(' · Pulsed average ')[0]);
      const label = completed ? UI.message('{0} · {1}',action,UI.system('Simulation action completed')) : action;
      li.append(element('time',UI.raw(unit(e.seconds,'s'))), element('span',label));
      $('events').append(li);
    }
    $('events').scrollTop = 0;
  }
  function showRecord(row) {
    askDelete(false);
    selected = row;
    $('detail').hidden = !row;
    if (!row) {
      for (const id of ['name','id','facts','note','events','event-count','error']) $(id).replaceChildren();
      return;
    }
    for (const button of $('list').querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.key === runKey(row)));
    }
    put('name', UI.raw(row.name));
    put('id', UI.raw(row.id));
    $('facts').replaceChildren();
    function fact(label, value) {
      const item = element('div');
      item.append(element('dt',label),element('dd',value));
      $('facts').append(item);
    }
    const sim = row.mode === 'simulation';
    fact('Run mode', UI.message('{0} · {1}',UI.system(modes[row.mode]),UI.system(tasks[row.task])));
    fact('Run result', statusLabels[row.status]);
    fact('Recorded locally', UI.raw(localTime(row.at)));
    fact(sim ? 'Simulated duration' : 'Hardware duration', UI.raw(unit(row.seconds,'s')));
    if (row.task === 'prime') {
      fact('Priming route', UI.raw(row.route));
      fact('Prime stroke limit', UI.raw(unit(row.primeStroke,'µL')));
      fact('Planned prime volume', UI.raw(unit(row.primeTotal,'µL')));
      fact('Completed discharge strokes', UI.raw(unit(row.discharged,'µL')));
      fact('Rate (µL/min)', UI.raw(row.primeRate ?? '—'));
      put('note','Priming uses plunger travel. This record does not confirm air removal or liquid volume.');
    } else {
      fact('Steps planned', UI.raw(row.steps));
      fact(sim ? 'Simulated reagent' : 'Reagent estimate', UI.raw(unit(row.formal,'µL')));
      put('note',sim ? 'Simulation values follow the model. No device commands were sent.' :
        'Hardware volumes are position estimates. Verify physical state separately.');
    }
    $('error').hidden = !row.error;
    put('error',UI.report(text(row.error)));
    eventEnd = row.events.length;
    renderEvents();
  }
  function entries() {
    return [...pending,...saved].sort((a,b) => Date.parse(b.at) - Date.parse(a.at));
  }
  function render() {
    const rows = entries(), mode = $('mode').value, task = $('task').value;
    const query = $('search').value.trim().toLowerCase();
    const matches = rows.filter(row => (mode === 'all' || row.mode === mode) &&
      (task === 'all' || row.task === task) &&
      (row.name + ' ' + row.id + ' ' + localTime(row.at)).toLowerCase().includes(query));
    warn(overflow ? 'Storage limit reached. Export the latest log from the run monitor.' :
      unavailable ? 'The run history could not be read. Existing storage was left unchanged.' :
      saved.length >= limit ? 'History is full. Export any unsaved events before closing this page. Delete a saved record to free space.' :
      pending.length ? 'Unsaved records are available only on this page. Export their events before leaving.' : '');
    put('count', UI.message('{0} matches · {1} of 30 saved', matches.length,saved.length));
    $('export-all').disabled = !rows.length;
    $('list').replaceChildren();
    if (!matches.length) $('list').append(element('p', rows.length ? 'No matching runs.' :
      'Run a simulation or operate the controller to create the first record.', 'secondary'));
    for (const row of matches) {
      const button = element('button'), heading = element('span'), bottom = element('span',null,'small secondary');
      button.type = 'button';
      button.dataset.key = runKey(row);
      button.dataset.mode = row.mode;
      const result = element('span',statusLabels[row.status],'small');
      result.dataset.status = row.status;
      heading.append(element('span',modes[row.mode],'mode-label'),result);
      bottom.append(element('span',tasks[row.task]), element('time',UI.raw(localTime(row.at))));
      button.append(heading,element('strong',UI.raw(row.name)),bottom);
      if (pending.includes(row)) button.append(element('span','Not saved','small'));
      button.addEventListener('click', () => showRecord(row));
      $('list').append(button);
    }
    showRecord(matches[0] || null);
  }

  function init(options) {
    download = options.download;
    showNotice = options.showNotice;
    $('search').addEventListener('input', render);
    for (const id of ['mode','task']) $(id).addEventListener('change',render);
    $('earlier').addEventListener('click', () => {
      eventEnd = Math.max(0,eventEnd-pageSize);
      renderEvents();
    });
    $('later').addEventListener('click', () => {
      eventEnd = Math.min(selected.events.length,eventEnd+pageSize);
      renderEvents();
    });
    $('export-all').addEventListener('click', () => csv('microwell-history.csv', [summaryHeader,...entries().map(summary)]));
    $('export-events').addEventListener('click', exportEvents);
    $('remove').addEventListener('click', () => askDelete(true));
    $('cancel').addEventListener('click', () => askDelete(false));
    $('confirm').addEventListener('click',removeSelected);
    window.addEventListener('storage', event => {
      if (event.key === key || event.key === null) {
        readStorage();
        pending = pending.filter(row => !saved.some(entry => runKey(entry) === runKey(row)));
        render();
      }
    });
    readStorage();
    render();
  }
  window.MicrowellArchive = Object.freeze({init,record});
})();
