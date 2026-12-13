/* Microwell Flow UI. Simulation never calls serial-control endpoints. */
(function () {
  'use strict';
  const Core = window.MicrowellCore;
  const $ = id => document.getElementById(id);
  const UI = window.MicrowellI18n;
  const msg = UI.message;
  const Prime = window.MicrowellPrime, Templates = window.MicrowellTemplates;
  const Archive = window.MicrowellArchive;
  const Cal=window.MicrowellCalibration, Stock=window.MicrowellInventory, Liquids=window.MicrowellLiquids;
  const Dashboard=window.MicrowellDashboard,Acceptance=window.MicrowellAcceptance;
  let toolsPage='dead',reviewSupplyReady=true;
  // Measurement identity is independent of display language and target dose.
  // Both the common line and the chosen outlet can retain a previous liquid.
  function routeKey(p,step){
    const h=p.hardware,t=h.tubing||Core.defaultTubing();
    // A uniform route retains its legacy calibration key, even if that bore
    // was entered explicitly. Only the effective IDs for this route matter.
    const commonID=Core.tubingDiameter(t);
    const tube=id=>{
      const port=p.ports.find(item=>item.id===id);
      if(!port)return null;
      const segment=[id,port.role,port.name,t.portsCm?.[id]??null];
      const diameter=Core.tubingDiameter(t,id);
      if(diameter!==commonID)segment.push(diameter);
      return segment;
    };
    const device=key=>{
      const port=h[key], paired=h.usbPairing?.[key];
      return [h[key+'Model'],port?.port,port?.address,port?.baudrate,
        paired?.serial_number,paired?.serial,paired?.vid,paired?.pid,paired?.location];
    };
    let previousOutlet=null,previousCommon=null;
    for(const prior of p.steps){
      if(prior.id===step.id)break;
      if(prior.type==='infuse'){
        previousCommon=prior.sourcePort;
        if(prior.chipPort===step.chipPort)previousOutlet=prior.sourcePort;
      }else if(prior.type==='wash')previousCommon=prior.washPort;
    }
    return JSON.stringify(['route-v1',tube(step.sourcePort),tube(step.chipPort),
      commonID,t.commonCm??null,tube(previousOutlet),tube(previousCommon),
      h.usableCapacityUl,device('pump'),device('valve'),step.flowUlMin,step.aspirateFlowUlMin,
      step.flowUlMin<60?(step.pulseVolumeUl??1):null,step.conditioningCycles||0,
      step.conditioningUl||0,step.conditioningCycles?tube(step.wastePort):null]);
  }
  function renderTools(){
    UI.put($('tools-experiment'),experimentText(currentExperiment()));
    $('tools-unsaved').hidden=!unsaved;
    for(const id of ['dead','rate','stock','liquid']){
      $('tool-'+id).setAttribute('aria-pressed',String(id===toolsPage));
      $('tool-'+id+'-body').hidden=id!==toolsPage;
    }
    if(toolsPage==='stock')Stock.render();
    else if(toolsPage==='liquid')Liquids.render();
    else Cal.render();
    lockTools(locked()||apiBusy);
  }
  function openTool(id){
    toolsPage=id;
    chooseTab('tools');
    window.scrollTo?.(0,0);
  }
  function lockTools(busy){
    $('tube-tools').disabled=busy||!matchingTubeSteps().length;
    $('tools-undo').disabled=busy||!undoStack.length;
    $('tools-redo').disabled=busy||!redoStack.length;
    Cal.locks(busy);Stock.locks(busy);Liquids.locks(busy);
  }
  function checkMeasurements(notes){
    if(!project.calibration)return;
    const {dead,flow}=project.calibration;
    project.steps.forEach((step,index)=>{
      if(step.type!=='infuse')return;
      const key=routeKey(project,step);
      const same=r=>r.stepId===step.id;
      const fits=r=>same(r)&&r.key===key&&r.flowUlMin===step.flowUlMin&&
        r.sourcePort===step.sourcePort&&r.chipPort===step.chipPort;
      if([dead,flow].some(rows=>rows.some(same)&&!rows.some(fits))){
        notes.append(el('li',msg('Step {0} · Calibration settings have changed. Recheck the entered displacement and flow.',index+1)));
      }
    });
  }

  function renderFlow(){
    const status=hardwareStopRequested&&hardwareStatus?.state==='running'
      ? {...hardwareStatus,state:'stopping'} : hardwareStatus;
    const view={mode:monitorMode,run,lastRecord,hardwareStatus:status};
    window.MicrowellFlowMap.render(view);
    Liquids.monitor(view);
  }
  function recordTerminal(record){
    // A storage problem must never enter the controller's error path.
    try{Archive.record(record);}catch{showNotice('Could not save history. Export the current log as JSON.',true);}
  }
  const inspector = $('step-inspector');
  const workspace = document.querySelector('.workspace');
  const narrow = window.matchMedia ? window.matchMedia('(max-width: 800px)') : null;
  const STORAGE_KEY = 'microwell-flow-project-v1';
  const LOW_FLOW_WARNING = 'Below 60 µL/min, delivery is pulsed and may be unstable. The set rate is a time average.';
  const ROLES = {reagent:'Reagent',wash:'Wash',chip:'Chip inlet',waste:'Waste',unused:'Unused'};
  const clone = value => JSON.parse(JSON.stringify(value));
  const uid = () => window.crypto && crypto.randomUUID ? crypto.randomUUID() : 'step-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const fmt = value => Number.isFinite(value) ? Number(value.toFixed(3)).toLocaleString('en-US',{maximumFractionDigits:3}) : 'Not set';
  const clock = seconds => {if(!Number.isFinite(seconds)||seconds<0)return 'Not set';const n=Math.floor(seconds),h=Math.floor(n/3600),m=Math.floor(n%3600/60),s=n%60;return (h?String(h).padStart(2,'0')+':':'')+String(m).padStart(2,'0')+':'+String(s).padStart(2,'0');};
  const el = (tag,text,className) => {const node=document.createElement(tag);if(text!==undefined&&text!==null)UI.put(node,text);if(className)node.className=className;return node;};
  let project, selectedId=null, undoStack=[], redoStack=[], inspected=false, run=null, lastRecord=null, animationId=null, draggedId=null;
  let apiInfo=null, apiBusy=false, activeTab='protocol', unsaved=false;
  let monitorMode='simulation', manualStopWarning='';
  let mutationInProgress=false, inspectorStep=null, inspectorType=null, renderedPorts=[];
  const detailsOpen=new Set(), deviceProbe={pump:null,valve:null};
  let hardwareStatus=null,hardwareTimer=null,hardwareStarting=false,hardwareDiscovering=false,hardwareStopRequested=false,hardwareFollow=false,hardwareEpoch=0;
  let runInteractionEpoch=null, checkpointPress=null, pendingStartId=null;
  const HARDWARE_STATES=['idle','preflight','running','stopping','completed','stopped','fault'];
  if(!Core){$('notice').hidden=false;UI.put($('notice'),'core.js is missing. Keep the complete program folder together, then open index.html.');$('notice').classList.add('error');return;}
  project=Core.defaultProject();project.experiment=freshExperiment();
  // Only a newly created example takes names from the current language.
  // A restored draft or imported project's strings are experiment data.
  project.name=UI.display(project.name);
  for(const port of project.ports) port.name=UI.display(port.name);
  try{const saved=localStorage.getItem(STORAGE_KEY);if(saved){project=Core.parse(saved);UI.put($('save-status'),'Restored the previous draft from this browser.');}}catch(error){UI.put($('save-status'),'Draft was not restored: '+error.message);$('save-status').classList.add('error');}
  selectedId=project.steps.length?project.steps[0].id:null;

  // One experiment may include multiple independent priming and protocol runs.
  // Legacy drafts stay unchanged until edited, exported or run.
  function freshExperiment(operator=''){
    const d=new Date(),two=n=>String(n).padStart(2,'0');
    const date=d.getFullYear()+two(d.getMonth()+1)+two(d.getDate());
    return {id:'EXP-'+date+'-'+uid().replace(/-/g,'').slice(-8).toUpperCase(),chipId:'',operator,notes:''};
  }
  let suggestedExperiment=freshExperiment();
  function currentExperiment(){return project.experiment||suggestedExperiment;}
  function experimentText(exp){
    return exp.chipId ? msg('Experiment {0} · Chip {1}',UI.raw(exp.id),UI.raw(exp.chipId)) :
      msg('Experiment {0}',UI.raw(exp.id));
  }
  function renderExperiment(){
    const exp=currentExperiment();
    for(const key of ['id','chipId','operator','notes'])$('experiment-'+key).value=exp[key];
    UI.put($('experiment-summary'),exp.chipId?msg('{0} · Chip {1}',UI.raw(exp.id),UI.raw(exp.chipId)):UI.raw(exp.id));
    $('prime-experiment').hidden=false;
    UI.put($('prime-experiment'),experimentText(exp));
  }
  function renderRunExperiment(){
    const record=monitorMode==='hardware'?hardwareStatus:lastRecord;
    const exp=record?.projectSnapshot?.experiment;
    $('run-experiment').hidden=!exp;
    if(exp)UI.put($('run-experiment'),experimentText(exp));
  }
  function renderRouteNotes(){
    const notes=$('route-notes'),lastSource=new Map();
    clear(notes);
    // Waste-only operations never reset the last source routed to the chip.
    const toWaste=project.steps.some(s=>s.type==='wash'||(s.type==='infuse'&&s.conditioningUl>0&&s.conditioningCycles>0));
    if(toWaste&&project.steps.some(s=>s.type==='infuse')){
      notes.append(el('li','Wash and conditioning discharge to waste. Neither clears the chip inlet line.'));
    }
    project.steps.forEach((step,i)=>{
      if(step.type!=='infuse')return;
      const previous=lastSource.get(step.chipPort);
      lastSource.set(step.chipPort,step.sourcePort);
      if(previous===undefined||previous===step.sourcePort)return;
      const line=Core.tubingVolumes(project.hardware.tubing,step.sourcePort,step.chipPort).outlet;
      const text=msg('Step {0} · P{1} changes from P{2} to P{3}. Planned displacement {4} µL.',
        i+1,step.chipPort,previous,step.sourcePort,fmt(step.transitionUl));
      const row=el('li',text);
      if(line!==null)row.append(UI.text(msg(' Chip inlet tubing ≈ {0} µL (geometry only).',fmt(line))));
      if(!step.transitionUl)row.append(UI.text(' Zero displacement. Check for residual liquid before starting.'));
      notes.append(row);
    });
    checkMeasurements(notes);
    $('route-review').hidden=!notes.children.length;
  }
  function showArchiveState(data){
    const state=data?.archiveState, messages={
      complete:'Run record saved · Flow has not been measured.',
      pending:'Recording hardware events…',
      incomplete:'Incomplete run record. Check saved events before proceeding.',
      unavailable:'No local archive available for this run.'
    };
    $('archive-status').hidden=!messages[state]||!data.runId;
    $('archive-status').classList.toggle('incomplete',state==='incomplete');
    UI.put($('archive-message'),messages[state]||'');
    $('export-archive').hidden=!data?.runId||!['complete','incomplete'].includes(state)||location.protocol==='file:';
  }
  async function exportHardwareArchive(runId){
    if(!runId||location.protocol==='file:')return;
    try{
      const data=await fetchApi('/api/run-archive',{runId});
      if(data.format!=='microwell-run-archive'||data.runId!==runId||!Array.isArray(data.events))throw new Error();
      download('microwell-archive-'+filename(runId)+'.json',JSON.stringify(data,null,2));
      if(data.archiveState!=='complete')showNotice('This archive is incomplete. Keep the original files for review.',true);
    }catch{showNotice('Could not download this device archive. Check the original computer and local service.',true);}
  }

  function hardwareActive(){return hardwareStarting||Boolean(hardwareStatus&&['preflight','running','stopping','unknown'].includes(hardwareStatus.state));}
  function recoveryRequired(){return hardwareStatus?.recoveryRequired===true;}
  function wiring(){return document.querySelector('input[name="bus-mode"]:checked')?.value;}
  function portKey(name){return String(name||'').trim().toUpperCase();}
  function locked(){return Boolean(run&&(run.running||run.paused))||hardwareActive()||hardwareDiscovering;}
  function portName(id,source=project){const p=source.ports.find(port=>port.id===Number(id));return 'P'+id+' · '+(p&&p.name?p.name:'Unnamed');}
  function stepTitle(step,source=project){
    if(step.type==='infuse')return UI.raw(portName(step.sourcePort,source));
    if(step.type==='wash')return msg('Wash · {0}',portName(step.washPort,source));
    return UI.raw(step.label||'');
  }
  const stepType = step => ({infuse:'Infuse',wash:'Wash to waste',wait:'Wait',checkpoint:'Checkpoint'})[step.type];
  function routeDescription(step,source){
    if(step.type==='prime')return msg('Priming · {0} → {1}',portName(step.sourcePort,source),portName(8,source));
    const route=['wait','checkpoint'].includes(step.type)?step.label:step.type==='wash'
      ? portName(step.washPort,source)+' → '+portName(step.wastePort,source)
      : portName(step.sourcePort,source)+' → '+portName(step.chipPort,source);
    return msg('Step {0} of {1} · {2}',source.steps.indexOf(step)+1,source.steps.length,route);
  }
  function showNotice(message,error=false){UI.put($('notice'),error&&message&&typeof message==='string'?UI.report(message):message);$('notice').classList.toggle('error',error);$('notice').hidden=!message;}
  function saveDraft(){
    if(readValidation().errors.length){unsaved=true;UI.put($('save-status'),'The draft has missing or conflicting settings and was not saved. The previous valid draft is retained.');$('save-status').classList.add('error');return;}
    try{localStorage.setItem(STORAGE_KEY,Core.serialize({...project,experiment:currentExperiment()},true));unsaved=false;UI.put($('save-status'),'Draft saved in this browser · '+new Date().toLocaleTimeString('en-US'));$('save-status').classList.remove('error');}catch(error){unsaved=true;UI.put($('save-status'),'This browser could not save the draft. Use File → Export JSON to keep a backup.');$('save-status').classList.add('error');}
  }
  function remember(){undoStack.push(JSON.stringify(project));if(undoStack.length>80)undoStack.shift();redoStack=[];}
  function mutate(fn){
    // Removing a focused input can synchronously emit a second native change
    // while its first change is rebuilding the DOM. The model is already
    // committed; never enter a second replaceChildren or duplicate its undo.
    if(mutationInProgress)return;
    if(locked()||apiBusy){showNotice('Protocol and port settings are locked during a run or diagnostic operation.');return;}
    mutationInProgress=true;
    try{
      const before=JSON.stringify(project);fn();
      // A delayed duplicate change must also remain a no-op after rendering.
      if(JSON.stringify(project)===before)return;
      undoStack.push(before);if(undoStack.length>80)undoStack.shift();redoStack=[];
      closeCommandMenus();run=null;inspected=false;saveDraft();renderAll();renderRunState();
    }finally{mutationInProgress=false;}
  }
  function selectStep(id){selectedId=id;renderClips();renderInspector();renderOverview();renderLocks();}
  function chooseTab(name){
    name=({workflow:'protocol',ports:'setup',devices:'run'})[name]||name;
    const tabs=['home','acceptance','protocol','tubing','tools','run','history','setup','review'];
    if(!tabs.includes(name))return;
    if(name!=='tubing')Prime.close();
    if(name!=='protocol')Templates.close();
    activeTab=name;
    for(const button of document.querySelectorAll('[data-tab]')){const active=button.dataset.tab===(name==='review'?'protocol':name);button.classList.toggle('active',active);if(active)button.setAttribute('aria-current','page');else button.removeAttribute('aria-current');}
    for(const tab of tabs)$(tab+'-panel').hidden=tab!==name;
    if(name==='tubing'&&!Prime.openNow())renderTubing(true);
    if(name==='tools')renderTools();
    if(name==='home')Dashboard.render();
    if(name==='acceptance')Acceptance.render();
    if(name==='home'||name==='acceptance')window.scrollTo?.(0,0);
    if(name==='run'){renderMonitorMode();window.scrollTo?.(0,0);}
  }
  // Route selection is a view. Only measured dimensions belong in the protocol.
  const tubeFields = ['tube-id', 'tube-source', 'tube-common', 'tube-outlet',
    'tube-source-id', 'tube-common-id', 'tube-outlet-id'];
  // The port index is schematic. Keep the common connection fixed on the right.
  function drawValve(phase, port) {
    const angle = (port - 2) * 45;
    const radians = angle * Math.PI / 180;
    const x = 42 - 30 * Math.cos(radians), y = 32 - 30 * Math.sin(radians);
    const arc = angle ? ' A30 30 0 0 ' + (angle > 0 && angle < 180 ? 1 : 0) + ' ' + x + ' ' + y : '';
    $('tube-' + phase + '-arc').setAttribute('d', 'M0 32H12' + arc);
    $('tube-' + phase + '-rotor').setAttribute('transform', 'rotate(' + angle + ' 42 32)');
  }
  const tubeNumber = n => n === null ? '—' : n > 0 && (n < 0.005 || n >= 1e6) ? n.toExponential(2) : n.toFixed(2);
  function renderTubing(fromStep=false) {
    const route = $('tube-route'), destination = $('tube-destination');
    const step = fromStep && project.steps.find(s => s.id === selectedId);
    const outletRole = {reagent:'chip', wash:'waste'};
    const sources = project.ports.filter(p => project.ports.some(q => q.role === outletRole[p.role]));
    $('tube-no-route').hidden = Boolean(sources.length);
    $('tube-layout').hidden = !sources.length;
    $('tube-tools').disabled=true;
    if (!sources.length) return;
    function options(node, ports, preferred) {
      const port = ports.find(p => p.id === Number(preferred)) || ports[0];
      node.replaceChildren(...ports.map(p => {
        const option = el('option', UI.raw(portName(p.id)));
        option.value = p.id;
        return option;
      }));
      node.value = String(port.id);
      return port;
    }
    const source = options(route, sources, step ? step.sourcePort ?? step.washPort : route.value);
    const outlets = project.ports.filter(p => p.role === outletRole[source.role]);
    const outlet = options(destination, outlets, step ? step.chipPort ?? step.wastePort : destination.value);
    const wash = source.role === 'wash';
    $('tube-tools').disabled=!matchingTubeSteps().length;
    drawValve('in', source.id);
    drawValve('out', outlet.id);
    $('tube-chip').hidden = wash;
    $('tube-waste').hidden = !wash;
    UI.put($('tube-in-source'), UI.raw(portName(source.id)));
    UI.put($('tube-in-valve'), msg('Valve · P{0}', source.id));
    UI.put($('tube-out-valve'), msg('Valve · P{0}', outlet.id));
    UI.put($('tube-out-dest'), UI.raw(portName(outlet.id)));
    UI.put($('tube-source-label'), wash ? 'Wash line' : 'Reagent line');
    UI.put($('tube-outlet-label'), wash ? 'Waste line' : 'Chip line');
    const t = project.hardware.tubing || Core.defaultTubing();
    $('tube-id').value = t.innerDiameterMm;
    $('tube-source-id').value = t.portsDiameterMm?.[source.id] ?? '';
    $('tube-common-id').value = t.commonDiameterMm ?? '';
    $('tube-outlet-id').value = t.portsDiameterMm?.[outlet.id] ?? '';
    $('tube-source').value = t.portsCm[source.id] ?? '';
    $('tube-common').value = t.commonCm ?? '';
    $('tube-outlet').value = t.portsCm[outlet.id] ?? '';
    UI.put($('tube-saved'), unsaved ? 'Draft not saved. Check the protocol or export JSON.' :
      project.hardware.tubing ? 'Tubing saved in this browser draft.' : '');
    drawTubing(t);
  }
  function drawTubing(t, error='') {
    const source = $('tube-route').value, outlet = $('tube-destination').value;
    const v = Core.tubingVolumes(t, source, outlet);
    const put = (key, value) => UI.put($('tube-' + key), UI.raw(value));
    const ul = n => n === null ? '—' : tubeNumber(n) + ' µL';
    put('rate', v.perCm === null ? '—' : tubeNumber(v.perCm) + ' µL/cm');
    const idText = d => Number.isFinite(d) && d > 0 ? String(d) : '—';
    for (const key of ['source','common','outlet']) {
      UI.attr($('tube-'+key+'-id'), 'placeholder', UI.raw(idText(t.innerDiameterMm)));
    }
    UI.put($('tube-ids'), msg('Inner diameter (mm) · A {0} / B {1} / C {2}',
      idText(Core.tubingDiameter(t,source)), idText(Core.tubingDiameter(t)), idText(Core.tubingDiameter(t,outlet))));
    $('tube-version-note').hidden = !Core.hasSegmentDiameters({hardware:{tubing:t}});
    for (const key of ['source','common','outlet']) put(key+'-volume', tubeNumber(v[key]));
    for (const [key, cm, volume] of [['in-source', t.portsCm[source], v.source],
        ['in-common', t.commonCm, v.common], ['out-common', t.commonCm, v.common],
        ['out-dest', t.portsCm[outlet], v.outlet]]) {
      put(key+'-length', cm == null || cm < 0 || !Number.isFinite(cm) ? '—' : cm + ' cm');
      put(key+'-ul', ul(volume));
    }
    put('in-volume', ul(v.intake));
    put('out-volume', ul(v.delivery));
    put('total', ul(v.total));
    $('tube-bar').hidden = !(v.total > 0);
    if (v.total > 0) {
      for (const [key,part] of [['a',v.source],['b',v.common],['c',v.outlet]]) {
        $('tube-bar-'+key).style.width = (part / v.total * 100) + '%';
      }
    }
    const capacity = project.hardware.usableCapacityUl;
    const exceeds = n => capacity > 0 && n !== null && n > capacity;
    $('tube-capacity').hidden = !exceeds(v.intake) && !exceeds(v.delivery);
    const overIn=exceeds(v.intake),overOut=exceeds(v.delivery);
    const warnings=[];
    if(overIn)warnings.push(msg('A + B exceeds {0} µL. Review segmented priming to P8.',fmt(capacity)));
    if(overOut)warnings.push(UI.system($('tube-destination').value==='8'
      ? 'The waste path exceeds one stroke. Check the waste line.'
      : 'The outlet path exceeds one stroke. Prime the chip line separately by hand.'));
    UI.put($('tube-capacity'),UI.lines(warnings));
    $('tube-error').hidden = !error;
    UI.put($('tube-error'), error);
  }
  function editTubing(field, commit) {
    if (locked() || apiBusy) { renderTubing(); return; }
    const t = clone(project.hardware.tubing || Core.defaultTubing());
    const input = $(field);
    const value = input.validity?.badInput ? NaN : input.value === '' ? null : Number(input.value);
    if (field === 'tube-id') t.innerDiameterMm = value;
    else if (field === 'tube-common-id') {
      if (value === null) delete t.commonDiameterMm;
      else t.commonDiameterMm = value;
    } else if (field === 'tube-source-id' || field === 'tube-outlet-id') {
      const port = $(field === 'tube-source-id' ? 'tube-route' : 'tube-destination').value;
      if (value === null) {
        delete t.portsDiameterMm?.[port];
        if (!Object.keys(t.portsDiameterMm || {}).length) delete t.portsDiameterMm;
      } else {
        (t.portsDiameterMm ??= {})[port] = value;
      }
    } else if (field === 'tube-common') t.commonCm = value;
    else t.portsCm[$(field === 'tube-source' ? 'tube-route' : 'tube-destination').value] = value;
    let error = '';
    Core.validateTubing(t, (code, message) => { error = message; });
    if (!commit) {
      UI.put($('tube-saved'), '');
      drawTubing(t, error);
    } else if (error) {
      renderTubing();
      UI.put($('tube-error'), msg('{0} Previous value restored.', UI.system(error)));
      $('tube-error').hidden = false;
    } else {
      if (JSON.stringify(project.hardware.tubing) === JSON.stringify(t)) renderTubing();
      else mutate(() => { project.hardware.tubing = t; });
    }
  }
  for (const id of tubeFields) {
    $(id).addEventListener('input', () => editTubing(id, false));
    $(id).addEventListener('change', () => editTubing(id, true));
  }
  for (const id of ['tube-route', 'tube-destination']) $(id).addEventListener('change', () => renderTubing());
  $('tube-undo').addEventListener('click', undo);
  $('tube-redo').addEventListener('click', redo);
  $('tube-back').addEventListener('click', () => chooseTab('protocol'));
  $('tube-setup').addEventListener('click', () => chooseTab('setup'));
  function tubeShortcut() {
    const button = el('button', 'View tubing volumes', 'tube-shortcut');
    button.type = 'button';
    button.id = 'view-tubing';
    button.addEventListener('click', () => {
      chooseTab('tubing');
      $('tubing-panel').scrollIntoView({block:'start'});
    });
    return button;
  }

  function renderMonitorMode(){
    renderRunExperiment();
    $('simulation-monitor').hidden=monitorMode!=='simulation';$('hardware-monitor').hidden=monitorMode!=='hardware';
    renderFlow();
    $('show-simulation').setAttribute('aria-pressed',String(monitorMode==='simulation'));$('show-hardware').setAttribute('aria-pressed',String(monitorMode==='hardware'));
  }
  function faultMessage(data){
    const error=data.error||'Further actions were cancelled.';
    const detail=UI.report(typeof error==='string'?error:JSON.stringify(error));
    if(data.state!=='fault'||!['pump','valve'].includes(data.faultDevice))return detail;
    return msg('{0} · {1}',UI.system(data.faultDevice==='pump'?'Pump':'Valve'),detail);
  }
  function renderGlobalRunState(){
    const simActive=Boolean(run&&(run.running||run.paused)),data=hardwareStatus;
    const uncertain=Boolean(data&&['stopping','stopped','fault','unknown'].includes(data.state)&&!data.physicalStopConfirmed);
    const failed=Boolean(data&&data.state==='fault');
    const hasHardware=hardwareActive()||uncertain||failed||recoveryRequired()||Boolean(manualStopWarning);
    $('open-recovery').hidden=!recoveryRequired()||hardwareActive();
    $('active-run-strip').dataset.mode=hardwareActive()||(!simActive&&hasHardware)?'hardware':'simulation';
    $('active-run-strip').hidden=!(simActive||hasHardware);
    $('stop-hardware').hidden=!hardwareActive();$('stop-simulation').hidden=!simActive;
    UI.put($('global-mode'),hardwareActive()||(!simActive&&hasHardware)?'Hardware':'Simulation');
    if(hardwareStarting)UI.put($('global-run-state'),'Starting hardware run · Awaiting service response');
    else if(hardwareActive()||(!simActive&&hasHardware)){
      UI.put($('global-run-state'),data&&data.state==='unknown'?'Status unknown · Physical stop unconfirmed':uncertain?'Physical stop unconfirmed':manualStopWarning&&!hardwareActive()?'Manual STOP · Physical stop unconfirmed':UI.source($('hardware-run-state')));
    }else UI.put($('global-run-state'),UI.source($('run-state')));
    let alert='';
    if(data&&data.state==='unknown')alert='Device status unknown. Start and stop commands were not retried. Physical stop is unconfirmed. Refresh run status and check the device.';
    else if(uncertain){
      const ack=UI.system(stopOutcome(data));
      const physical=UI.system('Physical stop is unconfirmed. Check the device before continuing.');
      alert=failed?msg('Hardware fault: {0} {1} {2}',faultMessage(data),ack,physical):msg('{0} {1}',ack,physical);
    }
    else if(failed)alert=msg('Hardware run fault · {0}',faultMessage(data));
    else if(manualStopWarning&&!hardwareActive())alert=manualStopWarning;
    UI.put($('global-run-alert'),alert);$('global-run-alert').hidden=!alert;
  }
  function hardwareLimits(){
    return project.steps.flatMap(step=>Core.hardwareStepIssues(step));
  }

  function renderSupply(compiled){
    const body=$('supply-rows');
    clear(body);
    if(!compiled)return;
    const discharge=new Map();
    for(const action of compiled.actions){
      if(action.type==='dispense'&&['wash','conditioning'].includes(action.phase)){
        discharge.set(action.portId,(discharge.get(action.portId)||0)+action.volumeUl);
      }
    }
    for(const port of project.ports){
      const draw=compiled.perPortConsumption[port.id],waste=discharge.get(port.id)||0;
      if(!draw&&!waste)continue;
      const row=el('tr');
      const id=el('th','P'+port.id);
      id.setAttribute('scope','row');
      row.append(id,el('td',UI.raw(port.name)),el('td',draw?fmt(draw)+' µL':'—'),el('td',waste?fmt(waste)+' µL':'—'));
      body.append(row);
    }
    if(!body.children.length){
      const row=el('tr'),cell=el('td','No liquid is drawn or sent to waste in this protocol.');
      cell.setAttribute('colspan','4');row.append(cell);body.append(row);
    }
  }

  function renderReview(){
    const box=$('review-summary');clear(box);const compiled=compiledOrNull();
    renderSupply(compiled);
    reviewSupplyReady=Stock.review(compiled);
    $('run-hardware').disabled=location.protocol==='file:'||locked()||apiBusy||recoveryRequired()||
      hardwareLimits().length>0||!reviewSupplyReady;
    renderRouteNotes();
    const limits=hardwareLimits(),limitNote=$('review-hardware-limits');
    limitNote.hidden=!limits.length;
    UI.put(limitNote,UI.lines(limits.map(issue=>msg('Step {0} · {1}',project.steps.findIndex(step=>step.id===issue.stepId)+1,UI.system(issue.message)))));
    box.append(el('h3',UI.raw(project.name)),el('p',experimentText(currentExperiment()),'run-experiment'));
    if(compiled)box.append(el('p',project.steps.length+' steps · '+fmt(compiled.totalDoseUl)+' µL new reagent · Estimated '+clock(compiled.totalSeconds),'secondary'));
    if(project.steps.some(step=>step.type==='checkpoint')){
      box.append(el('p','Manual checkpoints require confirmation. Time spent at checkpoints is excluded from estimates.','secondary small'));
    }
    const list=el('ol');
    for(const step of project.steps){
      const item=el('li');item.append(el('strong',step.type==='infuse'?msg('Infuse · {0} → {1}',portName(step.sourcePort),portName(step.chipPort)):step.type==='wash'?msg('Wash · {0} → {1}',portName(step.washPort),portName(step.wastePort)):UI.raw(step.label||'Wait')));
      item.append(el('p',step.type==='infuse'?fmt(step.volumeUl)+' µL target + '+fmt(step.transitionUl)+' µL displacement · '+fmt(step.flowUlMin)+' µL/min average':step.type==='wash'?fmt(step.volumeUl)+' µL × '+step.cycles+' cycles':step.type==='checkpoint'?'Manual confirmation required':clock(step.durationSec),'secondary small'));list.append(item);
    }
    box.append(list);$('review-warning').hidden=!project.steps.some(isPulsed);
    UI.put($('review-connection'),recoveryRequired()?'Recovery is required before starting another run.':location.protocol==='file:'?'Offline file: hardware execution requires Start_Microwell.cmd.':
      msg('Pump: {0} · Valve: {1}. Start performs fresh device and initial-position checks.',UI.system(UI.source($('pump-probe-state'))),UI.system(UI.source($('valve-probe-state')))));
  }
  function openReview(){
    if(locked()||apiBusy)return;
    inspected=true;if(renderValidation().errors.length){chooseTab('protocol');showNotice('Correct the protocol issues before reviewing a hardware run.',true);return;}
    for(const id of ['routing','primed','pulsed'])$('ack-'+id).checked=false;
    renderReview();chooseTab('review');$('review-panel').scrollIntoView({block:'start',behavior:'auto'});
  }
  function renderBusWarning(){
    const a=project.hardware.pump,b=project.hardware.valve,mode=document.querySelector('input[name="bus-mode"]:checked');
    const normalize=value=>String(value||'').trim().toLowerCase(),same=normalize(a.port)&&normalize(a.port)===normalize(b.port);
    $('pairing-tools').hidden=mode?.value==='shared';
    let message='Choose the actual wiring before reading devices. Addresses are never changed automatically.',error=false;
    if(same&&a.address===b.address){message='Address conflict: both devices use the same serial port and address. Verify them separately or use separate adapters.';error=true;}
    else if(mode?.value==='isolated'&&same){message='Select two different serial ports for the USB adapters.';error=true;}
    else if(mode&&mode.value==='shared'&&(!same||a.baudrate!==b.baudrate)){message='A shared bus requires the same serial port and baud rate, with different device addresses.';error=true;}
    $('bus-warning').hidden=Boolean(mode)&&!error;
    UI.put($('bus-warning'),message);$('bus-warning').classList.toggle('error',error);
  }
  function closeCommandMenus(){document.querySelectorAll('.command-menu').forEach(menu=>{menu.open=false;});}

  function readValidation(){try{return Core.validate(project);}catch(error){return {errors:[{code:'INVALID',message:error.message}],warnings:[]};}}
  function compiledOrNull(){try{return Core.compile(project);}catch(error){return null;}}
  function isPulsed(step){return step.type==='infuse'&&Number(step.flowUlMin)>0&&Number(step.flowUlMin)<60;}
  function deliveryFor(step){try{return Core.compile(Object.assign({},project,{steps:[step]})).actions.find(action=>action.type==='dispense'&&action.phase==='delivery')||null;}catch(error){return null;}}
  function clear(node){node.replaceChildren();}
  function addReadout(parent,label,value){const row=el('div',null,'readout');row.append(el('span',label),el('strong',value));parent.append(row);}

  function renderAll(){
    renderExperiment();
    $('project-name').value=project.name;
    $('usable-capacity').value=project.hardware.usableCapacityUl===null?'':project.hardware.usableCapacityUl;
    renderPorts();renderClips();renderInspector();renderOverview();renderSummary();renderDevices();renderLocks();if(activeTab==='review')renderReview();
    if(activeTab==='tubing'){
      Prime.close();
      renderTubing();
    }
    if(activeTab==='tools')renderTools();
    if(activeTab==='acceptance')Acceptance.render();
    Templates.preview();
    if(inspected)renderValidation();else $('validation-box').hidden=true;
  }
  function renderLocks(){
    const busy=locked(),editingLocked=busy||apiBusy,offline=location.protocol==='file:';document.querySelectorAll('[data-edit]').forEach(node=>{node.disabled=editingLocked;});
    Prime.locks(editingLocked,recoveryRequired());
    lockTimeline(editingLocked);
    Acceptance.locks(editingLocked);
    if(activeTab==='home')Dashboard.render();
    Templates.setLocked(editingLocked);
    lockTools(editingLocked);
    $('undo').disabled=editingLocked||!undoStack.length;$('redo').disabled=editingLocked||!redoStack.length;
    $('tube-undo').disabled=$('undo').disabled;$('tube-redo').disabled=$('redo').disabled;
    const index=project.steps.findIndex(s=>s.id===selectedId);
    $('move-before').disabled=editingLocked||index<=0;$('move-after').disabled=editingLocked||index<0||index>=project.steps.length-1;
    $('duplicate-step').disabled=editingLocked||index<0;$('delete-step').disabled=editingLocked||index<0;
    $('open-project').disabled=editingLocked;$('file-input').disabled=editingLocked;
    $('run-simulation').disabled=editingLocked;$('review-run').disabled=editingLocked;
    $('pause-simulation').disabled=!run||Boolean(run.checkpoint)||(!run.running&&!run.paused);
    $('sim-confirm-checkpoint').disabled=!run?.checkpoint;
    UI.put($('pause-simulation'),run?.checkpoint?'Manual confirmation required':run&&run.paused?'Resume simulation':run&&run.pauseRequested?'Pause after step requested':'Pause after step');
    $('stop-simulation').disabled=!run||(!run.running&&!run.paused);
    $('export-log').disabled=!lastRecord;
    $('probe-pump').disabled=offline||editingLocked;
    $('probe-valve').disabled=offline||editingLocked;
    $('refresh-ports').disabled=offline||editingLocked;
    $('stop-pump').disabled=offline||apiBusy||hardwareActive();
    $('run-hardware').disabled=offline||editingLocked||recoveryRequired()||hardwareLimits().length>0||(activeTab==='review'&&!reviewSupplyReady);
    $('pair-usb').disabled=offline||editingLocked||wiring()==='shared';
    $('recovery-panel').hidden=!recoveryRequired()||hardwareActive();
    const connectionBlocked=!$('recovery-panel').hidden&&renderRecovery();
    $('ack-connection-change').disabled=offline||editingLocked;
    $('ack-recovery').disabled=offline||editingLocked;
    $('recover-hardware').disabled=offline||editingLocked||!recoveryRequired()||!$('ack-recovery').checked||connectionBlocked;
    $('stop-hardware').disabled=(apiBusy&&!hardwareStarting)||!hardwareActive()||hardwareStopRequested||hardwareStatus?.state==='stopping';
    $('refresh-hardware').disabled=offline||apiBusy||hardwareDiscovering||runInteractionEpoch===hardwareEpoch;
    const pending=hardwareCheckpoint();
    $('hw-checkpoint').hidden=!pending;
    UI.put($('hw-checkpoint-label'),UI.raw(pending?.label||''));
    $('hw-confirm-checkpoint').disabled=!pending||offline||apiBusy||hardwareDiscovering||runInteractionEpoch===hardwareEpoch;
    $('export-hardware-log').disabled=!hardwareStatus||hardwareStatus.state==='idle';
    for(const id of ['routing','primed','pulsed'])$('ack-'+id).disabled=editingLocked||recoveryRequired();
    for(const device of ['pump','valve'])for(const field of ['port','address','baud'])$(device+'-'+field).disabled=busy||apiBusy;
    document.querySelectorAll('input[name="bus-mode"]').forEach(n=>n.disabled=editingLocked);
    document.querySelectorAll('.clip').forEach(node=>{node.draggable=!editingLocked&&!(narrow&&narrow.matches&&node.dataset.id===selectedId);});renderGlobalRunState();
  }
  function renderPorts(){
    const grid=$('port-grid');
    if(renderedPorts.length===project.ports.length&&project.ports.every((port,index)=>port===renderedPorts[index])&&grid.children.length===project.ports.length){
      for(const port of project.ports){$('port-name-'+port.id).value=port.name;$('port-role-'+port.id).value=port.role;}
      return;
    }
    clear(grid);renderedPorts=project.ports.slice();
    for(const port of project.ports){
      const row=el('tr');
      const number=el('td','P'+port.id);
      const nameCell=el('td'),input=el('input');input.id='port-name-'+port.id;input.value=port.name;input.maxLength=Core.LIMITS.name;input.autocomplete='off';input.dataset.edit='';UI.attr(input,'aria-label','Name for port '+port.id);input.addEventListener('change',()=>mutate(()=>{port.name=input.value.trim();}));nameCell.append(input);
      const roleCell=el('td'),select=el('select');select.id='port-role-'+port.id;select.dataset.edit='';UI.attr(select,'aria-label','Role for port '+port.id);
      for(const [value,text] of Object.entries(ROLES)){const option=el('option',text);option.value=value;select.append(option);}
      select.value=port.role;select.addEventListener('change',()=>mutate(()=>{port.role=select.value;}));roleCell.append(select);
      row.append(number,nameCell,roleCell);grid.append(row);
    }
  }
  function approximateStepTime(step){if(step.type==='checkpoint')return 0;if(step.type==='wait')return step.durationSec;let value=0;if(step.type==='infuse'){value=(step.volumeUl+step.transitionUl)/step.flowUlMin*60+(step.volumeUl+step.transitionUl)/step.aspirateFlowUlMin*60;value+=(step.conditioningUl||0)*(step.conditioningCycles||0)/step.aspirateFlowUlMin*120;}else value=step.cycles*step.volumeUl*(1/step.flowUlMin+1/step.aspirateFlowUlMin)*60;return value;}
  function positionInspector(){
    const card=narrow&&narrow.matches?document.querySelector('.clip.selected'):null;
    const parent=card||workspace;
    if(inspector.parentNode!==parent)parent.appendChild(inspector);
    inspector.classList.toggle('inline-editor',Boolean(card));
  }
  if(narrow)narrow.addEventListener('change',positionInspector);

  function renderClips(){
    const target=$('clips');
    const stable=target.children.length===project.steps.length&&project.steps.every((step,index)=>target.children[index].dataset.id===step.id);
    if(!stable){if(inspector.parentNode!==workspace)workspace.appendChild(inspector);clear(target);}
    const selected=project.steps.findIndex(step=>step.id===selectedId);UI.put($('selection-label'),selected<0?'No step selected':'Step '+(selected+1)+' selected');
    if(!project.steps.length){if(!target.children.length)target.append(el('p','Choose Add step to begin a protocol.','empty-state'));return;}
    project.steps.forEach((step,index)=>{
      const stepId=step.id,card=stable?target.children[index]:el('article',null,'clip');
      card.setAttribute('role','listitem');card.dataset.id=stepId;card.classList.toggle('selected',stepId===selectedId);card.draggable=!locked()&&!apiBusy&&!(narrow&&narrow.matches&&stepId===selectedId);
      card.classList.toggle('current',Boolean(run&&run.compiled.actions[run.index]&&run.compiled.actions[run.index].stepId===stepId&&locked()));
      card.classList.toggle('completed',Boolean(run&&run.completedSteps.includes(stepId)));
      // Keep the button itself attached across a blur-driven value update.
      // Replacing it between pointer-down and pointer-up consumes that click.
      const button=stable?card.querySelector('.clip-select'):el('button',null,'clip-select');clear(button);
      button.type='button';button.setAttribute('aria-pressed',String(stepId===selectedId));
      const order=el('span',msg('{0} · {1}',index+1,UI.system(stepType(step))),'clip-order');
      const title=['wait','checkpoint'].includes(step.type)?UI.raw(step.label):step.type==='infuse'
        ? portName(step.sourcePort)+' → '+portName(step.chipPort)
        : portName(step.washPort)+' → '+portName(step.wastePort);
      button.append(order,el('h3',title));
      card.dataset.kind=step.type;
      if(step.type==='infuse'){
        button.append(el('span',fmt(step.volumeUl)+' µL · '+fmt(step.flowUlMin)+' µL/min avg','clip-volume'));
        if(isPulsed(step))button.append(el('span','Pulsed','pulsed-badge'));
      }else if(step.type==='wash'){
        button.append(el('span',fmt(step.volumeUl)+' µL × '+step.cycles+' cycle'+(step.cycles===1?'':'s'),'clip-volume'));
      }else button.append(el('span','Pump remains still','clip-route'));
      const state=stable?card.querySelector('.clip-state'):el('div',null,'clip-state');UI.put(state,step.type==='checkpoint'?'Until confirmed':clock(approximateStepTime(step))+' estimated');
      if(!stable){
        button.addEventListener('click',()=>selectStep(stepId));card.append(button,state);
        // Event handlers resolve the current project by ID, not a retained step object.
        card.addEventListener('dragstart',event=>{if(locked()||apiBusy){event.preventDefault();return;}draggedId=stepId;event.dataTransfer.setData('text/plain',stepId);event.dataTransfer.effectAllowed='move';card.classList.add('dragging');});
        card.addEventListener('dragend',()=>{draggedId=null;document.querySelectorAll('.clip').forEach(n=>n.classList.remove('dragging','drop-target'));});
        card.addEventListener('dragover',event=>{if(!locked()&&!apiBusy&&draggedId&&draggedId!==stepId){event.preventDefault();event.dataTransfer.dropEffect='move';card.classList.add('drop-target');}});
        card.addEventListener('dragleave',()=>card.classList.remove('drop-target'));
        card.addEventListener('drop',event=>{event.preventDefault();card.classList.remove('drop-target');if(locked()||apiBusy||!draggedId||draggedId===stepId)return;const from=project.steps.findIndex(s=>s.id===draggedId),to=project.steps.findIndex(s=>s.id===stepId);if(from<0||to<0)return;mutate(()=>{const [moved]=project.steps.splice(from,1);project.steps.splice(to,0,moved);selectedId=moved.id;});draggedId=null;});
        target.append(card);
      }
    });
    positionInspector();
  }
  function numericField(parent,step,key,label,min=0,max=null,note=''){
    const box=el('div',null,'field'),id='field-'+key,lab=el('label',label),input=el('input');lab.htmlFor=id;input.id=id;input.type='number';input.min=String(min);if(max!==null)input.max=String(max);input.step=key==='pulseVolumeUl'?'1':'any';input.value=step[key]===null?'':step[key]===undefined&&key==='pulseVolumeUl'?1:step[key];input.dataset.edit='';input.addEventListener('change',()=>mutate(()=>{step[key]=input.value===''?null:Number(input.value);}));box.append(lab,input);if(note)box.append(el('small',note));
    const hint=el('small',null,'field-hint');hint.id='hint-'+key;hint.hidden=true;hint.setAttribute('aria-live','polite');box.append(hint);
    input.setAttribute('aria-describedby',hint.id);
    if(step.type==='infuse'&&key==='flowUlMin'){
      const pulse=el('p',null,'pulse-warning');pulse.id='step-low-flow-warning';pulse.hidden=true;
      box.append(pulse);input.setAttribute('aria-describedby',hint.id+' '+pulse.id);
    }
    input.addEventListener('input',()=>updateFieldHint(input,step,key,input.value===''?null:Number(input.value)));
    parent.append(box);return box;
  }
  function portField(parent,step,key,label,roles){
    const box=el('div',null,'field'),id='field-'+key,lab=el('label',label),select=el('select');lab.htmlFor=id;select.id=id;select.dataset.edit='';
    for(const port of project.ports){const option=el('option',portName(port.id));option.value=port.id;option.disabled=!roles.includes(port.role)&&step[key]!==port.id;select.append(option);}
    select.value=step[key];select.addEventListener('change',()=>mutate(()=>{step[key]=Number(select.value);}));box.append(lab,select);parent.append(box);return box;
  }
  function stepDetails(id,label,step){
    const details=el('details'),key=step.id+':'+id;details.id=id;details.open=detailsOpen.has(key);details.append(el('summary',label));
    details.addEventListener('toggle',()=>{if(details.open)detailsOpen.add(key);else detailsOpen.delete(key);});return details;
  }
  function stepRoute(step){
    const source=portName(step.type==='wash'?step.washPort:step.sourcePort);
    const destination=portName(step.type==='wash'?step.wastePort:step.chipPort);
    return msg('① Aspirate from {0}   ② To {1}',source,destination);
  }

  function updateFieldHint(input,step,field,value){
    const draft=Object.assign({},step,{[field]:value});
    const issue=Core.hardwareStepIssues(draft).find(item=>item.field===field);
    const hint=$('hint-'+field);
    if(!hint)return;
    let message=issue?issue.message:'';
    if(step.type==='infuse'&&field==='flowUlMin'){
      const warning=$('step-low-flow-warning'),pulsed=value>=1&&value<60;
      if(warning){
        warning.hidden=!pulsed;
        const fill=Number(step.volumeUl)+Number(step.transitionUl);
        const pulse=Math.min(Number(step.pulseVolumeUl??1),fill);
        UI.put(warning,pulsed&&pulse>0?msg('Pulsed average · {0} µL per pulse · ideal {1} s on / {2} s off. Flow may be unstable.',
          fmt(pulse),fmt(pulse),fmt(pulse*(60/value-1))):LOW_FLOW_WARNING);
      }
      if(value===60||value===120)message='Continuous delivery · hardware rate supported.';
    }
    hint.hidden=!message;
    hint.classList.toggle('model-only',Boolean(issue));
    UI.put(hint,message);
  }

  function checkpointHelp(readout){
    addReadout(readout,'Duration','Until confirmed');
    readout.append(el('p','The pump and valve stay in position. Confirm in the run monitor to continue. This pause is excluded from estimates.'));
  }

  function renderInspector(){
    const fields=$('inspector-fields'),readout=$('inspector-readout'),step=project.steps.find(s=>s.id===selectedId);
    if(step&&step===inspectorStep&&step.type===inspectorType){refreshInspectorValues(step);return;}
    inspectorStep=step||null;inspectorType=step?step.type:null;clear(fields);clear(readout);
    if(!step){UI.put($('inspector-title'),'Select a step');UI.put($('step-type-badge'),'');fields.append(el('p','Add or select a step in the timeline.','secondary small'));return;}
    UI.put($('inspector-title'),stepTitle(step));UI.put($('step-type-badge'),stepType(step));
    if(step.type==='infuse'){
      const chipPorts=project.ports.filter(port=>port.role==='chip');
      fields.append(el('p',stepRoute(step),'step-destination'));
      const primary=el('div',null,'primary-fields');primary.id='infuse-primary-fields';
      portField(primary,step,'sourcePort','Source',['reagent']);
      numericField(primary,step,'volumeUl','Target volume (µL)',0.001);
      numericField(primary,step,'flowUlMin','Average flow rate (µL/min)',1);
      fields.append(primary,el('p','New reagent at the chip inlet; excludes line displacement.','secondary small target-help'));
      const total=Number(step.volumeUl)+Number(step.transitionUl),capacity=project.hardware.usableCapacityUl;
      const sum=el('div',null,'capacity-summary');sum.id='capacity-summary';sum.classList.toggle('over',total>capacity);
      sum.append(el('p',fmt(step.volumeUl)+' µL target + '+fmt(step.transitionUl)+' µL displacement'),el('p','Fill '+fmt(total)+' / '+fmt(capacity)+' µL · No refill within step','small'));
      if(total>capacity){const error=el('p','Capacity exceeded. Reduce target or displacement volume.','small');error.setAttribute('role','alert');sum.append(error);}fields.append(sum);
      const pulsed=isPulsed(step);
      const details=stepDetails('delivery-details','Delivery details',step),inner=el('div',null,'detail-fields');
      const chipField=portField(inner,step,'chipPort','Chip inlet',['chip']);chipField.id='chip-destination-field';chipField.hidden=chipPorts.length===1&&chipPorts[0].id===step.chipPort;
      numericField(inner,step,'transitionUl','Line displacement (µL)',0,null,'Additional volume before the target dose. Calibrate for the tubing and transition zone.');
      inner.append(tubeShortcut());
      const pulseField=numericField(inner,step,'pulseVolumeUl','Pulse volume (µL)',1,250,'Whole microlitres; delivery portions use 60 µL/min.');pulseField.id='pulse-volume-field';pulseField.hidden=!pulsed;
      numericField(inner,step,'aspirateFlowUlMin','Aspiration / conditioning rate (µL/min)',0.001);
      numericField(inner,step,'conditioningUl','Reagent conditioning volume per cycle (µL)',0);
      numericField(inner,step,'conditioningCycles','Conditioning cycles (0 = off)',0);
      portField(inner,step,'wastePort','Conditioning waste port',['waste']);
      details.append(inner);fields.append(details);
      renderDeliveryPreview(readout,step);
    }else if(step.type==='wash'){
      fields.append(el('p',stepRoute(step),'step-destination'));
      portField(fields,step,'washPort','Wash source',['wash']);portField(fields,step,'wastePort','Waste port',['waste']);numericField(fields,step,'volumeUl','Wash volume per cycle (µL)',0.001);numericField(fields,step,'cycles','Cycles',1);
      const details=stepDetails('wash-details','Wash details',step),inner=el('div',null,'detail-fields');numericField(inner,step,'flowUlMin','Dispense rate (µL/min)',0.001);numericField(inner,step,'aspirateFlowUlMin','Aspiration rate (µL/min)',0.001);details.append(inner);fields.append(details);
      addReadout(readout,'Total wash volume',fmt(step.volumeUl*step.cycles)+' µL');addReadout(readout,'Estimated time',clock(approximateStepTime(step)));
      readout.append(el('p','Cleans the pump and common path to waste. Does not replace liquid in the chip inlet line.'));
      readout.append(tubeShortcut());
    }else{
      const manual=step.type==='checkpoint';
      const box=el('div',null,'field'), lab=el('label',manual?'Checkpoint instruction':'Step name'), input=el('input');
      input.id=manual?'checkpoint-label':'wait-label';
      lab.htmlFor=input.id;input.value=step.label||'';input.maxLength=120;input.dataset.edit='';
      input.addEventListener('change',()=>mutate(()=>{step.label=input.value.trim();}));
      box.append(lab,input);fields.append(box);
      if(manual)checkpointHelp(readout);
      else{
        numericField(fields,step,'durationSec','Wait duration (s)',0.001);
        addReadout(readout,'Duration',clock(step.durationSec));
        readout.append(el('p','For reaction time or observation. Does not trigger a camera or external device.'));
      }
    }
    for(const input of fields.querySelectorAll('input[type="number"]')){const key=input.id.slice(6);updateFieldHint(input,step,key,step[key]);}
  }
  function refreshInspectorValues(step){
    const fields=$('inspector-fields'),readout=$('inspector-readout');
    UI.put($('inspector-title'),stepTitle(step));
    UI.put($('step-type-badge'),stepType(step));
    const roles={sourcePort:['reagent'],chipPort:['chip'],washPort:['wash'],wastePort:['waste']};
    for(const control of fields.querySelectorAll('input,select')){
      if(control.id==='wait-label'||control.id==='checkpoint-label'){control.value=step.label||'';continue;}
      const key=control.id.slice('field-'.length);
      if(roles[key]){
        for(const option of control.querySelectorAll('option')){
          const port=project.ports.find(item=>item.id===Number(option.value));
          if(port){UI.put(option,portName(port.id));option.disabled=!roles[key].includes(port.role)&&step[key]!==port.id;}
        }
        control.value=step[key];
      }else{
        control.value=step[key]===null?'':step[key]===undefined&&key==='pulseVolumeUl'?1:step[key];
        updateFieldHint(control,step,key,step[key]);
      }
    }
    if(step.type==='infuse'){
      UI.put(fields.querySelector('.step-destination'),stepRoute(step));
      const total=Number(step.volumeUl)+Number(step.transitionUl),capacity=project.hardware.usableCapacityUl,sum=$('capacity-summary');
      clear(sum);sum.classList.toggle('over',total>capacity);
      sum.append(el('p',fmt(step.volumeUl)+' µL target + '+fmt(step.transitionUl)+' µL displacement'),el('p','Fill '+fmt(total)+' / '+fmt(capacity)+' µL · No refill within step','small'));
      if(total>capacity){const error=el('p','Capacity exceeded. Reduce target or displacement volume.','small');error.setAttribute('role','alert');sum.append(error);}
      const pulsed=isPulsed(step),chipPorts=project.ports.filter(port=>port.role==='chip');
      $('pulse-volume-field').hidden=!pulsed;
      $('chip-destination-field').hidden=chipPorts.length===1&&chipPorts[0].id===step.chipPort;
      const temporary=el('div');renderDeliveryPreview(temporary,step);
      const next=temporary.children[0],existing=$('delivery-preview');
      if(existing&&next){
        existing.hidden=false;const summary=existing.querySelector('summary');
        for(const child of Array.from(existing.children))if(child!==summary)child.remove();
        for(const child of Array.from(next.children))if(child.tagName!=='SUMMARY')existing.append(child);
      }else if(next)readout.append(next);
      else if(existing)existing.hidden=true;
    }else{
      clear(readout);
      if(step.type==='wash'){
        UI.put(fields.querySelector('.step-destination'),stepRoute(step));
        addReadout(readout,'Total wash volume',fmt(step.volumeUl*step.cycles)+' µL');addReadout(readout,'Estimated time',clock(approximateStepTime(step)));
        readout.append(el('p','Cleans the pump and common path to waste. Does not replace liquid in the chip inlet line.'));
      }else if(step.type==='checkpoint'){
        checkpointHelp(readout);
      }else{
        addReadout(readout,'Duration',clock(step.durationSec));
        readout.append(el('p','For reaction time or observation. Does not trigger a camera or external device.'));
      }
    }
  }
  function renderDeliveryPreview(parent,step){
    const action=deliveryFor(step);if(!action)return;
    const details=stepDetails('delivery-preview','Timing & command details',step);details.className='delivery-preview';
    addReadout(details,'Estimated step time',clock(approximateStepTime(step)));
    const list=el('ol');list.append(el('li','Select the source, fill the pump, then select the chip port. Each action waits for device response and position confirmation.'));
    if(action.deliveryMode==='pulsed'&&action.pulse){const pulse=action.pulse;
      addReadout(details,'Mode','Pulsed average flow');addReadout(details,'Delivery rate while on',fmt(pulse.baseFlowUlMin)+' µL/min');addReadout(details,'Ideal cycle time',fmt(pulse.cycleSeconds)+' s');addReadout(details,'On / off',fmt(pulse.onSeconds)+' / '+fmt(pulse.offSeconds)+' s');
      list.append(el('li','Each cycle: dispense '+fmt(pulse.pulseVolumeUl)+' µL to a finite target, confirm position, then wait. Total '+pulse.count+' pulses.'));
      list.append(el('li','Final pulse: '+fmt(pulse.lastVolumeUl)+' µL, '+fmt(pulse.lastOnSeconds)+' s on and '+fmt(pulse.lastOffSeconds)+' s off.'));
      details.append(el('p','Each finite move ends at its target. STOP is not sent for every pulse. The final interval is retained in the step average.'));
      if(!Number.isInteger(pulse.lastVolumeUl))details.append(el('p','The final pulse contains a fractional microlitre. Offline simulation is available; hardware preflight rejects this value without rounding.','pulse-warning'));
    }else{addReadout(details,'Mode','Continuous delivery');list.append(el('li','Dispense '+fmt(action.volumeUl)+' µL at '+fmt(action.flowUlMin)+' µL/min. Line displacement and target volume share one fill.'));}
    list.append(el('li','Refill or reagent changes occur only after the full step. Pause after step is available in simulation only.'));
    details.append(list,el('p','Timing is a planning estimate. Communication, acceleration and position confirmation add time. Calibrate actual average flow using collected volume and elapsed time.'));parent.append(details);
  }
  // Keep the time axis independent of the editor card grid. Only the compiled
  // intervals consume horizontal space. Manual gates sit on their boundary.
  let timelineDrag=null, timelineItems=[];
  function timeLabel(seconds){
    // Keep fractional waits visible even when both ends fall in one second.
    if(seconds>0&&seconds<1)return msg('{0} s',seconds<0.001?Number(seconds.toPrecision(3)):fmt(seconds));
    const millis=Math.round(seconds*1000);
    const fraction=String(millis%1000).padStart(3,'0').replace(/0+$/,'');
    return clock(Math.floor(millis/1000))+(fraction?'.'+fraction:'');
  }
  function lockTimeline(busy){
    $('overview-track').classList.toggle('time-locked',busy);
    if(busy)cancelTimelineDrag();
  }
  function cancelTimelineDrag(){
    if(!timelineDrag)return;
    const {button,pointer}=timelineDrag;
    timelineDrag=null;
    button.classList.remove('time-moving');
    if(button.hasPointerCapture?.(pointer))button.releasePointerCapture(pointer);
    $('timeline-insertion').hidden=true;
    $('timeline-drop').hidden=true;
    $('timeline-selection').hidden=false;
  }
  function reorderTimeline(id,to){
    const from=project.steps.findIndex(s=>s.id===id);
    if(locked()||apiBusy||from<0||to<0||to>=project.steps.length||from===to)return;
    mutate(()=>{
      const [step]=project.steps.splice(from,1);
      project.steps.splice(to,0,step);
      selectedId=id;
    });
    const item=timelineItems[to];
    if(item)(item.shortcut.hidden?item.bar:item.shortcut).focus({preventScroll:true});
  }
  function trackInsertion(event){
    const drag=timelineDrag;
    if(!drag||event.pointerId!==drag.pointer)return;
    if(locked()||apiBusy||activeTab!=='protocol')return cancelTimelineDrag();
    const rect=$('overview-track').getBoundingClientRect();
    if(!rect.width||Math.abs(event.clientX-drag.startX)<6&&!drag.moving)return;
    drag.moving=true;
    drag.button.classList.add('time-moving');
    const x=Math.min(1,Math.max(0,(event.clientX-rect.left)/rect.width));
    const from=drag.index;
    // Boundaries are calculated on the original scale until pointer-up.
    // Releasing off the track cancels the action instead of moving to an end.
    let slot=timelineItems.findIndex(item=>x<item.left+item.width/2);
    if(slot===-1)slot=timelineItems.length;
    if(x===0)slot=0;
    const to=slot>from?slot-1:slot;
    const outside=event.clientY<rect.top-22||event.clientY>rect.bottom+22||
      event.clientX<rect.left-22||event.clientX>rect.right+22;
    drag.to=outside||to===from?null:to;
    const marker=$('timeline-insertion');
    marker.hidden=drag.to===null;
    marker.style.left=(100*(timelineItems[slot]?.left??1))+'%';
    $('timeline-selection').hidden=true;
    $('timeline-drop').hidden=false;
    UI.put($('timeline-drop'),drag.to===null?'Release to keep the current order':
      msg('Move step {0} to position {1}',from+1,to+1));
  }
  function timelineButton(id,shortcut){
    const button=el('button');
    button.type='button';button.dataset.id=id;
    button.setAttribute('aria-keyshortcuts','Alt+ArrowLeft Alt+ArrowRight');
    let suppressClick=false;
    button.addEventListener('click',event=>{
      if(suppressClick&&event.detail){suppressClick=false;return;}
      selectStep(id);
    });
    button.addEventListener('keydown',event=>{
      if(!event.altKey||!['ArrowLeft','ArrowRight'].includes(event.key))return;
      event.preventDefault();
      cancelTimelineDrag();
      const index=project.steps.findIndex(s=>s.id===id);
      if(index>=0)reorderTimeline(id,index+(event.key==='ArrowLeft'?-1:1));
    });
    button.addEventListener('pointerdown',event=>{
      suppressClick=false;
      if(timelineDrag||event.button!==0||event.isPrimary===false||locked()||apiBusy)return;
      // Commit a focused inspector field first. The render preserves buttons
      // by step ID even when the preceding edit changes their relative widths.
      button.focus({preventScroll:true});
      const index=timelineItems.findIndex(item=>item.step.id===id);
      if(index<0||timelineItems.length<2||$('overview-track').hidden)return;
      timelineDrag={button,index,pointer:event.pointerId,startX:event.clientX,moving:false,to:null};
      button.setPointerCapture?.(event.pointerId);
    });
    button.addEventListener('pointermove',trackInsertion);
    button.addEventListener('pointerup',event=>{
      if(!timelineDrag||timelineDrag.pointer!==event.pointerId)return;
      trackInsertion(event);
      if(!timelineDrag)return;
      const {moving,to}=timelineDrag;
      suppressClick=moving;
      cancelTimelineDrag();
      if(moving&&to!==null)reorderTimeline(id,to);
    });
    for(const type of ['pointercancel','lostpointercapture'])button.addEventListener(type,event=>{
      if(timelineDrag?.pointer===event.pointerId)cancelTimelineDrag();
    });
    button.className=shortcut?'timeline-shortcut':'time-segment';
    return button;
  }
  document.addEventListener('keydown',event=>{
    if(timelineDrag&&event.key==='Escape')cancelTimelineDrag();
  });
  window.addEventListener('blur',cancelTimelineDrag);
  function fitTimeline(){
    const width=$('overview-track').clientWidth||0;
    let count=0;
    for(const item of timelineItems){
      const small=item.width===0||(width?width*item.width<40:item.width<0.04);
      item.shortcut.hidden=!small;
      item.bar.tabIndex=small?-1:0;
      if(small)count++;
    }
    $('timeline-short').hidden=count===0;
  }
  if(typeof ResizeObserver==='function')new ResizeObserver(fitTimeline).observe($('overview-track'));
  function renderOverview(){
    cancelTimelineDrag();
    const segments=$('overview-segments'),ruler=$('timeline-ruler'),short=$('timeline-short');
    const compiled=compiledOrNull(),total=compiled?.totalSeconds||0;
    const previous=new Map(timelineItems.map(item=>[item.step.id,item]));
    const reuse=compiled&&timelineItems.length===project.steps.length&&
      project.steps.every((s,i)=>s.id===timelineItems[i].step.id);
    if(!reuse){clear(segments);clear(short);}
    timelineItems=[];
    clear(ruler);
    ruler.hidden=$('overview-track').hidden=!total;
    const selection=$('timeline-selection');
    if(!compiled){
      short.hidden=true;
      UI.put(selection,project.steps.length?'Parameters need attention. Check the protocol.':'');
      return;
    }
    for(let i=0;i<=4;i++)ruler.append(el('span',total<4?timeLabel(total*i/4):clock(total*i/4)));
    const durations=new Map();
    for(const action of compiled.actions){
      durations.set(action.stepId,(durations.get(action.stepId)||0)+action.durationSec);
    }
    let start=0;
    project.steps.forEach((step,index)=>{
      const seconds=durations.get(step.id)||0,end=start+seconds;
      const left=total?start/total:0,width=total?seconds/total:0;
      const manual=step.type==='checkpoint';
      const duration=manual?UI.system('Until confirmed'):timeLabel(seconds);
      const selected=step.id===selectedId;
      const route=step.type==='infuse'?'P'+step.sourcePort+' → P'+step.chipPort:
        step.type==='wash'?'P'+step.washPort+' → P'+step.wastePort:UI.system(stepType(step));
      const detail=msg('Step {0} · {1}',index+1,stepTitle(step));
      const span=manual?msg('{0} · {1}',timeLabel(start),duration):
        msg('{0} – {1}   ({2})',timeLabel(start),timeLabel(end),duration);
      if(selected)UI.put(selection,msg('{0} · {1}',detail,span));
      const old=previous.get(step.id);
      const bar=old?.bar||timelineButton(step.id,false);
      const shortcut=old?.shortcut||timelineButton(step.id,true);
      timelineItems.push({step,bar,shortcut,left,width});
      for(const button of [bar,shortcut]){
        button.dataset.kind=step.type;
        button.classList.toggle('selected',selected);
        button.setAttribute('aria-pressed',String(selected));
        UI.attr(button,'aria-label',msg('{0} · {1}',routeDescription(step,project),span));
        UI.attr(button,'title',msg('{0} · {1}',detail,span));
      }
      bar.className='time-segment '+step.type+(selected?' selected':'');
      bar.dataset.start=start;bar.dataset.seconds=seconds;
      bar.style.left=(left*100)+'%';bar.style.width=(width*100)+'%';
      // A zero-width gate always has an independently selectable shortcut.
      bar.hidden=seconds===0;
      clear(bar);
      bar.append(el('b',index+1),el('span',route),el('small',duration));
      UI.put(shortcut,msg('{0} · {1} · {2}',index+1,route,manual?UI.system('Until confirmed'):duration));
      if(!reuse){segments.append(bar);short.append(shortcut);}
      start=end;
    });
    // A border or flex gap here would shorten all timed steps as gates are added.
    const marks=$('timeline-markers');
    clear(marks);
    for(const item of timelineItems)if(item.step.type==='checkpoint'){
      const mark=el('span',null,'time-gate');
      mark.style.left=(item.left*100)+'%';marks.append(mark);
    }
    fitTimeline();
  }
  function renderSummary(){
    const target=$('plan-summary');clear(target);const compiled=compiledOrNull();if(!compiled){target.append(el('span','Parameters need attention. Check the protocol.'));return;}
    for(const [label,value] of [['Target volume',fmt(compiled.totalDoseUl)+' µL'],['Line displacement',fmt(compiled.totalTransitionUl)+' µL'],['To waste',fmt(compiled.totalWasteUl)+' µL'],[project.steps.some(s=>s.type==='checkpoint')?'Time excl. checkpoints':'Estimated time',clock(compiled.totalSeconds)]]){const group=el('span',label);group.append(el('strong',value));target.append(group);}
  }
  function renderValidation(){
    const result=readValidation();$('validation-box').hidden=false;$('validation-box').classList.toggle('has-errors',result.errors.length>0);UI.put($('validation-title'),result.errors.length?result.errors.length+' issue'+(result.errors.length===1?'':'s')+' to correct':hardwareLimits().length?'Hardware settings need correction · simulation available':'Offline protocol check passed');
    const list=$('validation-list');clear(list);const shown=new Set();
    for(const item of [...result.errors,...result.warnings]){
      if(item.code==='LOW_FLOW_PULSED'&&shown.has(item.code))continue;shown.add(item.code);
      const li=el('li',null,result.errors.includes(item)?'error':''),button=el('button',item.message);button.type='button';
      button.addEventListener('click',()=>{if(item.stepId){chooseTab('protocol');selectStep(item.stepId);
          const field=item.field&&$('field-'+item.field);
          if(field){for(let p=field.parentNode;p&&p!==inspector;p=p.parentNode)if(p.tagName==='DETAILS')p.open=true;field.focus();}
          $('inspector-title').scrollIntoView({block:'nearest',behavior:'auto'});}else if(item.portId){chooseTab('setup');const node=$('port-name-'+item.portId);if(node)node.focus();}});
      li.append(button);list.append(li);
    }
    if(!result.errors.length&&!result.warnings.length)list.append(el('li','Ready for offline simulation.'));return result;
  }

  function addStep(type){mutate(()=>{const first=role=>{const p=project.ports.find(p=>p.role===role);return p?p.id:1;};let step={id:uid(),type};if(type==='infuse')Object.assign(step,{sourcePort:first('reagent'),chipPort:first('chip'),volumeUl:100,transitionUl:20,flowUlMin:10,pulseVolumeUl:1,aspirateFlowUlMin:120,conditioningUl:0,conditioningCycles:0,wastePort:first('waste')});else if(type==='wash')Object.assign(step,{washPort:first('wash'),wastePort:first('waste'),volumeUl:100,cycles:1,flowUlMin:120,aspirateFlowUlMin:120});else if(type==='checkpoint')step.label=UI.display('Verify the fluid path');else Object.assign(step,{durationSec:60,label:UI.display('Reaction wait')});const index=project.steps.findIndex(s=>s.id===selectedId);project.steps.splice(index<0?project.steps.length:index+1,0,step);selectedId=step.id;});}
  function moveStep(delta){const index=project.steps.findIndex(s=>s.id===selectedId),other=index+delta;if(index<0||other<0||other>=project.steps.length)return;mutate(()=>{[project.steps[index],project.steps[other]]=[project.steps[other],project.steps[index]];});}
  function download(name,content,mime='application/json;charset=utf-8'){const blob=new Blob([content],{type:mime}),url=URL.createObjectURL(blob),a=el('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  function filename(base){return String(base||'microwell-workflow').replace(/[<>:"/\\|?*\u0000-\u001f]/g,'_').slice(0,80);}
  function exportProject(){try{download(filename(project.name)+'.json',Core.serialize({...project,experiment:currentExperiment()}));unsaved=false;showNotice('Protocol exported with port names, roles, and step settings.');}catch(error){showNotice('Could not export the protocol: '+error.message,true);inspected=true;renderValidation();}}
  async function importProject(file){if(!file||locked()||apiBusy)return;if(file.size>2*1024*1024){showNotice('The protocol file exceeds 2 MiB and was not imported.',true);return;}try{const loaded=Core.parse(await file.text());if(locked()||apiBusy){showNotice('A run or diagnostic operation started while the file was being read. The import was not applied; the current protocol is retained.');return;}remember();clearDeviceChecks();project=loaded;if(!project.experiment)project.experiment=freshExperiment();selectedId=project.steps.length?project.steps[0].id:null;inspected=false;run=null;saveDraft();renderAll();renderRunState();showNotice('Protocol imported. No hardware run was started.');}catch(error){showNotice('Import failed. The previous protocol is retained: '+error.message,true);}finally{$('file-input').value='';}}

  function logEvent(kind,message,extra={},action=null){if(!lastRecord)return;
    let displayMessage=message;
    if(action){const label=actionLabel(action);displayMessage=kind==='action_complete'?msg('{0} · {1}',label,UI.system('Simulation action completed')):label;}
    const event=Object.assign({wallTime:new Date().toISOString(),simulationSeconds:run?Number(run.elapsed.toFixed(5)):0,kind,message},extra);lastRecord.events.push(event);const node=el('li'),time=el('time',clock(event.simulationSeconds));node.append(time,UI.text(displayMessage));const list=$('log-list');if(lastRecord.events.length===1)clear(list);list.append(node);while(list.children.length>250)list.firstChild.remove();list.scrollTop=list.scrollHeight;}
  async function startSimulation(prepared=null){
    if(locked()||apiBusy)return;
    if(location.protocol!=='file:'){
      apiBusy=true;renderLocks();
      try{acceptHardwareStatus(await readHardwareSnapshot());if(hardwareActive()){chooseTab('devices');showNotice('The local service has an active hardware run. Complete or stop it before starting simulation.',true);queueHardwarePoll();return;}}
      catch(error){unknownHardwareStatus(error);return;}finally{apiBusy=false;renderLocks();}
    }
    beginSimulation(prepared);
  }
  function beginSimulation(prepared){
    if(locked()||apiBusy)return;
    let compiled=prepared;
    if(!compiled){
      inspected=true;
      if(renderValidation().errors.length){showNotice('Correct the protocol errors before starting simulation.',true);return;}
      try{compiled=Core.compile(project);}catch(error){showNotice(error.message,true);return;}
    }
    if(!compiled.actions.length){showNotice('The protocol has no steps to simulate.',true);return;}
    if(animationId)cancelAnimationFrame(animationId);
    saveDraft();
    lastRecord={format:'microwell-simulation-log',version:1,softwareVersion:'0.2.0',id:uid(),startedAt:new Date().toISOString(),status:'running',mode:'simulation',projectSnapshot:clone(compiled.projectSnapshot||project),timeBasis:'Modeled action time includes pulse intervals and excludes communication, valve switching, and position confirmation.',warnings:clone(compiled.warnings||[]),deliveryPlans:compiled.actions.filter(action=>action.phase==='delivery'&&action.type==='dispense').map(action=>({stepId:action.stepId,deliveryMode:action.deliveryMode||'continuous',averageFlowUlMin:action.flowUlMin,pulse:action.pulse?clone(action.pulse):null})),events:[]};
    if(!lastRecord.projectSnapshot.experiment)lastRecord.projectSnapshot.experiment=clone(currentExperiment());
    if(compiled.strokes)lastRecord.primeDischargedUl=0;
    if(compiled.actions.some(a=>a.type==='checkpoint'))lastRecord.timeBasis+=' Manual confirmation time is excluded.';
    run={compiled,index:0,elapsedAction:0,elapsed:0,piston:0,valve:null,dose:0,completedSteps:[],running:true,paused:false,pauseRequested:false,lastTimestamp:performance.now(),actionStarted:false};monitorMode='simulation';chooseTab('run');
    showNotice('Simulation started. No control commands are sent to physical devices.');logEvent('start','Offline simulation started. Initial pump volume and fluid-path state are modeled.');if(compiled.actions.some(action=>action.deliveryMode==='pulsed'))logEvent('warning',LOW_FLOW_WARNING,{code:'PULSED_LOW_FLOW'});renderLocks();renderClips();renderRunState();animationId=requestAnimationFrame(tick);
  }
  function actionLabel(action){
    const snapshot=run.compiled.projectSnapshot;
    const port=portName(action.portId,snapshot);
    if(action.type==='wait'||action.type==='checkpoint')return UI.raw(action.label);
    if(action.type==='select')return msg('Select {0}',port);
    if(action.type==='aspirate')return msg('Aspirate {0} µL from {1}',fmt(action.volumeUl),port);
    if(action.phase!=='delivery')return msg('Dispense {0} µL to {1}',fmt(action.volumeUl),port);
    const label=msg('{0} → {1} · displacement {2} µL + target {3} µL',portName(action.sourcePort,snapshot),port,fmt(action.transitionUl),fmt(action.formalVolumeUl));
    if(!action.pulse)return label;
    const pulse=action.pulse;
    return msg('{0} · {1}',label,msg('Pulse timing: {0} µL/min average, {1} µL/min while on, {2} s on / {3} s off',
      fmt(action.flowUlMin),fmt(pulse.baseFlowUlMin),fmt(pulse.onSeconds),fmt(pulse.offSeconds)));
  }
  function beginAction(action){run.actionStarted=true;run.actionStartPiston=run.piston;run.actionStartDose=run.dose;if(action.type==='select')run.valve=action.portId;let label=action.label;if(action.deliveryMode==='pulsed')label+=' · Pulsed average '+fmt(action.flowUlMin)+' µL/min; on-rate '+fmt(action.pulse.baseFlowUlMin)+' µL/min; '+fmt(action.pulse.onSeconds)+' s on / '+fmt(action.pulse.offSeconds)+' s off';logEvent('action_start',label,{stepId:action.stepId,actionId:action.id,actionType:action.type,primeIndex:action.primeIndex,volumeUl:action.volumeUl,flowUlMin:action.flowUlMin,portId:action.portId,portName:action.portId==null?null:portName(action.portId,lastRecord.projectSnapshot),deliveryMode:action.deliveryMode||null,pulse:action.pulse?clone(action.pulse):null},action);}
  function advanceAction(action,seconds){
    const before=run.elapsedAction;run.elapsedAction+=seconds;run.elapsed+=seconds;
    const progress=Core.deliveryAt(action,run.elapsedAction);
    if(action.type==='aspirate')run.piston=run.actionStartPiston+progress.deliveredUl;
    else if(action.type==='dispense'){run.piston=Math.max(0,run.actionStartPiston-progress.deliveredUl);if(action.phase==='delivery')run.dose=run.actionStartDose+progress.formalDeliveredUl;}
    return before;
  }
  function finishAction(action){
    if(action.phase==='prime'&&action.type==='dispense')lastRecord.primeDischargedUl+=action.volumeUl;
    logEvent('action_complete',action.label+' · Simulation action completed',{stepId:action.stepId,actionId:action.id,
      actionType:action.type,portId:action.portId,volumeUl:action.volumeUl,flowUlMin:action.flowUlMin,
      primeIndex:action.primeIndex,primeDischargedUl:lastRecord.primeDischargedUl},action);
    const next=run.compiled.actions[run.index+1],stepFinished=!next||next.stepId!==action.stepId;
    if(stepFinished&&!run.completedSteps.includes(action.stepId))run.completedSteps.push(action.stepId);
    run.index++;run.elapsedAction=0;run.actionStarted=false;
    if(run.index>=run.compiled.actions.length){run.running=false;lastRecord.status='completed';lastRecord.completedAt=new Date().toISOString();lastRecord.formalVolumeUl=run.dose;logEvent('complete','Offline simulation completed.');showNotice('');recordTerminal(lastRecord);renderClips();renderLocks();return;}
    if(stepFinished&&run.pauseRequested){run.running=false;run.paused=true;run.pauseRequested=false;lastRecord.status='paused';logEvent('paused','Simulation paused after the step completed.');renderClips();renderLocks();}
  }
  function confirmSimulationCheckpoint(event){
    if(event.detail>1||monitorMode!=='simulation'||!run?.checkpoint||!run.paused||hardwareActive())return;
    const action=run.compiled.actions[run.index];
    if(action?.type!=='checkpoint'||!run.actionStarted)return;
    run.checkpoint=false;run.paused=false;run.running=true;lastRecord.status='running';
    // The next frame starts a fresh clock. Never use wall time spent waiting as playback time.
    run.lastTimestamp=performance.now();
    logEvent('checkpoint_confirmed','Checkpoint confirmed.',{
      stepId:action.stepId,actionId:action.id,actionType:action.type,label:action.label
    });
    finishAction(action);
    renderLocks();renderRunState();
    if(run.running)animationId=requestAnimationFrame(tick);
  }
  function tick(timestamp){
    animationId=null;if(!run||!run.running)return;
    let remaining=Math.max(0,(timestamp-run.lastTimestamp)/1000)*Number($('simulation-speed').value);run.lastTimestamp=timestamp;let iterations=0;
    while(run.running&&run.index<run.compiled.actions.length&&iterations++<10000){
      const action=run.compiled.actions[run.index];
      if(!run.actionStarted)beginAction(action);
      // Manual gates precede zero-duration handling, including at the end of a protocol.
      if(action.type==='checkpoint'){
        run.checkpoint=true;run.paused=true;run.running=false;run.pauseRequested=false;
        lastRecord.status='paused';renderLocks();break;
      }
      const left=Math.max(0,action.durationSec-run.elapsedAction);
      if(left===0){advanceAction(action,0);finishAction(action);continue;}
      if(remaining<=0)break;
      const portion=Math.min(left,remaining);advanceAction(action,portion);remaining-=portion;
      if(run.elapsedAction>=action.durationSec-1e-9)finishAction(action);else break;
    }
    renderRunState();if(run.running)animationId=requestAnimationFrame(tick);
  }
  function renderRunState(){
    renderFlow();
    const priming=Boolean(run?.compiled.strokes);
    $('pause-simulation').hidden=priming||Boolean(run?.checkpoint);
    $('sim-checkpoint').hidden=!run?.checkpoint;
    UI.put($('sim-checkpoint-label'),run?.checkpoint?UI.raw(run.compiled.actions[run.index].label):'');
    $('return-prime').hidden=!priming||run.running||run.paused;
    UI.put($('sim-dose-title'),priming?'Completed strokes to P8':'Simulated new reagent total');
    if(!run){
      UI.put($('sim-active-port'),'—');UI.put($('run-state'),'No simulation started');UI.put($('run-current'),'Edit a protocol, then select Simulate.');UI.put($('run-clock'),'00:00');UI.put($('run-valve'),'Not selected');UI.put($('run-piston'),'0 µL');UI.put($('run-dose'),'0 µL');UI.put($('run-instant-flow'),'0 µL/min');UI.put($('run-average-flow'),'—');$('playhead').style.left='0%';$('playhead').hidden=true;renderGlobalRunState();return;
    }
    const action=run.compiled.actions[run.index],status=lastRecord.status,source=lastRecord.projectSnapshot;
    const step=action?source.steps.find(item=>item.id===action.stepId):null;
    const progress=action?Core.deliveryAt(action,run.elapsedAction):null;
    let phase=action?(action.type==='select'?'Switching valve':action.type==='aspirate'?'Filling':action.type==='wait'?'Waiting':action.type==='checkpoint'?'Checkpoint':'Delivering'):'Simulation';
    let detail=step?routeDescription(step,source):'';
    if(action&&action.phase==='delivery'&&action.type==='dispense'&&run.running){
      detail=msg('{0} · {1}',detail,UI.system(progress.deliveredUl<(action.transitionUl||0)?'Line displacement; target volume not yet counted':'New reagent delivery'));
      if(action.deliveryMode==='pulsed')phase=progress.on?'Delivering pulse':'Between pulses';
    }
    if(status==='completed'){phase='Simulation completed';detail='All steps completed. Values are theoretical simulation results.';}
    if(status==='interrupted'){phase='Simulation interrupted';detail='The current step was not completed. No automatic resume or catch-up.';}
    if(run.checkpoint){phase='Manual confirmation required';}
    else if(run.paused){phase='Paused after step';detail='The next step has not started. Resume simulation to continue.';}
    else if(run.pauseRequested)phase=msg('{0} · Pause after step requested',UI.system(phase));
    if(priming&&status==='completed')detail='Priming simulation ended. No pump moved. Check P1 manually before any hardware infusion.';
    UI.put($('sim-active-port'),run.valve===null?'Not selected':portName(run.valve,source));
    UI.put($('run-state'),phase);UI.put($('run-current'),detail);UI.put($('run-clock'),clock(run.elapsed));
    UI.put($('run-valve'),run.valve===null?'Not selected':portName(run.valve,source));UI.put($('run-piston'),fmt(run.piston)+' µL');UI.put($('run-dose'),fmt(priming?lastRecord.primeDischargedUl:run.dose)+' µL');UI.put($('run-instant-flow'),fmt(run.running&&progress?progress.instantFlowUlMin:0)+' µL/min');
    UI.put($('run-average-flow'),step&&step.type==='infuse'?fmt(step.flowUlMin)+' µL/min':'—');
    if(priming)UI.put($('run-average-flow'),fmt(source.steps[0].flowUlMin)+' µL/min');
    $('playhead').hidden=priming||!run.compiled.totalSeconds;
    $('playhead').style.left=(run.compiled.totalSeconds?Math.max(0,Math.min(100,100*run.elapsed/run.compiled.totalSeconds)):0)+'%';
    document.querySelectorAll('.clip').forEach(node=>{node.classList.toggle('current',Boolean(action&&action.stepId===node.dataset.id&&locked()));node.classList.toggle('completed',run.completedSteps.includes(node.dataset.id));});
    renderGlobalRunState();
  }
  function togglePause(){if(!run||run.checkpoint)return;if(run.paused){run.paused=false;run.running=true;run.lastTimestamp=performance.now();lastRecord.status='running';logEvent('resume','Simulation resumed at the step boundary.');renderLocks();animationId=requestAnimationFrame(tick);}else if(run.running){run.pauseRequested=!run.pauseRequested;logEvent('pause_request',run.pauseRequested?'Simulation will pause after the current full step completes.':'The pause-after-step request was cancelled.');renderLocks();renderRunState();}}
  function stopSimulation(reason){if(!run||(!run.running&&!run.paused))return;if(animationId)cancelAnimationFrame(animationId);animationId=null;const current=run.compiled.actions[run.index];run.running=false;run.paused=false;run.pauseRequested=false;run.checkpoint=false;lastRecord.status='interrupted';lastRecord.interruptedAt=new Date().toISOString();lastRecord.formalVolumeUl=run.dose;lastRecord.interruptedAction=current?clone(current):null;lastRecord.actionElapsedSeconds=run.elapsedAction;logEvent('interrupted',typeof reason==='string'?reason:'Simulation stopped by the user. An unfinished step is not counted as completed.',{stepId:current&&current.stepId});recordTerminal(lastRecord);showNotice('Simulation stopped. Starting again creates a new record and begins at the first step.');renderLocks();renderRunState();renderClips();}

  function clearDeviceChecks(){
    deviceProbe.pump=null;
    deviceProbe.valve=null;
    $('pairing-result').hidden=true;
    $('ack-recovery').checked=false;
    $('ack-connection-change').checked=false;
    $('recovery-feedback').hidden=true;
  }
  function renderDevices(){
    if(project.hardware.usbPairing&&!wiring()){
      document.querySelector('input[name="bus-mode"][value="isolated"]').checked=true;
    }
    for(const device of ['pump','valve']){
      const config=project.hardware[device];$(device+'-port').value=config.port||'';$(device+'-address').value=config.address;
      const select=$(device+'-baud');clear(select);for(const value of Core.BAUDRATES){const option=el('option',String(value));option.value=String(value);select.append(option);}select.value=String(config.baudrate||9600);
      const adapter=project.hardware.usbPairing?.[device];
      const note=$(device+'-adapter');
      note.hidden=!adapter||adapter.port!==config.port||wiring()==='shared';
      if(!note.hidden){
        const details=[];
        if(adapter.serial_number)details.push(msg('USB serial {0}',UI.raw(adapter.serial_number)));
        if(adapter.location)details.push(msg('USB location {0}',UI.raw(adapter.location)));
        UI.put(note,details.length?msg('Last pairing · {0}',UI.lines(details)):'No serial number or location reported. Check the cable labels.');
      }
      const probe=deviceProbe[device];UI.put($(device+'-probe-state'),probe&&probe.key===JSON.stringify(config)?probe.label:'Not checked');
    }
    renderBusWarning();
  }
  async function readLocalJson(path,options={}){const controller=typeof AbortController==='function'?new AbortController():null;let timer=null,response;try{if(controller){options=Object.assign({},options,{signal:controller.signal});timer=setTimeout(()=>controller.abort(),8000);}response=await fetch(path,options);const data=await response.json();return {response,data};}catch(cause){const error=new Error(controller&&controller.signal.aborted?'The local service did not respond within 8 seconds. The operation result is unconfirmed.':response?'The local service response could not be parsed.':cause.message||'Could not connect to the local service.');if(response)error.status=response.status;error.endpoint=path;throw error;}finally{if(timer)clearTimeout(timer);}}
  async function getApiInfo(){if(location.protocol==='file:')throw new Error('This is the offline file. Start the local service with the launcher to use device diagnostics and hardware control.');if(apiInfo)return apiInfo;const {response,data:info}=await readLocalJson('/api/info',{cache:'no-store'});if(!response.ok)throw new Error('The local service is not ready.');if(!info||!info.token)throw new Error('The local service did not provide session authentication.');apiInfo=info;return info;}
  async function fetchApi(path,body,acceptRunState=false){const info=await getApiInfo();const {response,data}=await readLocalJson(path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json','X-Microwell-Token':info.token}:{},body:body?JSON.stringify(body):undefined,cache:'no-store'});if(!data||typeof data!=='object')throw new Error('The local service response format is not recognized.');if(!response.ok||(data.error&&!(acceptRunState&&HARDWARE_STATES.includes(data.state)))){const error=new Error(typeof data.error==='string'?data.error:'Diagnostic failed ('+response.status+').');error.responseData=data;error.status=response.status;error.endpoint=path;throw error;}return data;}
  function connectionGuard(device){
    const config=project.hardware[device],mode=wiring();
    const {pump,valve}=project.hardware;
    if(!config.port.trim())throw new Error('Enter the '+(device==='pump'?'Pump':'Valve')+' USB serial port.');
    if(!mode)throw new Error('Select the current RS485 wiring arrangement first.');
    const same=portKey(pump.port)===portKey(valve.port);
    if(mode==='shared'&&(!same||pump.address===valve.address||pump.baudrate!==valve.baudrate)){
      throw new Error('A shared bus requires the same serial port, different device addresses, and the same baud rate. Verify addresses with each device connected separately. This release does not change addresses automatically.');
    }
    if(mode==='isolated'&&same){
      if(pump.address===valve.address)throw new Error('Both devices use the same serial port and address, which may cause conflicting replies. For a single-device query, clear the disconnected device port; otherwise use separate adapters.');
      throw new Error('Select two different serial ports for the USB adapters.');
    }
    if(!Number.isInteger(config.address)||config.address<1||config.address>247||config.address===127){
      throw new Error('Enter a device address from 1 to 247, excluding 127. Broadcast addresses are not permitted.');
    }
    return {device,port:config.port.trim(),address:config.address,baudrate:config.baudrate};
  }
  function verifyConnections(){
    connectionGuard('pump');
    connectionGuard('valve');
    return wiring();
  }
  async function diagnostic(task,feedback){
    if(apiBusy)return;
    UI.put($('diagnostic-summary'),'');
    apiBusy=true;
    renderLocks();
    try{
      return await task();
    }catch(error){
      UI.put($('diagnostic-summary'),msg('Equipment / service report: {0}',UI.system(error.message)));
      UI.put($('diagnostic-output'),error.responseData?JSON.stringify(error.responseData,null,2):error.message);
      if(feedback){
        feedback.classList.add('error');
        UI.put(feedback,UI.report(error.message));
      }
      showNotice(error.message,true);
    }finally{
      apiBusy=false;
      renderLocks();
    }
  }
  async function listPorts(){
    const data=await fetchApi('/api/ports');
    const ports=Array.isArray(data.ports)?data.ports:[];
    clear($('available-ports'));
    for(const port of ports){
      const option=el('option',UI.raw(port.description||''));
      option.value=port.device||port.port;
      $('available-ports').append(option);
    }
    UI.put($('api-status'),'Local service ready · '+ports.length+' serial ports.');
    UI.put($('diagnostic-output'),JSON.stringify(data,null,2));
    return ports;
  }
  async function refreshPorts(){
    if(locked()||apiBusy)return;
    clearDeviceChecks();
    renderDevices();
    await diagnostic(listPorts);
  }
  function pairingPorts(ports){
    const {pump,valve,usbPairing}=project.hardware;
    const selected=[pump.port.trim(),valve.port.trim()];
    const usb=ports.filter(p=>p.vid!=null&&p.pid!=null||/^USB\b/i.test(p.hardware_id));
    // A previous pairing may have moved to different COM numbers. A manual
    // selection always wins over discovery when more adapters are present.
    if(usb.length===2&&(usbPairing||!selected.some(Boolean))){
      return usb.map(p=>p.device||p.port);
    }
    if(!selected.every(Boolean)||portKey(selected[0])===portKey(selected[1])){
      throw new Error('Select two different serial ports for the USB adapters.');
    }
    return selected;
  }
  async function pairUsb(){
    if(locked()||apiBusy||location.protocol==='file:'||wiring()==='shared')return;
    document.querySelector('input[name="bus-mode"][value="isolated"]').checked=true;
    clearDeviceChecks();
    renderDevices();
    const result=$('pairing-result');
    result.hidden=false;
    result.classList.remove('error');
    UI.put(result,'Reading USB device identities…');
    const pairing=await diagnostic(async()=>{
      const ports=pairingPorts(await listPorts());
      const {pump,valve}=project.hardware;
      const candidate=await fetchApi('/api/pair',{pump,valve,ports});
      const selected=new Set(ports.map(portKey));
      for(const device of ['pump','valve']){
        const found=candidate[device],config=project.hardware[device];
        if(!found||!found.port||!selected.delete(portKey(found.port))||
           found.address!==config.address||found.baudrate!==config.baudrate){
          throw new Error('Unexpected device identity or device error. Check each device separately.');
        }
      }
      return candidate;
    },result);
    if(!pairing)return;
    mutate(()=>{
      project.hardware.pump.port=pairing.pump.port;
      project.hardware.valve.port=pairing.valve.port;
      project.hardware.usbPairing=clone(pairing);
    });
    for(const device of ['pump','valve']){
      deviceProbe[device]={key:JSON.stringify(project.hardware[device]),label:'Identity verified'};
    }
    renderDevices();
    UI.put(result,msg('Pump {0} · Valve {1} · Identities verified',pairing.pump.port,pairing.valve.port));
    showNotice('');
  }
  function recoveryConnection(){
    const original=hardwareStatus?.interruptedConnection;
    const current=project.hardware;
    const key=obj=>JSON.stringify([obj.pump,obj.valve,obj.usbPairing],
      (name,value)=>value&&typeof value==='object'&&!Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])):value);
    return {original,changed:Boolean(original&&key(original)!==key(current)),
      missingPair:Boolean(original?.usbPairing&&!current.usbPairing)};
  }
  function stopOutcome(data){
    if(data.stopAcknowledged===true)return 'STOP acknowledged.';
    if(data.stopAttempted===false)return 'No pump STOP attempted';
    if(data.stopWritePrevented)return 'STOP write blocked';
    return 'Stop acknowledgement is unconfirmed.';
  }
  function renderRecovery(){
    const data=hardwareStatus;
    const {original,changed,missingPair}=recoveryConnection();
    const report=$('recovery-report');
    clear(report);
    const item=(label,value,wide=false)=>{
      const box=el('div',null,wide?'rec-wide':'rec-cell');
      box.append(el('dt',label),el('dd',value));
      report.append(box);
    };
    const stamp=value=>{
      const d=new Date(value);
      if(!value||!Number.isFinite(d.getTime()))return '—';
      const pad=(x,n=2)=>String(x).padStart(n,'0');
      return UI.raw(d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+' '+
        [d.getHours(),d.getMinutes(),d.getSeconds()].map(x=>pad(x)).join(':')+'.'+pad(d.getMilliseconds(),3));
    };
    const motion={aspirate:'Aspirating',dispense:'Dispensing',select:'Switching valve'}[data.interruptedMotion];
    const phase={wait:'Waiting',pulse_off:'Between pulses',checkpoint:'Manual confirmation required',
      prime:'Segmented priming',preparation:'Filling',delivery:'Delivering',wash:'Wash to waste',conditioning:'Reagent conditioning'}[data.phase];
    const code=port=>Number.isInteger(port)&&port>=1&&port<=8?'P'+port:'—';
    const before=motion&&data.interruptedPort?msg('{0} · {1}',UI.system(motion),code(data.interruptedPort)):motion||phase||'—';
    item('Interrupted action',before);
    if(data.lastPlannedMotion){
      const planned={aspirate:'Aspirating',dispense:'Dispensing',select:'Switching valve'}[data.lastPlannedMotion];
      if(planned)item('Last planned action · execution unknown',msg('{0} · {1}',UI.system(planned),code(data.lastPlannedPort)),true);
    }
    item('Fault reported by',data.faultDevice==='pump'?'Pump':data.faultDevice==='valve'?'Valve':'—');
    item('Last pump reading',Number.isFinite(data.pumpPositionUl)?fmt(data.pumpPositionUl)+' µL':'—');
    item('Last valve reading',code(data.valvePort));
    item('Pump STOP',stopOutcome(data),true);
    if(data.stopRequestedAt||data.stopResultAt){
      item('Stop requested · local time',stamp(data.stopRequestedAt));
      item('STOP result · local time',stamp(data.stopResultAt));
    }
    if(data.stopError)item('STOP details',UI.report(data.stopError),true);
    if(data.runId)item('Run ID',UI.raw(data.runId),true);
    if(data.error)UI.put($('recovery-cause'),faultMessage(data));
    $('recovery-cause').hidden=!data.error;
    $('ack-change-row').hidden=!changed||missingPair;
    $('connection-review').hidden=Boolean(original&&!changed);
    const note=$('connection-review');
    clear(note);
    if(!original)note.append(el('p','Original connections unavailable. Check both cable labels and settings.'));
    if(changed){
      note.append(el('p',missingPair?'Pair both USB adapters again before recovery.':
        'Connections changed. Verify both devices before unlocking.'));
      for(const role of ['pump','valve']){
        const fields=h=>{
          const d=h[role],a=h.usbPairing?.[role];
          return [d?.port,d?.address,d?.baudrate,a?.serial_number,a?.location,a?.vid,a?.pid,a?.hardware_id];
        };
        const labels=['Serial port','Address','Baud rate','USB serial number','USB location','VID','PID','USB ID'];
        const from=fields(original),to=fields(project.hardware);
        from.forEach((value,i)=>{
          if(value===to[i])return;
          note.append(el('p',msg('{0} · {1}   {2} → {3}',UI.system(role==='pump'?'Pump':'Valve'),
            UI.system(labels[i]),UI.raw(value??'—'),UI.raw(to[i]??'—'))));
        });
      }
    }
    $('export-interruption').hidden=!data.runId||location.protocol==='file:';
    return missingPair||(changed&&!$('ack-connection-change').checked);
  }
  function openRecovery(){
    chooseTab('setup');
    $('recovery-panel').scrollIntoView({block:'center'});
    $('recovery-title').focus();
  }
  async function recoverHardware(){
    if(locked()||apiBusy||location.protocol==='file:'||!recoveryRequired()||!$('ack-recovery').checked)return;
    const {changed,missingPair}=recoveryConnection();
    if(missingPair||(changed&&!$('ack-connection-change').checked))return;
    const runId=hardwareStatus.runId??null;
    $('ack-recovery').checked=false;
    $('ack-connection-change').checked=false;
    const feedback=$('recovery-feedback');
    feedback.hidden=false;
    UI.put(feedback,'Checking devices and initial positions');
    await diagnostic(async()=>{
      const mode=verifyConnections();
      const {pump,valve,usbPairing}=project.hardware;
      const status=await fetchApi('/api/recover',{pump,valve,wiring:mode,confirmed:true,usbPairing,runId,connectionConfirmed:changed});
      if(status.state!=='idle'||status.recoveryRequired!==false){
        throw new Error('Recovery is required before starting another run.');
      }
      manualStopWarning='';
      acceptHardwareStatus(status);
      feedback.hidden=true;
      showNotice('Devices verified. Review the protocol to start a new run.');
    },feedback);
  }
  async function probe(device){
    if(locked()){showNotice('End the current run before using device diagnostics.',true);return;}
    $('pairing-result').hidden=true;
    await diagnostic(async()=>{
      const body=connectionGuard(device);let data;
      try{data=await fetchApi('/api/probe',body);}catch(error){deviceProbe[device]={key:JSON.stringify(project.hardware[device]),label:'Read failed'};renderDevices();throw error;}
      const mismatch=data.address_matches===false||data.type_matches_expected===false;
      const label=mismatch?'Check device identity':data.values?.error_raw?'Device error':'Read completed';
      deviceProbe[device]={key:JSON.stringify(project.hardware[device]),label};
      renderDevices();
      UI.put($('diagnostic-summary'),UI.lines((data.warnings||[]).map(UI.system)));UI.put($('api-status'),'Read-only query completed. Pumping was not started.');UI.put($('diagnostic-output'),JSON.stringify(data,null,2));showNotice((device==='pump'?'Pump':'Valve')+' read-only query completed.');
    });
  }
  async function stopPump(){if(hardwareActive()){await stopHardware();return;}await diagnostic(async()=>{const body=connectionGuard('pump');await getApiInfo();let data;try{data=await fetchApi('/api/stop',{port:body.port,address:body.address,baudrate:body.baudrate,usbPairing:project.hardware.usbPairing},true);}catch(error){const sent=error.responseData&&error.responseData.command_may_have_executed;if(sent===false){error.message='No STOP write was sent. Device status still requires confirmation. '+error.message;}else if(sent!==true&&error.status>=400&&error.status<500){error.message='The service did not accept the stop request. No STOP write was sent; device status still requires confirmation. '+error.message;}else{error.message='STOP acknowledgement is unconfirmed. The device may have received the command; status is unknown and the command was not retried. '+error.message;}manualStopWarning=error.message;renderGlobalRunState();throw error;}UI.put($('diagnostic-output'),JSON.stringify(data,null,2));if(HARDWARE_STATES.includes(data.state)){hardwareStopRequested=true;acceptHardwareStatus(data);chooseTab('devices');queueHardwarePoll();showNotice('The service is handling the hardware stop request. Physical stop still requires confirmation.');}else{manualStopWarning=data.physical_stop_confirmed?'':'STOP was processed. Physical stop is unconfirmed; check the devices.';showNotice(data.physical_stop_confirmed?'The service reports physical stop confirmation.':manualStopWarning,!data.physical_stop_confirmed);renderGlobalRunState();}});}

  function renderHardwareReadbacks(data,snapshot){
    const uncertain=['unknown','fault','stopped','stopping'].includes(data.state);
    const active=['running','preflight'].includes(data.state);
    const readback=$('hardware-active-port');
    readback.classList.toggle('unconfirmed',uncertain);
    UI.put(readback,uncertain?'Readback unconfirmed':
      Number.isInteger(data.valvePort)?UI.raw(portName(data.valvePort,snapshot)):'Awaiting readback');
    const status=$('readback-status');
    status.hidden=!active&&!uncertain;
    status.classList.toggle('unconfirmed',uncertain);
    for(const device of ['pump','valve']){
      const age=data[device+'AgeSeconds'];
      const value=Number.isFinite(age)&&age>=0?msg('{0} s',fmt(age)):'Awaiting readback';
      UI.put($(device+'-age'),uncertain?'Unconfirmed':value);
    }
    const sleep=$('sleep-protection');
    sleep.hidden=!active||typeof data.sleepProtected!=='boolean';
    UI.put(sleep,data.sleepProtected?'Idle sleep blocked':'Idle sleep protection off');
  }
  function renderHardwareState(){
    showArchiveState(hardwareStatus);
    renderRunExperiment();
    renderFlow();
    const data=hardwareStatus;if(!data)return;
    const titles={idle:'No active hardware run',preflight:'Checking devices and initial positions',running:'Hardware run in progress',stopping:'Stop requested · Awaiting service readback',completed:'Completed — position-based estimate',stopped:'Hardware run stopped · No automatic resume',fault:'Hardware run fault',unknown:'Hardware status unknown · Commands not retried'};
    const phases={checkpoint:data.checkpoint?'Manual confirmation required':data.action==='Manual checkpoint confirmed.'?'Checkpoint confirmed.':'Checkpoint',prime:'Segmented priming',preflight:'Preflight checks',select:'Switching valve',preparation:'Filling',conditioning:'Reagent conditioning',wash:'Wash to waste',delivery:'Delivering',transition:'Line displacement',formal:'New reagent delivery',wait:'Waiting',pulse_on:'Delivering pulse',pulse_off:'Between pulses',completed:'Completed'};
    const snapshot=data.projectSnapshot&&Array.isArray(data.projectSnapshot.steps)&&Array.isArray(data.projectSnapshot.ports)?data.projectSnapshot:{steps:[],ports:[]};
    const step=snapshot.steps.find(item=>item.id===data.stepId);
    UI.put($('hardware-run-state'),hardwareCheckpoint()?'Manual confirmation required':titles[data.state]||titles.unknown);
    UI.put($('hardware-current-route'),step?routeDescription(step,snapshot):data.projectSnapshot?UI.raw(snapshot.name):'No active protocol snapshot');
    UI.put($('hardware-current-phase'),data.state==='unknown'?'Status unknown':data.state==='stopped'||data.state==='stopping'?'Stop requested':data.state==='fault'?'Fault':phases[data.phase]||'—');
    renderHardwareReadbacks(data,snapshot);
    if(data.state==='running'&&['delivery','pulse_on','pulse_off'].includes(data.phase)&&data.deliveryStage){
      UI.put($('hardware-current-phase'),msg('{0} · {1}',UI.system(phases[data.phase]),UI.system(data.deliveryStage==='formal'?'New reagent delivery':'Line displacement')));
    }
    const priming=snapshot.steps[0]?.type==='prime';
    UI.put($('hardware-dose-title'),priming?'Completed strokes to P8':'New reagent estimate · Protocol total');
    const total=snapshot.steps.filter(item=>item.type==='infuse').reduce((n,item)=>n+item.volumeUl,0);
    UI.put($('hardware-volume'),Number.isFinite(data.formalVolumeUl)?fmt(data.formalVolumeUl)+(data.projectSnapshot?' / '+fmt(total):'')+' µL':'—');
    UI.put($('hardware-elapsed'),Number.isFinite(data.elapsedSeconds)?clock(data.elapsedSeconds):'—');
    UI.put($('hardware-average-flow'),step&&step.type==='infuse'?fmt(step.flowUlMin)+' µL/min':'—');
    UI.put($('hardware-displacement'),Number.isFinite(data.displacedVolumeUl)?'Protocol line displacement estimate: '+fmt(data.displacedVolumeUl)+' µL':'');
    if(priming){
      UI.put($('hardware-average-flow'),fmt(snapshot.steps[0].flowUlMin)+' µL/min');
      UI.put($('hardware-volume'),fmt(data.primeDischargedUl??0)+' / '+fmt(snapshot.steps[0].volumeUl)+' µL');
      UI.put($('hardware-displacement'),'Priming uses P8 only for discharge. Check P1 manually before infusion.');
      if(data.state==='completed')UI.put($('hardware-current-phase'),'Priming strokes completed. Check for air and prime P1 manually before infusion.');
    }
    const pulsed=snapshot.steps.some(isPulsed);
    const warning=data.warning&&(data.warning!==LOW_FLOW_WARNING||pulsed)?data.warning:'';
    UI.put($('hardware-warning'),warning);$('hardware-warning').hidden=!warning;
    UI.put($('hardware-error'),data.error?faultMessage(data):'');$('hardware-error').hidden=!data.error;
    const lines=[];
    if(data.projectSnapshot)lines.push(msg('Protocol (service snapshot): {0}',snapshot.name));
    if(Number.isFinite(data.elapsedSeconds))lines.push(msg('Elapsed hardware time: {0}',clock(data.elapsedSeconds)));
    if(data.action)lines.push(msg('Current action: {0}',data.phase==='wait'?UI.raw(data.action):UI.system(data.action)));
    if(data.phase)lines.push(msg('Current phase: {0}',UI.system(phases[data.phase]||data.phase)));
    const historical=['unknown','fault','stopped','stopping'].includes(data.state);
    if(Number.isInteger(data.valvePort))lines.push(msg(historical?'Last valve reading · {0}':'Valve position readback: {0}',data.projectSnapshot?portName(data.valvePort,snapshot):'P'+data.valvePort));
    if(Number.isFinite(data.pumpPositionUl))lines.push(msg(historical?'Last pump reading · {0}':'Pump position readback: {0}',fmt(data.pumpPositionUl)+' µL'));
    if(Number.isFinite(data.formalVolumeUl))lines.push(msg('New reagent volume (position-derived): {0}',fmt(data.formalVolumeUl)+' µL'));
    if(Number.isFinite(data.displacedVolumeUl))lines.push(msg('Line displacement (position-derived): {0}',fmt(data.displacedVolumeUl)+' µL'));
    if(data.pulseIndex!=null)lines.push(msg('Pulse index (service readback): {0}',data.pulseIndex));
    if(warning)lines.push(msg('Warning: {0}',UI.system(warning)));
    if(data.error)lines.push(msg('Error: {0}',UI.system(typeof data.error==='string'?data.error:JSON.stringify(data.error))));
    if(['stopping','stopped','fault','unknown'].includes(data.state)){
      if(data.stopWritePrevented||data.stopAttempted===false)lines.push(stopOutcome(data));
      else lines.push(msg('STOP acknowledgement: {0}',UI.system(data.stopAcknowledged?'Received':'Unconfirmed')));
      lines.push(data.physicalStopConfirmed?'The service reported physical stop confirmation.':'Physical stop unconfirmed. Check the physical device.');
    }
    if(Array.isArray(data.events)&&data.events.length){
      lines.push('','Recent events:');
      for(const event of data.events.slice(-12))lines.push(msg('{0} {1}',event.time||'',UI.system(event.message||event.kind||JSON.stringify(event))));
    }
    lines.push('','Volumes are position-derived estimates, not flow measurements. Actual average flow requires calibration.');
    UI.put($('hardware-run-output'),UI.lines(lines));renderLocks();
  }
  function acceptHardwareStatus(data){
    if(!data||!HARDWARE_STATES.includes(data.state))throw new Error('The hardware run state is not recognized.');
    if(data.runId!==hardwareStatus?.runId||
        hardwareStatus?.state==='unknown'&&['preflight','running'].includes(data.state)){
      hardwareStopRequested=false;
    }
    if(data.state==='fault'||data.state==='stopped'||
       (data.state==='completed'&&['preflight','running','stopping'].includes(hardwareStatus?.state)))showNotice('');
    if(Boolean(data.recoveryRequired)!==recoveryRequired()||data.runId!==hardwareStatus?.runId||
        data.state==='fault'&&hardwareStatus?.state!=='fault'){
      clearDeviceChecks();Prime.reset();
      for(const name of ['routing','primed','pulsed'])$('ack-'+name).checked=false;
      renderDevices();
    }
    if(!hardwareStatus||hardwareStatus.state==='unknown')UI.put($('api-status'),'Local service ready');
    hardwareStatus=clone(data);
    if(['completed','fault','stopped'].includes(data.state))recordTerminal(hardwareStatus);
    if(['preflight','running','stopping'].includes(data.state)){
      monitorMode='hardware';
      renderMonitorMode();
      hardwareFollow=true;
    }
    if(hardwareActive()&&run&&(run.running||run.paused)){
      stopSimulation('An active hardware run was detected. Offline simulation was stopped; the two execution modes are mutually exclusive.');
    }
    if(!hardwareActive()){
      hardwareFollow=false;
      if(hardwareTimer)clearTimeout(hardwareTimer);
      hardwareTimer=null;
    }
    renderHardwareState();
  }
  function unknownHardwareStatus(error){
    clearDeviceChecks();
    renderDevices();
    apiInfo=null; // A restarted local launcher issues a new session token.
    UI.put($('api-status'),'The local service is not ready.');
    monitorMode='hardware';renderMonitorMode();hardwareStatus=Object.assign({},hardwareStatus||{},{state:'unknown',error:error.message,physicalStopConfirmed:false});hardwareFollow=false;if(hardwareTimer)clearTimeout(hardwareTimer);hardwareTimer=null;renderHardwareState();showNotice('Hardware status is unknown. No command was retried. Read run status; request a stop and check the devices if needed.',true);}
  function cancelHardwarePoll(){hardwareEpoch++;if(hardwareTimer)clearTimeout(hardwareTimer);hardwareTimer=null;}
  async function readHardwareSnapshot(){const {response,data}=await readLocalJson('/api/run-status',{cache:'no-store'});if(!response.ok){const error=new Error(data&&data.error||'Could not read hardware run status.');error.status=response.status;error.responseData=data;throw error;}return data;}
  async function initializeHardwareStatus(){if(location.protocol==='file:')return;hardwareDiscovering=true;UI.put($('hardware-run-state'),'Checking the local service for an existing hardware run…');renderLocks();try{acceptHardwareStatus(await readHardwareSnapshot());if(recoveryRequired()&&!hardwareActive()){chooseTab('setup');}if(hardwareActive()){chooseTab('devices');showNotice('An existing hardware run was found. This page is monitoring its status; no start command was resent.');queueHardwarePoll();}}catch(error){unknownHardwareStatus(error);}finally{hardwareDiscovering=false;renderLocks();}}
  function queueHardwarePoll(){if(!hardwareFollow||!hardwareActive()||hardwareTimer)return;const epoch=hardwareEpoch;hardwareTimer=setTimeout(async()=>{hardwareTimer=null;try{const data=await readHardwareSnapshot();if(epoch!==hardwareEpoch)return;acceptHardwareStatus(data);queueHardwarePoll();}catch(error){if(epoch===hardwareEpoch)unknownHardwareStatus(error);}},500);}
  async function startHardware(){
    if(location.protocol==='file:'){showNotice('Open Start_Microwell.cmd to start a hardware run.',true);return;}
    if(locked()||apiBusy)return;
    if(recoveryRequired()){openRecovery();return;}
    inspected=true;if(renderValidation().errors.length){showNotice('Correct the protocol errors before starting hardware.',true);return;}
    if(hardwareLimits().length){showNotice('Correct the hardware-only settings before starting a hardware run.',true);return;}
    const acknowledgements={routing:$('ack-routing').checked,primed:$('ack-primed').checked,pulsed:$('ack-pulsed').checked};if(!Object.values(acknowledgements).every(Boolean)){showNotice('Confirm all three checklist items before starting hardware.',true);return;}
    return dispatchHardware(project,acknowledgements);
  }
  async function dispatchHardware(job,acknowledgements){
    if(locked()||apiBusy||location.protocol==='file:')return;
    if(recoveryRequired()){openRecovery();return;}
    const priming=job.steps[0]?.type==='prime';
    if(job.inventory){
      const compiled=priming?Core.compilePrime(job,job.steps[0]):Core.compile(job);
      if(!Stock.check(compiled)){showNotice('Check the available supply and waste space.',true);return;}
    }
    let dispatched=false,epoch;apiBusy=true;renderLocks();
    try{
      const mode=verifyConnections();
      const service=await getApiInfo();
      if(Core.hasSegmentDiameters(job)&&!service.capabilities?.includes('segment_diameters')){
        throw new Error('Open the v0.2.0 launcher to use individual tube diameters.');
      }
      if(job.inventory&&!service.capabilities?.includes('inventory_guard')){
        throw new Error('This service cannot check the available supply. Start the matching launcher.');
      }
      if(job.steps.some(s=>s.type==='checkpoint')&&!service.capabilities?.includes('manual_checkpoint')){
        throw new Error('This service does not support manual checkpoints. Start the matching launcher.');
      }
      if(priming&&!service.capabilities?.includes('segmented_priming'))throw new Error('This service does not support segmented priming. Start the matching launcher.');
      if(service.version&&!service.capabilities?.includes('start_interlock')){
        throw new Error('Launch the matching version to protect pending starts.');
      }
      cancelHardwarePoll();epoch=hardwareEpoch;
      hardwareStarting=true;hardwareStopRequested=false;
      pendingStartId=service.capabilities?.includes('start_interlock')?uid():null;
      // A delayed reply must never attach the previous job's STOP or volume to this start.
      hardwareStatus={state:'preflight',events:[],physicalStopConfirmed:false};
      renderHardwareState();
      for(const id of ['routing','primed','pulsed'])$('ack-'+id).checked=false;
      Prime.reset();
      renderLocks();monitorMode='hardware';chooseTab('run');dispatched=true;
      saveDraft();
      const snapshot=clone(job);
      if(!snapshot.experiment)snapshot.experiment=clone(currentExperiment());
      const data=await fetchApi('/api/run',{project:snapshot,acknowledgements,wiring:mode,startId:pendingStartId||undefined},true);
      if(epoch!==hardwareEpoch)return;
      hardwareStarting=false;hardwareFollow=true;acceptHardwareStatus(data);pendingStartId=null;
      if(hardwareActive())showNotice(priming?'Priming started. Only P8 receives the discharge.':'Hardware run submitted. Progress uses service readback; low-flow average delivery still requires calibration.');
      queueHardwarePoll();
    }
    catch(error){if(dispatched&&epoch!==hardwareEpoch)return;hardwareStarting=false;if(dispatched&&(error.status===409||!(error.status>=400&&error.status<500))){unknownHardwareStatus(error);}else{if(dispatched){hardwareStatus=null;pendingStartId=null;}UI.put($('hardware-run-state'),'The hardware run was not started.');UI.put($('hardware-run-output'),error.responseData?JSON.stringify(error.responseData,null,2):error.message);showNotice(error.message,true);}}
    finally{if(!dispatched||epoch===hardwareEpoch){apiBusy=false;renderLocks();}}
  }
  function hardwareCheckpoint(){
    const data=hardwareStatus, pending=data?.checkpoint;
    if(!pending||hardwareStopRequested||data.state!=='running'||data.phase!=='checkpoint'||
        typeof data.runId!=='string'||!data.runId.trim()||typeof data.stepId!=='string'||
        !data.stepId.trim()||data.stepId!==pending.stepId||typeof pending.label!=='string'||
        !pending.label.trim()||!Array.isArray(data.projectSnapshot?.steps))return null;
    const step=data.projectSnapshot.steps.find(item=>item.id===data.stepId);
    return step?.type==='checkpoint'&&step.label===pending.label?pending:null;
  }
  function rememberCheckpointPress(event){
    if(event.type==='keydown'&&!['Enter',' '].includes(event.key))return;
    if(event.repeat){event.preventDefault();return;}
    const pending=hardwareCheckpoint();
    checkpointPress=pending?{runId:hardwareStatus.runId,stepId:pending.stepId}:null;
  }
  async function confirmHardwareCheckpoint(event){
    const pending=hardwareCheckpoint(),press=checkpointPress;
    checkpointPress=null;
    // A second window may have confirmed this step between pointer-down and click.
    if(press&&(press.runId!==hardwareStatus?.runId||press.stepId!==pending?.stepId))return;
    if(!pending||event.detail>1||monitorMode!=='hardware'||activeTab!=='run'||location.protocol==='file:'||
        apiBusy||hardwareDiscovering||runInteractionEpoch===hardwareEpoch)return;
    const runId=hardwareStatus.runId,stepId=pending.stepId;
    // Invalidate older polls. STOP remains available and invalidates this request in turn.
    cancelHardwarePoll();
    const epoch=hardwareEpoch;
    runInteractionEpoch=epoch;renderLocks();
    try{
      const service=await getApiInfo();
      if(epoch!==hardwareEpoch)return;
      if(!service.capabilities?.includes('manual_checkpoint')){
        throw new Error('This service does not support manual checkpoints. Start the matching launcher.');
      }
      const data=await fetchApi('/api/run-confirm',{runId,stepId},true);
      if(epoch!==hardwareEpoch)return;
      if(data.runId!==runId||data.checkpoint?.stepId===stepId)throw new Error('Checkpoint confirmation was not verified.');
      acceptHardwareStatus(data);
      queueHardwarePoll();
    }catch(error){
      if(epoch!==hardwareEpoch)return;
      unknownHardwareStatus(error);
      // A lost reply may mean that the next step has already started. Only read status.
      try{
        const status=await readHardwareSnapshot();
        if(epoch!==hardwareEpoch)return;
        acceptHardwareStatus(status);
        showNotice('Confirmation was not verified. Status was refreshed without resending the command. Check the current step.',true);
        queueHardwarePoll();
      }catch(refreshError){
        if(epoch===hardwareEpoch)unknownHardwareStatus(refreshError);
      }
    }finally{
      if(runInteractionEpoch===epoch){runInteractionEpoch=null;renderLocks();}
    }
  }
  async function refreshHardware(){
    if(location.protocol==='file:'){showNotice('Open Start_Microwell.cmd to read hardware status.',true);return;}
    if(runInteractionEpoch===hardwareEpoch||apiBusy||hardwareDiscovering)return;
    const active=hardwareActive();
    cancelHardwarePoll();
    const epoch=hardwareEpoch;
    runInteractionEpoch=epoch;
    // An active run already locks the editor. Do not lock STOP during a status read.
    if(!active)apiBusy=true;
    renderLocks();
    try{
      const status=await readHardwareSnapshot();
      if(epoch!==hardwareEpoch)return;
      acceptHardwareStatus(status);
      showNotice(hardwareActive()?'Hardware run status refreshed; monitoring resumed without resending the start command.':'Hardware run status refreshed.');
      queueHardwarePoll();
    }catch(error){
      if(epoch===hardwareEpoch)unknownHardwareStatus(error);
    }finally{
      if(!active)apiBusy=false;
      if(runInteractionEpoch===epoch)runInteractionEpoch=null;
      renderLocks();
    }
  }
  async function stopHardware(){
    if((apiBusy&&!hardwareStarting)||!hardwareActive()||hardwareStopRequested||hardwareStatus?.state==='stopping')return;
    // A pending start may reach the service after STOP. The server consumes
    // this ID even when idle. Invalidate the old HTTP reply in either order.
    cancelHardwarePoll();
    const startId=pendingStartId;
    hardwareStarting=false;hardwareStopRequested=true;apiBusy=true;
    if(hardwareStatus?.state==='preflight')hardwareStatus.state='stopping';
    renderLocks();renderFlow();
    try{
      hardwareFollow=true;
      const data=await fetchApi('/api/run-stop',{startId:startId||undefined},true);
      acceptHardwareStatus(data);pendingStartId=null;
      showNotice(startId&&data.state==='idle'?'Start cancelled. No active run reported. Check the devices.':
        'Stop requested. A STOP acknowledgement does not confirm physical stopping.');
      queueHardwarePoll();
    }catch(error){unknownHardwareStatus(error);}
    finally{apiBusy=false;renderLocks();}
  }

  document.querySelectorAll('[data-tab]').forEach(button=>button.addEventListener('click',()=>chooseTab(button.dataset.tab)));
  $('review-run').addEventListener('click',openReview);
  $('review-back').addEventListener('click',()=>chooseTab('protocol'));
  $('review-setup').addEventListener('click',()=>chooseTab('setup'));
  $('view-active-run').addEventListener('click',()=>{const simActive=Boolean(run&&(run.running||run.paused));monitorMode=hardwareActive()||(!simActive&&(hardwareStatus||manualStopWarning))?'hardware':'simulation';chooseTab('run');});
  $('show-simulation').addEventListener('click',()=>{monitorMode='simulation';renderMonitorMode();});
  $('show-hardware').addEventListener('click',()=>{monitorMode='hardware';renderMonitorMode();});
  document.querySelectorAll('input[name="bus-mode"]').forEach(input=>input.addEventListener('change',()=>{
    clearDeviceChecks();
    if(wiring()==='shared'&&project.hardware.usbPairing){
      mutate(()=>{delete project.hardware.usbPairing;});
    }
    renderDevices();
    renderLocks();
  }));
  for(const key of ['id','chipId','operator','notes']){
    $('experiment-'+key).addEventListener('change',event=>{
      const value=event.target.value.trim();
      if(key==='id'&&!value){renderExperiment();showNotice('Enter an experiment ID or select New experiment.',true);return;}
      mutate(()=>{project.experiment={...currentExperiment(),[key]:value};});
    });
  }
  $('new-experiment').addEventListener('click',()=>{
    mutate(()=>{project.experiment=freshExperiment(currentExperiment().operator);delete project.inventory;});
    showNotice('New experiment created. Check the chip ID before starting. Undo restores the previous details.');
  });
  $('export-archive').addEventListener('click',()=>exportHardwareArchive(hardwareStatus?.runId));
  $('project-name').addEventListener('change',event=>mutate(()=>{project.name=event.target.value.trim();}));
  $('usable-capacity').addEventListener('change',event=>mutate(()=>{project.hardware.usableCapacityUl=event.target.value===''?null:Number(event.target.value);}));
  $('new-project').addEventListener('click',()=>{if(locked())return;const old=clone(project);mutate(()=>{project=Core.defaultProject();project.experiment=freshExperiment();project.name=UI.display('New Microwell protocol');project.ports=old.ports;project.hardware=old.hardware;project.steps=[];selectedId=null;run=null;});renderRunState();showNotice('Created an empty protocol and retained the port settings. Use Undo to return.');});
  $('save-project').addEventListener('click',exportProject);$('open-project').addEventListener('click',()=>$('file-input').click());$('file-input').addEventListener('change',event=>importProject(event.target.files[0]));
  $('add-checkpoint').addEventListener('click',()=>addStep('checkpoint'));
  $('add-infuse').addEventListener('click',()=>addStep('infuse'));$('add-wash').addEventListener('click',()=>addStep('wash'));$('add-wait').addEventListener('click',()=>addStep('wait'));
  $('move-before').addEventListener('click',()=>moveStep(-1));$('move-after').addEventListener('click',()=>moveStep(1));
  $('duplicate-step').addEventListener('click',()=>{const index=project.steps.findIndex(s=>s.id===selectedId);if(index<0)return;mutate(()=>{const copy=clone(project.steps[index]);copy.id=uid();project.steps.splice(index+1,0,copy);selectedId=copy.id;});});
  $('delete-step').addEventListener('click',()=>{const index=project.steps.findIndex(s=>s.id===selectedId);if(index<0)return;mutate(()=>{project.steps.splice(index,1);selectedId=project.steps[Math.min(index,project.steps.length-1)]?.id||null;});});
  function undo(){if(locked()||apiBusy||!undoStack.length)return;redoStack.push(JSON.stringify(project));clearDeviceChecks();project=JSON.parse(undoStack.pop());run=null;if(!project.steps.some(s=>s.id===selectedId))selectedId=project.steps[0]?.id||null;saveDraft();renderAll();renderRunState();}
  function redo(){if(locked()||apiBusy||!redoStack.length)return;undoStack.push(JSON.stringify(project));clearDeviceChecks();project=JSON.parse(redoStack.pop());run=null;if(!project.steps.some(s=>s.id===selectedId))selectedId=project.steps[0]?.id||null;saveDraft();renderAll();renderRunState();}
  $('undo').addEventListener('click',undo);$('redo').addEventListener('click',redo);
  $('sim-confirm-checkpoint').addEventListener('click',confirmSimulationCheckpoint);
  $('validate-plan').addEventListener('click',()=>{inspected=true;renderValidation();});$('run-simulation').addEventListener('click',()=>startSimulation());$('pause-simulation').addEventListener('click',togglePause);$('stop-simulation').addEventListener('click',stopSimulation);
  $('export-log').addEventListener('click',()=>{if(lastRecord)download('microwell-simulation-'+lastRecord.id+'.json',JSON.stringify(lastRecord,null,2));});
  for(const device of ['pump','valve']){
    for(const key of ['port','address','baud']){
      $(device+'-'+key).addEventListener('change',event=>mutate(()=>{
        const field=key==='baud'?'baudrate':key;
        const value=key==='port'?event.target.value.trim():Number(event.target.value);
        if(project.hardware[device][field]===value)return;
        clearDeviceChecks();
        delete project.hardware.usbPairing;
        project.hardware[device][field]=value;
      }));
    }
  }
  $('pair-usb').addEventListener('click',pairUsb);
  $('open-recovery').addEventListener('click',openRecovery);
  $('ack-recovery').addEventListener('change',renderLocks);
  $('ack-connection-change').addEventListener('change',renderLocks);
  $('export-interruption').addEventListener('click',()=>exportHardwareArchive(hardwareStatus?.runId));
  $('recover-hardware').addEventListener('click',recoverHardware);
  $('refresh-ports').addEventListener('click',refreshPorts);$('probe-pump').addEventListener('click',()=>probe('pump'));$('probe-valve').addEventListener('click',()=>probe('valve'));$('stop-pump').addEventListener('click',stopPump);
  $('hw-confirm-checkpoint').addEventListener('pointerdown',rememberCheckpointPress);
  $('hw-confirm-checkpoint').addEventListener('keydown',rememberCheckpointPress);
  $('hw-confirm-checkpoint').addEventListener('click',confirmHardwareCheckpoint);
  $('run-hardware').addEventListener('click',startHardware);$('stop-hardware').addEventListener('click',stopHardware);$('refresh-hardware').addEventListener('click',refreshHardware);$('export-hardware-log').addEventListener('click',()=>{if(hardwareStatus)download('microwell-hardware-'+filename(hardwareStatus.runId||'status')+'.json',JSON.stringify({format:'microwell-hardware-log',softwareVersion:'0.2.0',exportedAt:new Date().toISOString(),status:hardwareStatus},null,2));});
  document.addEventListener('keydown',event=>{if(event.target.matches('input,textarea,select'))return;if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='z'){event.preventDefault();if(event.shiftKey)redo();else undo();}else if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){event.preventDefault();exportProject();}});
  window.addEventListener('beforeunload',event=>{if(locked()||unsaved){event.preventDefault();event.returnValue='';}});
  function switchLanguage(language){
    UI.setLanguage(language);
    if(activeTab==='home')Dashboard.render();
    $('lang-zh').setAttribute('aria-pressed',String(language==='zh-TW'));
    $('lang-en').setAttribute('aria-pressed',String(language==='en'));
  }
  for(const [id,language] of [['lang-zh','zh-TW'],['lang-en','en']]){
    const button=$(id);
    button.addEventListener('pointerdown',event=>event.preventDefault());
    button.addEventListener('click',()=>switchLanguage(language));
  }
  $('return-prime').addEventListener('click',()=>{
    if(locked()||apiBusy||!run?.compiled.strokes)return;
    chooseTab('tubing');
    Prime.open(run.compiled.projectSnapshot.steps[0]);
  });
  const editor={getProject:()=>project,isBusy:()=>locked()||apiBusy,portName,drawValve};
  const toolsEditor={...editor,currentExperiment,fmt,mutate,download,showNotice,routeKey,selectedId:()=>selectedId,
    goStock:()=>openTool('stock'),
    goStep:id=>{chooseTab('protocol');selectStep(id);window.scrollTo?.(0,0);}};
  Cal.init(toolsEditor);Stock.init(toolsEditor);Liquids.init(toolsEditor);
  for(const id of ['dead','rate','stock','liquid'])$('tool-'+id).addEventListener('click',()=>openTool(id));
  $('tools-undo').addEventListener('click',undo);
  $('tools-redo').addEventListener('click',redo);
  $('tools-back').addEventListener('click',()=>chooseTab('protocol'));
  function matchingTubeSteps(){
    return project.steps.filter(s=>s.type==='infuse'&&s.sourcePort===Number($('tube-route').value)
      &&s.chipPort===Number($('tube-destination').value));
  }
  $('tube-tools').addEventListener('click',()=>{
    const choices=matchingTubeSteps();
    const step=choices.find(s=>s.id===selectedId)||choices[0];
    if(step&&Cal.selectStep(step.id))openTool('dead');
  });
  Prime.init({...editor,clock,simulate:startSimulation,start:dispatchHardware,setup:()=>chooseTab('setup')});
  Templates.init({...editor,apply:steps=>{
    mutate(()=>{project.steps=steps;selectedId=steps[0].id;});
    for(const id of ['routing','primed','pulsed'])$('ack-'+id).checked=false;
    showNotice('Template applied. Review the timeline before starting. Undo restores the previous steps.');
  }});
  Archive.init({download,showNotice,exportHardwareArchive});
  Acceptance.init({...editor,currentExperiment,download,getStatus:()=>hardwareStatus,
    notify:showNotice,setup:()=>chooseTab('setup'),home:()=>chooseTab('home'),busy:editor.isBusy});
  Dashboard.init({...editor,compile:compiledOrNull,fmt,clock,experimentText,currentExperiment,routeKey,
    acceptance:()=>Acceptance.summary(),busy:editor.isBusy,notify:showNotice,review:openReview,recover:openRecovery,
    open:chooseTab,tools:openTool,monitor:()=>$('view-active-run').click(),
    validate:()=>{chooseTab('protocol');inspected=true;renderValidation();$('validation-box').scrollIntoView({block:'nearest'});},
    tubing:id=>{if(id&&!editor.isBusy())selectStep(id);chooseTab('tubing');},
    calibration:(kind,id)=>{if(id)Cal.selectStep(id);openTool(kind);},
    state:()=>({hardware:hardwareActive(),unknown:hardwareStatus?.state==='unknown',
      simulating:Boolean(run&&(run.running||run.paused)),offline:location.protocol==='file:',
      discovering:hardwareDiscovering,recovery:recoveryRequired(),unsaved,limits:hardwareLimits().length,
      probes:['pump','valve'].map(k=>UI.source($(k+'-probe-state')))})
  });
  switchLanguage(UI.language());
  renderAll();renderRunState();
  if(location.hash==='#tubing')chooseTab('tubing');
  else if(location.hash==='#home'||Dashboard.pinned())chooseTab('home');
  if(location.protocol==='file:')UI.put($('hardware-current-route'),'Open Start_Microwell.cmd for device access. This file supports offline planning and simulation.');
  const ready=initializeHardwareStatus();
  // Small read-only test surface: helps verify that names stay tied to IDs.
  window.MicrowellUI={whenReady:()=>ready,getProject:()=>clone(project),getRunRecord:()=>lastRecord?clone(lastRecord):null,getHardwareStatus:()=>hardwareStatus?clone(hardwareStatus):null,getState:()=>({selectedId,activeTab,locked:locked(),running:Boolean(run&&run.running),paused:Boolean(run&&run.paused),hardwareActive:hardwareActive(),hardwareDiscovering})};
})();
