/* Read-only experiment archive. Never persist complete projects or device settings here. */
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
  const archiveStates = {complete:'Archive complete', incomplete:'Archive incomplete', unavailable:'Archive unavailable', pending:'Archive pending'};
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
  const runKey = row => row.mode + '/' + row.id;
  const own = (dict, value) => Object.prototype.hasOwnProperty.call(dict, value);
  let download, showNotice, exportHardwareArchive;
  let saved = [], pending = [], selected = null, eventEnd = 0, unavailable = false, overflow = false;
  const ignored = new Set();
  // Full simulation snapshots stay in this tab only. Bound the cache while keeping the latest run.
  const simulationLogs = new Map();
  function cacheSimulation(id, raw) {
    const json = JSON.stringify(raw);
    simulationLogs.set(id, json);
    let size = 0;
    for (const entry of simulationLogs.values()) size += entry.length;
    while (simulationLogs.size > 1 && (simulationLogs.size > limit || size > 12000000)) {
      const first = simulationLogs.keys().next().value;
      size -= simulationLogs.get(first).length;
      simulationLogs.delete(first);
    }
  }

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
    const metadata = snapshot.experiment;
    const experiment = metadata && text(metadata.id) ? {id:metadata.id, chipId:text(metadata.chipId),
      operator:text(metadata.operator), notes:text(metadata.notes)} : undefined;
    const steps = Array.isArray(snapshot.steps) ? snapshot.steps : [];
    const checkpoints = new Map(steps.filter(step => step.type === 'checkpoint').map(step => [step.id, text(step.label)]));
    const prime = steps[0]?.type === 'prime' ? steps[0] : null;
    const log = Array.isArray(raw.events) ? raw.events : [];
    const events = log.slice(-eventLimit).map(item => {
      const e = {at:date(item.wallTime || item.time), seconds:number(item.simulationSeconds ?? item.elapsedSeconds),
        kind:text(item.kind), stepId:text(item.stepId), actionId:text(item.actionId),
        actionType:text(item.actionType), message:text(item.message)};
      if (e.actionType === 'checkpoint' || e.kind === 'checkpoint_waiting' || e.kind === 'checkpoint_confirmed') {
        e.actionType = 'checkpoint';
        e.label = text(item.label) || checkpoints.get(e.stepId) || '';
      }
      for (const k of eventNumbers) if (Number.isFinite(item[k])) e[k] = item[k];
      return e;
    });
    const end = events[events.length - 1];
    const port = id => 'P' + id + ' · ' + text(snapshot.ports?.find(p => p.id === id)?.name);
    return {id, mode, status, experiment, name:text(snapshot.name), task:prime ? 'prime' : 'protocol',
      archiveState:mode === 'hardware' && own(archiveStates, text(raw.archiveState)) ? raw.archiveState : undefined,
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
        if (mode === 'simulation') cacheSimulation(id, raw);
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
    'prime_rate_uL_min','prime_completed_strokes_uL','events_kept','events_truncated','error',
    'experiment_id','chip_id','operator','experiment_notes','archive_state'];
  function summary(row) {
    return [row.id,row.mode,row.task,row.status,row.name,row.at,row.seconds,row.steps,row.formal,
      row.displacement,row.route,row.primeTotal,row.primeStroke,row.primeRate,row.discharged,
      row.events.length,row.truncated,row.error,row.experiment?.id,row.experiment?.chipId,
      row.experiment?.operator,row.experiment?.notes,row.archiveState];
  }
  function exportEvents() {
    if (!selected) return;
    const header = [...summaryHeader,'event_utc','event_elapsed_s','event_kind','step_id','action_id','action_type',
      ...Object.values(eventFields),'message','checkpoint_label'];
    const lead = summary(selected);
    const data = selected.events.map(e => [...lead,e.at,e.seconds,e.kind,e.stepId,e.actionId,e.actionType,
      ...eventNumbers.map(k => e[k]), e.message, e.label]);
    if (!data.length) data.push([...lead, ...Array(header.length - lead.length).fill('')]);
    const safe = selected.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0,80);
    csv('microwell-events-' + safe + '.csv', [header,...data]);
  }
  function exportSource(row) {
    if (row.mode === 'simulation' && simulationLogs.has(row.id)) return 'simulation';
    if (row.mode === 'hardware' && uuid.test(row.id) && location.protocol !== 'file:' &&
        ['complete','incomplete'].includes(row.archiveState) && typeof exportHardwareArchive === 'function') return 'hardware';
    return 'browser';
  }
  async function exportJson() {
    const row = selected;
    if (!row || $('export-json').disabled) return;
    $('export-json').disabled = true;
    try {
      const source = exportSource(row);
      if (source === 'hardware') {
        await exportHardwareArchive(row.id);
      } else {
        const safe = row.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0,80);
        const body = source === 'simulation' ? simulationLogs.get(row.id)
          : JSON.stringify({format:'microwell-browser-history',version:1,record:row},null,2);
        download('microwell-' + source + '-' + safe + '.json',body,'application/json;charset=utf-8');
      }
    } catch (_) {
      showNotice('Could not export JSON. Check the selected record and download settings.', true);
    } finally {
      $('export-json').disabled = false;
    }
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
    if (selected.mode === 'simulation') simulationLogs.delete(selected.id);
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
      const checkpoint = e.actionType === 'checkpoint';
      const custom = e.actionType === 'wait' || (checkpoint && (completed || e.kind === 'action_start'));
      const action = custom ? UI.raw(description) : UI.system(description.split(' · Pulsed average ')[0]);
      let label = completed ? UI.message('{0} · {1}',action,UI.system('Simulation action completed')) : action;
      if (checkpoint && !custom && text(e.label)) label = UI.message('{0} · {1}',label,UI.raw(e.label));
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
    function fact(label, value, cls) {
      const item = element('div', null, cls);
      item.append(element('dt',label),element('dd',value));
      $('facts').append(item);
    }
    const sim = row.mode === 'simulation';
    const exp = row.experiment;
    if (exp?.id) {
      fact('Experiment ID', UI.raw(exp.id));
      fact('Chip ID', UI.raw(exp.chipId || '—'));
      fact('Operator', UI.raw(exp.operator || '—'));
    }
    fact('Run mode', UI.message('{0} · {1}',UI.system(modes[row.mode]),UI.system(tasks[row.task])));
    fact('Run result', statusLabels[row.status]);
    fact('Recorded locally', UI.raw(localTime(row.at)));
    fact(sim ? 'Simulated duration' : 'Hardware duration', UI.raw(unit(row.seconds,'s')));
    if (!sim && own(archiveStates, text(row.archiveState))) {
      fact('Local device archive', archiveStates[row.archiveState], row.archiveState === 'complete' ? '' : 'archive-incomplete');
    }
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
    if (text(exp?.notes)) fact('Experiment notes', UI.raw(exp.notes), 'archive-notes');
    const source = exportSource(row);
    put('export-json', {simulation:'Simulation log (JSON)',hardware:'Device archive (JSON)',browser:'Browser record (JSON)'}[source]);
    $('note').append(UI.text(' '), UI.text({
      simulation:'The simulation log includes device settings. Export while available in this tab.',
      hardware:'The archive includes device settings. Verify the exported archive state before analysis.',
      browser:'This JSON contains only the retained browser history.'
    }[source]));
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
      [row.name, row.id, localTime(row.at), text(row.experiment?.id), text(row.experiment?.chipId)]
        .some(value => value.toLowerCase().includes(query)));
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
      button.append(heading,element('strong',UI.raw(row.name)));
      if (text(row.experiment?.id)) {
        const ref = element('span',null,'small archive-reference');
        ref.append(element('span',UI.raw(row.experiment.id)));
        if (text(row.experiment.chipId)) ref.append(element('span',UI.message('Chip {0}',UI.raw(row.experiment.chipId))));
        button.append(ref);
      }
      button.append(bottom);
      if (pending.includes(row)) button.append(element('span','Not saved','small'));
      button.addEventListener('click', () => showRecord(row));
      $('list').append(button);
    }
    showRecord(matches[0] || null);
  }

  function init(options) {
    download = options.download;
    showNotice = options.showNotice;
    exportHardwareArchive = options.exportHardwareArchive;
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
    $('export-json').addEventListener('click', exportJson);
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
