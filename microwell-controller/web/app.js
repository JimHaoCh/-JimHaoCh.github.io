/* Microwell Flow UI. Simulation never calls serial-control endpoints. */
(function () {
  'use strict';
  const Core = window.MicrowellCore;
  const $ = id => document.getElementById(id);
  const STORAGE_KEY = 'microwell-flow-project-v1';
  const LOW_FLOW_WARNING = 'Below 60 µL/min, delivery is pulsed and may be unstable. The set rate is a time average.';
  const ROLES = {reagent:'Reagent',wash:'Wash',chip:'Chip inlet',waste:'Waste',unused:'Unused'};
  const clone = value => JSON.parse(JSON.stringify(value));
  const uid = () => window.crypto && crypto.randomUUID ? crypto.randomUUID() : 'step-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const fmt = value => Number.isFinite(value) ? Number(value.toFixed(3)).toLocaleString('en-US',{maximumFractionDigits:3}) : 'Not set';
  const clock = seconds => {if(!Number.isFinite(seconds)||seconds<0)return 'Not set';const n=Math.floor(seconds),h=Math.floor(n/3600),m=Math.floor(n%3600/60),s=n%60;return (h?String(h).padStart(2,'0')+':':'')+String(m).padStart(2,'0')+':'+String(s).padStart(2,'0');};
  const el = (tag,text,className) => {const node=document.createElement(tag);if(text!==undefined&&text!==null)node.textContent=text;if(className)node.className=className;return node;};
  let project, selectedId=null, undoStack=[], redoStack=[], inspected=false, run=null, lastRecord=null, animationId=null, draggedId=null;
  let apiInfo=null, apiBusy=false, activeTab='protocol', unsaved=false;
  let monitorMode='simulation', manualStopWarning='';
  let mutationInProgress=false, inspectorStep=null, inspectorType=null, renderedPorts=[];
  const detailsOpen=new Set(), deviceProbe={pump:null,valve:null};
  let hardwareStatus=null,hardwareTimer=null,hardwareStarting=false,hardwareDiscovering=false,hardwareStopRequested=false,hardwareFollow=false,hardwareEpoch=0;
  const HARDWARE_STATES=['idle','preflight','running','stopping','completed','stopped','fault'];
  if(!Core){$('notice').hidden=false;$('notice').textContent='core.js is missing. Keep the complete program folder together, then open index.html.';$('notice').classList.add('error');return;}
  project=Core.defaultProject();
  try{const saved=localStorage.getItem(STORAGE_KEY);if(saved){project=Core.parse(saved);$('save-status').textContent='Restored the previous draft from this browser.';}}catch(error){$('save-status').textContent='Draft was not restored: '+error.message;$('save-status').classList.add('error');}
  selectedId=project.steps.length?project.steps[0].id:null;

  function hardwareActive(){return hardwareStarting||Boolean(hardwareStatus&&['preflight','running','stopping','unknown'].includes(hardwareStatus.state));}
  function locked(){return Boolean(run&&(run.running||run.paused))||hardwareActive()||hardwareDiscovering;}
  function portName(id,source=project){const p=source.ports.find(port=>port.id===Number(id));return 'P'+id+' · '+(p&&p.name?p.name:'Unnamed');}
  function stepTitle(step,source=project){if(step.type==='infuse')return portName(step.sourcePort,source);if(step.type==='wash')return 'Wash · '+portName(step.washPort,source);return step.label||'Wait';}
  function showNotice(message,error=false){$('notice').textContent=message;$('notice').classList.toggle('error',error);$('notice').hidden=!message;}
  function saveDraft(){
    if(readValidation().errors.length){unsaved=true;$('save-status').textContent='The draft has missing or conflicting settings and was not saved. The previous valid draft is retained.';$('save-status').classList.add('error');return;}
    try{localStorage.setItem(STORAGE_KEY,JSON.stringify(project));unsaved=false;$('save-status').textContent='Draft saved in this browser · '+new Date().toLocaleTimeString('en-US');$('save-status').classList.remove('error');}catch(error){unsaved=true;$('save-status').textContent='This browser could not save the draft. Use File → Export JSON to keep a backup.';$('save-status').classList.add('error');}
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
    if(!['protocol','run','setup','review'].includes(name))return;
    activeTab=name;
    for(const button of document.querySelectorAll('[data-tab]')){const active=button.dataset.tab===(name==='review'?'protocol':name);button.classList.toggle('active',active);if(active)button.setAttribute('aria-current','page');else button.removeAttribute('aria-current');}
    for(const tab of ['protocol','run','setup','review'])$(tab+'-panel').hidden=tab!==name;
    if(name==='run')renderMonitorMode();
  }
  function renderMonitorMode(){
    $('simulation-monitor').hidden=monitorMode!=='simulation';$('hardware-monitor').hidden=monitorMode!=='hardware';
    $('show-simulation').setAttribute('aria-pressed',String(monitorMode==='simulation'));$('show-hardware').setAttribute('aria-pressed',String(monitorMode==='hardware'));
  }
  function renderGlobalRunState(){
    const simActive=Boolean(run&&(run.running||run.paused)),data=hardwareStatus;
    const uncertain=Boolean(data&&['stopping','stopped','fault','unknown'].includes(data.state)&&!data.physicalStopConfirmed);
    const failed=Boolean(data&&data.state==='fault');
    const hasHardware=hardwareActive()||uncertain||failed||Boolean(manualStopWarning);
    $('active-run-strip').hidden=!(simActive||hasHardware);
    $('stop-hardware').hidden=!hardwareActive();$('stop-simulation').hidden=!simActive;
    $('global-mode').textContent=hardwareActive()||(!simActive&&hasHardware)?'Hardware':'Simulation';
    if(hardwareStarting)$('global-run-state').textContent='Starting hardware run · Awaiting service response';
    else if(hardwareActive()||(!simActive&&hasHardware)){
      $('global-run-state').textContent=data&&data.state==='unknown'?'Status unknown · Physical stop unconfirmed':uncertain?'Physical stop unconfirmed':manualStopWarning&&!hardwareActive()?'Manual STOP · Physical stop unconfirmed':$('hardware-run-state').textContent;
    }else $('global-run-state').textContent=$('run-state').textContent;
    let alert='';
    if(data&&data.state==='unknown')alert='Device status unknown. Start and stop commands were not retried. Physical stop is unconfirmed. Refresh run status and check the device.';
    else if(uncertain)alert=(failed?'Hardware fault: '+(data.error||'Further actions were cancelled.')+' ':'')+(data.stopAcknowledged?'STOP acknowledged. ':'Stop acknowledgement is unconfirmed. ')+'Physical stop is unconfirmed. Check the device before continuing.';
    else if(failed)alert='Hardware run fault: '+(data.error||'Further actions were cancelled.');
    else if(manualStopWarning&&!hardwareActive())alert=manualStopWarning;
    $('global-run-alert').textContent=alert;$('global-run-alert').hidden=!alert;
  }
  function renderReview(){
    const box=$('review-summary');clear(box);const compiled=compiledOrNull();
    box.append(el('h3',project.name));
    if(compiled)box.append(el('p',project.steps.length+' steps · '+fmt(compiled.totalDoseUl)+' µL new reagent · Estimated '+clock(compiled.totalSeconds),'secondary'));
    const list=el('ol');
    for(const step of project.steps){
      const item=el('li');item.append(el('strong',step.type==='infuse'?'Infuse · '+portName(step.sourcePort)+' → '+portName(step.chipPort):step.type==='wash'?'Wash · '+portName(step.washPort)+' → '+portName(step.wastePort):step.label||'Wait'));
      item.append(el('p',step.type==='infuse'?fmt(step.volumeUl)+' µL target + '+fmt(step.transitionUl)+' µL displacement · '+fmt(step.flowUlMin)+' µL/min average':step.type==='wash'?fmt(step.volumeUl)+' µL × '+step.cycles+' cycles':clock(step.durationSec),'secondary small'));list.append(item);
    }
    box.append(list);$('review-warning').hidden=!project.steps.some(isPulsed);
    $('review-connection').textContent=location.protocol==='file:'?'Offline file: hardware execution requires Start_Microwell.cmd.': ['pump','valve'].map(device=>(device==='pump'?'Pump: ':'Valve: ')+($(device+'-probe-state').textContent||'Not checked')).join(' · ')+'. Start performs fresh device and initial-position checks.';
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
    let message='Choose the actual wiring before reading devices. Addresses are never changed automatically.',error=false;
    if(same&&a.address===b.address){message='Address conflict: both devices use the same serial port and address. Verify them separately or use separate adapters.';error=true;}
    else if(mode&&mode.value==='shared'&&(!same||a.baudrate!==b.baudrate)){message='A shared bus requires the same serial port and baud rate, with different device addresses.';error=true;}
    $('bus-warning').textContent=message;$('bus-warning').classList.toggle('error',error);
  }
  function closeCommandMenus(){document.querySelectorAll('.command-menu').forEach(menu=>{menu.open=false;});}

  function readValidation(){try{return Core.validate(project);}catch(error){return {errors:[{code:'INVALID',message:error.message}],warnings:[]};}}
  function compiledOrNull(){try{return Core.compile(project);}catch(error){return null;}}
  function isPulsed(step){return step.type==='infuse'&&Number(step.flowUlMin)>0&&Number(step.flowUlMin)<60;}
  function deliveryFor(step){try{return Core.compile(Object.assign({},project,{steps:[step]})).actions.find(action=>action.type==='dispense'&&action.phase==='delivery')||null;}catch(error){return null;}}
  function clear(node){node.replaceChildren();}
  function addReadout(parent,label,value){const row=el('div',null,'readout');row.append(el('span',label),el('strong',value));parent.append(row);}

  function renderAll(){
    $('project-name').value=project.name;
    $('usable-capacity').value=project.hardware.usableCapacityUl===null?'':project.hardware.usableCapacityUl;
    renderPorts();renderClips();renderInspector();renderOverview();renderSummary();renderDevices();renderLocks();if(activeTab==='review')renderReview();
    if(inspected)renderValidation();else $('validation-box').hidden=true;
  }
  function renderLocks(){
    const busy=locked(),editingLocked=busy||apiBusy,offline=location.protocol==='file:';document.querySelectorAll('[data-edit]').forEach(node=>{node.disabled=editingLocked;});
    $('undo').disabled=editingLocked||!undoStack.length;$('redo').disabled=editingLocked||!redoStack.length;
    const index=project.steps.findIndex(s=>s.id===selectedId);
    $('move-before').disabled=editingLocked||index<=0;$('move-after').disabled=editingLocked||index<0||index>=project.steps.length-1;
    $('duplicate-step').disabled=editingLocked||index<0;$('delete-step').disabled=editingLocked||index<0;
    $('open-project').disabled=editingLocked;$('file-input').disabled=editingLocked;
    $('run-simulation').disabled=editingLocked;$('review-run').disabled=editingLocked;
    $('pause-simulation').disabled=!run||(!run.running&&!run.paused);
    $('pause-simulation').textContent=run&&run.paused?'Resume simulation':run&&run.pauseRequested?'Pause after step requested':'Pause after step';
    $('stop-simulation').disabled=!run||(!run.running&&!run.paused);
    $('export-log').disabled=!lastRecord;
    $('probe-pump').disabled=offline||apiBusy||busy;$('probe-valve').disabled=offline||apiBusy||busy;$('refresh-ports').disabled=offline||apiBusy||hardwareActive();
    $('stop-pump').disabled=offline||apiBusy||hardwareActive();
    $('run-hardware').disabled=offline||editingLocked;
    $('stop-hardware').disabled=apiBusy||!hardwareActive()||hardwareStopRequested;
    $('refresh-hardware').disabled=offline||apiBusy||hardwareDiscovering;
    $('export-hardware-log').disabled=!hardwareStatus||hardwareStatus.state==='idle';
    for(const id of ['routing','primed','pulsed'])$('ack-'+id).disabled=editingLocked;
    for(const device of ['pump','valve'])for(const field of ['port','address','baud'])$(device+'-'+field).disabled=busy||apiBusy;
    document.querySelectorAll('input[name="bus-mode"]').forEach(n=>n.disabled=editingLocked);
    document.querySelectorAll('.clip').forEach(node=>{node.draggable=!editingLocked;});renderGlobalRunState();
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
      const nameCell=el('td'),input=el('input');input.id='port-name-'+port.id;input.value=port.name;input.maxLength=Core.LIMITS.name;input.autocomplete='off';input.dataset.edit='';input.setAttribute('aria-label','Name for port '+port.id);input.addEventListener('change',()=>mutate(()=>{port.name=input.value.trim();}));nameCell.append(input);
      const roleCell=el('td'),select=el('select');select.id='port-role-'+port.id;select.dataset.edit='';select.setAttribute('aria-label','Role for port '+port.id);
      for(const [value,text] of Object.entries(ROLES)){const option=el('option',text);option.value=value;select.append(option);}
      select.value=port.role;select.addEventListener('change',()=>mutate(()=>{port.role=select.value;}));roleCell.append(select);
      row.append(number,nameCell,roleCell);grid.append(row);
    }
  }
  function approximateStepTime(step){if(step.type==='wait')return step.durationSec;let value=0;if(step.type==='infuse'){value=(step.volumeUl+step.transitionUl)/step.flowUlMin*60+(step.volumeUl+step.transitionUl)/step.aspirateFlowUlMin*60;value+=(step.conditioningUl||0)*(step.conditioningCycles||0)/step.aspirateFlowUlMin*120;}else value=step.cycles*step.volumeUl*(1/step.flowUlMin+1/step.aspirateFlowUlMin)*60;return value;}
  function renderClips(){
    const target=$('clips');
    const stable=target.children.length===project.steps.length&&project.steps.every((step,index)=>target.children[index].dataset.id===step.id);
    if(!stable)clear(target);
    const selected=project.steps.findIndex(step=>step.id===selectedId);$('selection-label').textContent=selected<0?'No step selected':'Step '+(selected+1)+' selected';
    if(!project.steps.length){if(!target.children.length)target.append(el('p','Choose Add step to begin a protocol.','empty-state'));return;}
    project.steps.forEach((step,index)=>{
      const stepId=step.id,card=stable?target.children[index]:el('article',null,'clip');
      card.setAttribute('role','listitem');card.dataset.id=stepId;card.classList.toggle('selected',stepId===selectedId);card.draggable=!locked()&&!apiBusy;
      card.classList.toggle('current',Boolean(run&&run.compiled.actions[run.index]&&run.compiled.actions[run.index].stepId===stepId&&locked()));
      card.classList.toggle('completed',Boolean(run&&run.completedSteps.includes(stepId)));
      // Keep the button itself attached across a blur-driven value update.
      // Replacing it between pointer-down and pointer-up consumes that click.
      const button=stable?card.querySelector('.clip-select'):el('button',null,'clip-select');clear(button);
      button.type='button';button.setAttribute('aria-pressed',String(stepId===selectedId));
      const order=el('span',String(index+1)+' · '+(step.type==='infuse'?'Infuse':step.type==='wash'?'Wash to waste':'Wait'),'clip-order');
      button.append(order,el('h3',stepTitle(step)));
      if(step.type==='infuse'){
        button.append(el('span',fmt(step.volumeUl)+' µL · '+fmt(step.flowUlMin)+' µL/min avg','clip-volume'));
        if(isPulsed(step))button.append(el('span','Pulsed','pulsed-badge'));
      }else if(step.type==='wash'){
        button.append(el('span','To '+portName(step.wastePort),'clip-route'),el('span',fmt(step.volumeUl)+' µL × '+step.cycles+' cycle'+(step.cycles===1?'':'s'),'clip-volume'));
      }else button.append(el('span','Pump remains still','clip-route'));
      const state=stable?card.querySelector('.clip-state'):el('div',null,'clip-state');state.textContent=clock(approximateStepTime(step))+' estimated';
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
  }
  function numericField(parent,step,key,label,min=0,max=null,note=''){
    const box=el('div',null,'field'),id='field-'+key,lab=el('label',label),input=el('input');lab.htmlFor=id;input.id=id;input.type='number';input.min=String(min);if(max!==null)input.max=String(max);input.step=key==='pulseVolumeUl'?'1':'any';input.value=step[key]===null?'':step[key]===undefined&&key==='pulseVolumeUl'?1:step[key];input.dataset.edit='';input.addEventListener('change',()=>mutate(()=>{step[key]=input.value===''?null:Number(input.value);}));box.append(lab,input);if(note)box.append(el('small',note));parent.append(box);return box;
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
  function renderInspector(){
    const fields=$('inspector-fields'),readout=$('inspector-readout'),step=project.steps.find(s=>s.id===selectedId);
    if(step&&step===inspectorStep&&step.type===inspectorType){refreshInspectorValues(step);return;}
    inspectorStep=step||null;inspectorType=step?step.type:null;clear(fields);clear(readout);
    if(!step){$('inspector-title').textContent='Select a step';$('step-type-badge').textContent='';fields.append(el('p','Add or select a step in the timeline.','secondary small'));return;}
    $('inspector-title').textContent=stepTitle(step);$('step-type-badge').textContent=step.type==='infuse'?'Infuse':step.type==='wash'?'Wash':'Wait';
    if(step.type==='infuse'){
      const chipPorts=project.ports.filter(port=>port.role==='chip');
      fields.append(el('p','To '+portName(step.chipPort),'step-destination'));
      const primary=el('div',null,'primary-fields');primary.id='infuse-primary-fields';
      portField(primary,step,'sourcePort','Source',['reagent']);
      numericField(primary,step,'volumeUl','Target volume (µL)',0.001);
      numericField(primary,step,'flowUlMin','Average flow rate (µL/min)',1);
      fields.append(primary,el('p','New reagent at the chip inlet; excludes line displacement.','secondary small target-help'));
      const total=Number(step.volumeUl)+Number(step.transitionUl),capacity=project.hardware.usableCapacityUl;
      const sum=el('div',null,'capacity-summary');sum.id='capacity-summary';sum.classList.toggle('over',total>capacity);
      sum.append(el('p',fmt(step.volumeUl)+' µL target + '+fmt(step.transitionUl)+' µL displacement'),el('p','Fill '+fmt(total)+' / '+fmt(capacity)+' µL · No refill within step','small'));
      if(total>capacity){const error=el('p','Capacity exceeded. Reduce target or displacement volume.','small');error.setAttribute('role','alert');sum.append(error);}fields.append(sum);
      const pulsed=isPulsed(step),action=deliveryFor(step);
      const warning=el('div',null,'pulse-warning');warning.id='step-low-flow-warning';warning.hidden=!pulsed;warning.append(el('p',LOW_FLOW_WARNING));if(action&&action.pulse)warning.append(el('p',fmt(action.pulse.pulseVolumeUl)+' µL per pulse · '+fmt(action.pulse.onSeconds)+' s on / '+fmt(action.pulse.offSeconds)+' s off · Ideal timing'));fields.append(warning);
      const details=stepDetails('delivery-details','Delivery details',step),inner=el('div',null,'detail-fields');
      const chipField=portField(inner,step,'chipPort','Chip inlet',['chip']);chipField.id='chip-destination-field';chipField.hidden=chipPorts.length===1&&chipPorts[0].id===step.chipPort;
      numericField(inner,step,'transitionUl','Line displacement (µL)',0,null,'Additional volume before the target dose. Calibrate for the tubing and transition zone.');
      const pulseField=numericField(inner,step,'pulseVolumeUl','Pulse volume (µL)',1,250,'Whole microlitres; delivery portions use 60 µL/min.');pulseField.id='pulse-volume-field';pulseField.hidden=!pulsed;
      numericField(inner,step,'aspirateFlowUlMin','Aspiration / conditioning rate (µL/min)',0.001);
      numericField(inner,step,'conditioningUl','Reagent conditioning volume per cycle (µL)',0);
      numericField(inner,step,'conditioningCycles','Conditioning cycles (0 = off)',0);
      portField(inner,step,'wastePort','Conditioning waste port',['waste']);
      details.append(inner);fields.append(details);
      renderDeliveryPreview(readout,step);
    }else if(step.type==='wash'){
      portField(fields,step,'washPort','Wash source',['wash']);portField(fields,step,'wastePort','Waste port',['waste']);numericField(fields,step,'volumeUl','Wash volume per cycle (µL)',0.001);numericField(fields,step,'cycles','Cycles',1);
      const details=stepDetails('wash-details','Wash details',step),inner=el('div',null,'detail-fields');numericField(inner,step,'flowUlMin','Dispense rate (µL/min)',0.001);numericField(inner,step,'aspirateFlowUlMin','Aspiration rate (µL/min)',0.001);details.append(inner);fields.append(details);
      addReadout(readout,'Total wash volume',fmt(step.volumeUl*step.cycles)+' µL');addReadout(readout,'Estimated time',clock(approximateStepTime(step)));
      readout.append(el('p','Cleans the pump and common path to waste. Does not replace liquid in the chip inlet line.'));
    }else{
      const box=el('div',null,'field'),lab=el('label','Step name'),input=el('input');lab.htmlFor='wait-label';input.id='wait-label';input.value=step.label||'';input.maxLength=120;input.dataset.edit='';input.addEventListener('change',()=>mutate(()=>{step.label=input.value.trim();}));box.append(lab,input);fields.append(box);numericField(fields,step,'durationSec','Wait duration (s)',0.001);addReadout(readout,'Duration',clock(step.durationSec));readout.append(el('p','For reaction time or observation. Does not trigger a camera or external device.'));
    }
  }
  function refreshInspectorValues(step){
    const fields=$('inspector-fields'),readout=$('inspector-readout');
    $('inspector-title').textContent=stepTitle(step);
    $('step-type-badge').textContent=step.type==='infuse'?'Infuse':step.type==='wash'?'Wash':'Wait';
    const roles={sourcePort:['reagent'],chipPort:['chip'],washPort:['wash'],wastePort:['waste']};
    for(const control of fields.querySelectorAll('input,select')){
      if(control.id==='wait-label'){control.value=step.label||'';continue;}
      const key=control.id.slice('field-'.length);
      if(roles[key]){
        for(const option of control.querySelectorAll('option')){
          const port=project.ports.find(item=>item.id===Number(option.value));
          if(port){option.textContent=portName(port.id);option.disabled=!roles[key].includes(port.role)&&step[key]!==port.id;}
        }
        control.value=step[key];
      }else control.value=step[key]===null?'':step[key]===undefined&&key==='pulseVolumeUl'?1:step[key];
    }
    if(step.type==='infuse'){
      fields.querySelector('.step-destination').textContent='To '+portName(step.chipPort);
      const total=Number(step.volumeUl)+Number(step.transitionUl),capacity=project.hardware.usableCapacityUl,sum=$('capacity-summary');
      clear(sum);sum.classList.toggle('over',total>capacity);
      sum.append(el('p',fmt(step.volumeUl)+' µL target + '+fmt(step.transitionUl)+' µL displacement'),el('p','Fill '+fmt(total)+' / '+fmt(capacity)+' µL · No refill within step','small'));
      if(total>capacity){const error=el('p','Capacity exceeded. Reduce target or displacement volume.','small');error.setAttribute('role','alert');sum.append(error);}
      const pulsed=isPulsed(step),action=deliveryFor(step),warning=$('step-low-flow-warning'),chipPorts=project.ports.filter(port=>port.role==='chip');
      clear(warning);warning.hidden=!pulsed;warning.append(el('p',LOW_FLOW_WARNING));
      if(action&&action.pulse)warning.append(el('p',fmt(action.pulse.pulseVolumeUl)+' µL per pulse · '+fmt(action.pulse.onSeconds)+' s on / '+fmt(action.pulse.offSeconds)+' s off · Ideal timing'));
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
        addReadout(readout,'Total wash volume',fmt(step.volumeUl*step.cycles)+' µL');addReadout(readout,'Estimated time',clock(approximateStepTime(step)));
        readout.append(el('p','Cleans the pump and common path to waste. Does not replace liquid in the chip inlet line.'));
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
  function renderOverview(){
    const segments=$('overview-segments'),ruler=$('timeline-ruler');clear(segments);clear(ruler);const compiled=compiledOrNull(),total=compiled?compiled.totalSeconds:0;
    for(let i=0;i<=4;i++)ruler.append(el('span',clock(total*i/4)));
    if(!compiled||total<=0)return;
    const labels=[];
    for(const step of project.steps){
      const seconds=compiled.actions.filter(action=>action.stepId===step.id).reduce((n,action)=>n+action.durationSec,0);
      if(!(seconds>0))continue;
      const segment=el('span',null,'time-segment '+step.type);segment.style.flex=String(seconds)+' 1 0';segment.classList.toggle('selected',step.id===selectedId);segment.setAttribute('aria-hidden','true');segments.append(segment);
      labels.push(stepTitle(step)+': '+clock(seconds));
    }
    segments.setAttribute('aria-label','Estimated step durations. '+labels.join('; '));
  }
  function renderSummary(){
    const target=$('plan-summary');clear(target);const compiled=compiledOrNull();if(!compiled){target.append(el('span','Parameters need attention. Check the protocol.'));return;}
    for(const [label,value] of [['Target volume',fmt(compiled.totalDoseUl)+' µL'],['Line displacement',fmt(compiled.totalTransitionUl)+' µL'],['To waste',fmt(compiled.totalWasteUl)+' µL'],['Estimated time',clock(compiled.totalSeconds)]]){const group=el('span',label);group.append(el('strong',value));target.append(group);}
  }
  function renderValidation(){
    const result=readValidation();$('validation-box').hidden=false;$('validation-box').classList.toggle('has-errors',result.errors.length>0);$('validation-title').textContent=result.errors.length?result.errors.length+' issue'+(result.errors.length===1?'':'s')+' to correct':'Offline protocol check passed';
    const list=$('validation-list');clear(list);const shown=new Set();
    for(const item of [...result.errors,...result.warnings]){
      if(item.code==='LOW_FLOW_PULSED'&&shown.has(item.code))continue;shown.add(item.code);
      const li=el('li',null,result.errors.includes(item)?'error':''),button=el('button',item.message);button.type='button';
      button.addEventListener('click',()=>{if(item.stepId){chooseTab('protocol');selectStep(item.stepId);$('inspector-title').scrollIntoView({block:'nearest',behavior:'auto'});}else if(item.portId){chooseTab('setup');const node=$('port-name-'+item.portId);if(node)node.focus();}});
      li.append(button);list.append(li);
    }
    if(!result.errors.length&&!result.warnings.length)list.append(el('li','Ready for offline simulation.'));return result;
  }

  function addStep(type){mutate(()=>{const first=role=>{const p=project.ports.find(p=>p.role===role);return p?p.id:1;};let step={id:uid(),type};if(type==='infuse')Object.assign(step,{sourcePort:first('reagent'),chipPort:first('chip'),volumeUl:100,transitionUl:20,flowUlMin:10,pulseVolumeUl:1,aspirateFlowUlMin:120,conditioningUl:0,conditioningCycles:0,wastePort:first('waste')});else if(type==='wash')Object.assign(step,{washPort:first('wash'),wastePort:first('waste'),volumeUl:100,cycles:1,flowUlMin:120,aspirateFlowUlMin:120});else Object.assign(step,{durationSec:60,label:'Reaction wait'});const index=project.steps.findIndex(s=>s.id===selectedId);project.steps.splice(index<0?project.steps.length:index+1,0,step);selectedId=step.id;});}
  function moveStep(delta){const index=project.steps.findIndex(s=>s.id===selectedId),other=index+delta;if(index<0||other<0||other>=project.steps.length)return;mutate(()=>{[project.steps[index],project.steps[other]]=[project.steps[other],project.steps[index]];});}
  function download(name,content){const blob=new Blob([content],{type:'application/json;charset=utf-8'}),url=URL.createObjectURL(blob),a=el('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  function filename(base){return String(base||'microwell-workflow').replace(/[<>:"/\\|?*\u0000-\u001f]/g,'_').slice(0,80);}
  function exportProject(){try{download(filename(project.name)+'.json',Core.serialize(project));unsaved=false;showNotice('Protocol exported with port names, roles, and step settings.');}catch(error){showNotice('Could not export the protocol: '+error.message,true);inspected=true;renderValidation();}}
  async function importProject(file){if(!file||locked()||apiBusy)return;if(file.size>2*1024*1024){showNotice('The protocol file exceeds 2 MiB and was not imported.',true);return;}try{const loaded=Core.parse(await file.text());if(locked()||apiBusy){showNotice('A run or diagnostic operation started while the file was being read. The import was not applied; the current protocol is retained.');return;}remember();project=loaded;selectedId=project.steps.length?project.steps[0].id:null;inspected=false;run=null;saveDraft();renderAll();renderRunState();showNotice('Protocol imported. No hardware run was started.');}catch(error){showNotice('Import failed. The previous protocol is retained: '+error.message,true);}finally{$('file-input').value='';}}

  function logEvent(kind,message,extra={}){if(!lastRecord)return;const event=Object.assign({wallTime:new Date().toISOString(),simulationSeconds:run?Number(run.elapsed.toFixed(5)):0,kind,message},extra);lastRecord.events.push(event);const node=el('li'),time=el('time',clock(event.simulationSeconds));node.append(time,document.createTextNode(message));const list=$('log-list');if(lastRecord.events.length===1)clear(list);list.append(node);while(list.children.length>250)list.firstChild.remove();list.scrollTop=list.scrollHeight;}
  async function startSimulation(){
    if(locked()||apiBusy)return;
    if(location.protocol!=='file:'){
      apiBusy=true;renderLocks();
      try{acceptHardwareStatus(await readHardwareSnapshot());if(hardwareActive()){chooseTab('devices');showNotice('The local service has an active hardware run. Complete or stop it before starting simulation.',true);queueHardwarePoll();return;}}
      catch(error){unknownHardwareStatus(error);return;}finally{apiBusy=false;renderLocks();}
    }
    beginSimulation();
  }
  function beginSimulation(){
    if(locked()||apiBusy)return;inspected=true;const result=renderValidation();if(result.errors.length){showNotice('Correct the protocol errors before starting simulation.',true);return;}
    let compiled;try{compiled=Core.compile(project);}catch(error){showNotice(error.message,true);return;}
    if(!compiled.actions.length){showNotice('The protocol has no steps to simulate.',true);return;}
    if(animationId)cancelAnimationFrame(animationId);
    lastRecord={format:'microwell-simulation-log',version:1,softwareVersion:'0.1.2',id:uid(),startedAt:new Date().toISOString(),status:'running',mode:'simulation',projectSnapshot:clone(compiled.projectSnapshot||project),timeBasis:'Modeled action time includes pulse intervals and excludes communication, valve switching, and position confirmation.',warnings:clone(compiled.warnings||[]),deliveryPlans:compiled.actions.filter(action=>action.phase==='delivery'&&action.type==='dispense').map(action=>({stepId:action.stepId,deliveryMode:action.deliveryMode||'continuous',averageFlowUlMin:action.flowUlMin,pulse:action.pulse?clone(action.pulse):null})),events:[]};
    run={compiled,index:0,elapsedAction:0,elapsed:0,piston:0,valve:null,dose:0,completedSteps:[],running:true,paused:false,pauseRequested:false,lastTimestamp:performance.now(),actionStarted:false};monitorMode='simulation';chooseTab('run');
    showNotice('Simulation started. No control commands are sent to physical devices.');logEvent('start','Offline simulation started. Initial pump volume and fluid-path state are modeled.');if(compiled.actions.some(action=>action.deliveryMode==='pulsed'))logEvent('warning',LOW_FLOW_WARNING,{code:'PULSED_LOW_FLOW'});renderLocks();renderClips();renderRunState();animationId=requestAnimationFrame(tick);
  }
  function beginAction(action){run.actionStarted=true;run.actionStartPiston=run.piston;run.actionStartDose=run.dose;if(action.type==='select')run.valve=action.portId;let label=action.label;if(action.deliveryMode==='pulsed')label+=' · Pulsed average '+fmt(action.flowUlMin)+' µL/min; on-rate '+fmt(action.pulse.baseFlowUlMin)+' µL/min; '+fmt(action.pulse.onSeconds)+' s on / '+fmt(action.pulse.offSeconds)+' s off';logEvent('action_start',label,{stepId:action.stepId,actionId:action.id,actionType:action.type,portId:action.portId,portName:portName(action.portId,lastRecord.projectSnapshot),deliveryMode:action.deliveryMode||null,pulse:action.pulse?clone(action.pulse):null});}
  function advanceAction(action,seconds){
    const before=run.elapsedAction;run.elapsedAction+=seconds;run.elapsed+=seconds;
    const progress=Core.deliveryAt(action,run.elapsedAction);
    if(action.type==='aspirate')run.piston=run.actionStartPiston+progress.deliveredUl;
    else if(action.type==='dispense'){run.piston=Math.max(0,run.actionStartPiston-progress.deliveredUl);if(action.phase==='delivery')run.dose=run.actionStartDose+progress.formalDeliveredUl;}
    return before;
  }
  function finishAction(action){
    logEvent('action_complete',action.label+' · Simulation action completed',{stepId:action.stepId,actionId:action.id});
    const next=run.compiled.actions[run.index+1],stepFinished=!next||next.stepId!==action.stepId;
    if(stepFinished&&!run.completedSteps.includes(action.stepId))run.completedSteps.push(action.stepId);
    run.index++;run.elapsedAction=0;run.actionStarted=false;
    if(run.index>=run.compiled.actions.length){run.running=false;lastRecord.status='completed';lastRecord.completedAt=new Date().toISOString();lastRecord.formalVolumeUl=run.dose;logEvent('complete','Offline simulation completed.');renderClips();renderLocks();return;}
    if(stepFinished&&run.pauseRequested){run.running=false;run.paused=true;run.pauseRequested=false;lastRecord.status='paused';logEvent('paused','Simulation paused after the step completed.');renderClips();renderLocks();}
  }
  function tick(timestamp){
    animationId=null;if(!run||!run.running)return;
    let remaining=Math.max(0,(timestamp-run.lastTimestamp)/1000)*Number($('simulation-speed').value);run.lastTimestamp=timestamp;let iterations=0;
    while(run.running&&run.index<run.compiled.actions.length&&iterations++<10000){const action=run.compiled.actions[run.index];if(!run.actionStarted)beginAction(action);const left=Math.max(0,action.durationSec-run.elapsedAction);if(left===0){advanceAction(action,0);finishAction(action);continue;}if(remaining<=0)break;const portion=Math.min(left,remaining);advanceAction(action,portion);remaining-=portion;if(run.elapsedAction>=action.durationSec-1e-9){finishAction(action);}else break;}
    renderRunState();if(run.running)animationId=requestAnimationFrame(tick);
  }
  function renderRunState(){
    if(!run){
      $('run-state').textContent='No simulation started';$('run-current').textContent='Edit a protocol, then select Simulate.';$('run-clock').textContent='00:00';$('run-valve').textContent='Not selected';$('run-piston').textContent='0 µL';$('run-dose').textContent='0 µL';$('run-instant-flow').textContent='0 µL/min';$('run-average-flow').textContent='—';$('playhead').style.left='0%';$('playhead').hidden=true;renderGlobalRunState();return;
    }
    const action=run.compiled.actions[run.index],status=lastRecord.status,source=lastRecord.projectSnapshot;
    const step=action?source.steps.find(item=>item.id===action.stepId):null;
    const progress=action?Core.deliveryAt(action,run.elapsedAction):null;
    let phase=action?(action.type==='select'?'Switching valve':action.type==='aspirate'?'Filling':action.type==='wait'?'Waiting':'Delivering'):'Simulation';
    let detail=step?'Step '+(source.steps.indexOf(step)+1)+' of '+source.steps.length+' · '+(step.type==='infuse'?portName(step.sourcePort,source)+' → '+portName(step.chipPort,source):step.type==='wash'?portName(step.washPort,source)+' → '+portName(step.wastePort,source):step.label||'Wait'):'';
    if(action&&action.phase==='delivery'&&action.type==='dispense'&&run.running){
      detail+=' · '+(progress.deliveredUl<(action.transitionUl||0)?'Line displacement; target volume not yet counted':'New reagent delivery');
      if(action.deliveryMode==='pulsed')phase=progress.on?'Delivering pulse':'Between pulses';
    }
    if(status==='completed'){phase='Simulation completed';detail='All steps completed. Values are theoretical simulation results.';}
    if(status==='interrupted'){phase='Simulation interrupted';detail='The current step was not completed. No automatic resume or catch-up.';}
    if(run.paused){phase='Paused after step';detail='The next step has not started. Resume simulation to continue.';}
    else if(run.pauseRequested)phase+=' · Pause after step requested';
    $('run-state').textContent=phase;$('run-current').textContent=detail;$('run-clock').textContent=clock(run.elapsed);
    $('run-valve').textContent=run.valve===null?'Not selected':portName(run.valve,source);$('run-piston').textContent=fmt(run.piston)+' µL';$('run-dose').textContent=fmt(run.dose)+' µL';$('run-instant-flow').textContent=fmt(run.running&&progress?progress.instantFlowUlMin:0)+' µL/min';
    $('run-average-flow').textContent=step&&step.type==='infuse'?fmt(step.flowUlMin)+' µL/min':'—';
    $('playhead').hidden=false;$('playhead').style.left=Math.max(0,Math.min(100,100*run.elapsed/run.compiled.totalSeconds))+'%';
    document.querySelectorAll('.clip').forEach(node=>{node.classList.toggle('current',Boolean(action&&action.stepId===node.dataset.id&&locked()));node.classList.toggle('completed',run.completedSteps.includes(node.dataset.id));});
    renderGlobalRunState();
  }
  function togglePause(){if(!run)return;if(run.paused){run.paused=false;run.running=true;run.lastTimestamp=performance.now();lastRecord.status='running';logEvent('resume','Simulation resumed at the step boundary.');renderLocks();animationId=requestAnimationFrame(tick);}else if(run.running){run.pauseRequested=!run.pauseRequested;logEvent('pause_request',run.pauseRequested?'Simulation will pause after the current full step completes.':'The pause-after-step request was cancelled.');renderLocks();renderRunState();}}
  function stopSimulation(reason){if(!run||(!run.running&&!run.paused))return;if(animationId)cancelAnimationFrame(animationId);animationId=null;const current=run.compiled.actions[run.index];run.running=false;run.paused=false;run.pauseRequested=false;lastRecord.status='interrupted';lastRecord.interruptedAt=new Date().toISOString();lastRecord.formalVolumeUl=run.dose;lastRecord.interruptedAction=current?clone(current):null;lastRecord.actionElapsedSeconds=run.elapsedAction;logEvent('interrupted',typeof reason==='string'?reason:'Simulation stopped by the user. An unfinished step is not counted as completed.',{stepId:current&&current.stepId});showNotice('Simulation stopped. Starting again creates a new record and begins at the first step.');renderLocks();renderRunState();renderClips();}

  function renderDevices(){
    for(const device of ['pump','valve']){
      const config=project.hardware[device];$(device+'-port').value=config.port||'';$(device+'-address').value=config.address;
      const select=$(device+'-baud');clear(select);for(const value of Core.BAUDRATES){const option=el('option',String(value));option.value=String(value);select.append(option);}select.value=String(config.baudrate||9600);
      const probe=deviceProbe[device];$(device+'-probe-state').textContent=probe&&probe.key===JSON.stringify(config)?probe.label:'Not checked';
    }
    renderBusWarning();
  }
  async function readLocalJson(path,options={}){const controller=typeof AbortController==='function'?new AbortController():null;let timer=null,response;try{if(controller){options=Object.assign({},options,{signal:controller.signal});timer=setTimeout(()=>controller.abort(),8000);}response=await fetch(path,options);const data=await response.json();return {response,data};}catch(cause){const error=new Error(controller&&controller.signal.aborted?'The local service did not respond within 8 seconds. The operation result is unconfirmed.':response?'The local service response could not be parsed.':cause.message||'Could not connect to the local service.');if(response)error.status=response.status;error.endpoint=path;throw error;}finally{if(timer)clearTimeout(timer);}}
  async function getApiInfo(){if(location.protocol==='file:')throw new Error('This is the offline file. Start the local service with the launcher to use device diagnostics and hardware control.');if(apiInfo)return apiInfo;const {response,data:info}=await readLocalJson('/api/info',{cache:'no-store'});if(!response.ok)throw new Error('The local service is not ready.');if(!info||!info.token)throw new Error('The local service did not provide session authentication.');apiInfo=info;return info;}
  async function fetchApi(path,body,acceptRunState=false){const info=await getApiInfo();const {response,data}=await readLocalJson(path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json','X-Microwell-Token':info.token}:{},body:body?JSON.stringify(body):undefined,cache:'no-store'});if(!data||typeof data!=='object')throw new Error('The local service response format is not recognized.');if(!response.ok||(data.error&&!(acceptRunState&&HARDWARE_STATES.includes(data.state)))){const error=new Error(typeof data.error==='string'?data.error:'Diagnostic failed ('+response.status+').');error.responseData=data;error.status=response.status;error.endpoint=path;throw error;}return data;}
  function connectionGuard(device){const config=project.hardware[device];if(!config.port)throw new Error('Enter the '+(device==='pump'?'Pump':'Valve')+' USB serial port.');const mode=document.querySelector('input[name="bus-mode"]:checked');if(!mode)throw new Error('Select the current RS485 wiring arrangement first.');const a=project.hardware.pump,b=project.hardware.valve;const normalize=p=>String(p||'').trim().toLowerCase();const same=normalize(a.port)&&normalize(a.port)===normalize(b.port);if(mode.value==='shared'&&(!same||a.address===b.address||a.baudrate!==b.baudrate))throw new Error('A shared bus requires the same serial port, different device addresses, and the same baud rate. Verify addresses with each device connected separately. This release does not change addresses automatically.');if(mode.value==='isolated'&&same&&a.address===b.address)throw new Error('Both devices use the same serial port and address, which may cause conflicting replies. For a single-device query, clear the disconnected device port; otherwise use separate adapters.');if(!Number.isInteger(config.address)||config.address<1||config.address>247||config.address===127)throw new Error('Enter a device address from 1 to 247, excluding 127. Broadcast addresses are not permitted.');return {device,port:config.port.trim(),address:config.address,baudrate:config.baudrate};}
  async function diagnostic(task){if(apiBusy)return;apiBusy=true;renderLocks();try{await task();}catch(error){$('diagnostic-output').textContent=error.responseData?JSON.stringify(error.responseData,null,2):error.message;showNotice(error.message,true);}finally{apiBusy=false;renderLocks();}}
  async function refreshPorts(){await diagnostic(async()=>{const info=await getApiInfo();const data=await fetchApi('/api/ports');clear($('available-ports'));for(const port of data.ports||[]){const option=el('option',port.description||'');option.value=port.device;$('available-ports').append(option);}$('api-status').textContent='Local service ready · '+(data.ports||[]).length+' serial ports.';$('diagnostic-output').textContent=JSON.stringify(data,null,2);});}
  async function probe(device){
    if(locked()){showNotice('End the current run before using device diagnostics.',true);return;}
    await diagnostic(async()=>{
      const body=connectionGuard(device);let data;
      try{data=await fetchApi('/api/probe',body);}catch(error){deviceProbe[device]={key:JSON.stringify(project.hardware[device]),label:'Read failed'};renderDevices();throw error;}
      deviceProbe[device]={key:JSON.stringify(project.hardware[device]),label:'Read completed'};renderDevices();
      $('api-status').textContent='Read-only query completed. Pumping was not started.';$('diagnostic-output').textContent=JSON.stringify(data,null,2);showNotice((device==='pump'?'Pump':'Valve')+' read-only query completed.');
    });
  }
  async function stopPump(){if(hardwareActive()){await stopHardware();return;}await diagnostic(async()=>{const body=connectionGuard('pump');await getApiInfo();let data;try{data=await fetchApi('/api/stop',{port:body.port,address:body.address,baudrate:body.baudrate},true);}catch(error){const sent=error.responseData&&error.responseData.command_may_have_executed;if(sent===false){error.message='No STOP write was sent. Device status still requires confirmation. '+error.message;}else if(sent!==true&&error.status>=400&&error.status<500){error.message='The service did not accept the stop request. No STOP write was sent; device status still requires confirmation. '+error.message;}else{error.message='STOP acknowledgement is unconfirmed. The device may have received the command; status is unknown and the command was not retried. '+error.message;}manualStopWarning=error.message;renderGlobalRunState();throw error;}$('diagnostic-output').textContent=JSON.stringify(data,null,2);if(HARDWARE_STATES.includes(data.state)){hardwareStopRequested=true;acceptHardwareStatus(data);chooseTab('devices');queueHardwarePoll();showNotice('The service is handling the hardware stop request. Physical stop still requires confirmation.');}else{manualStopWarning=data.physical_stop_confirmed?'':'STOP was processed. Physical stop is unconfirmed; check the devices.';showNotice(data.physical_stop_confirmed?'The service reports physical stop confirmation.':manualStopWarning,!data.physical_stop_confirmed);renderGlobalRunState();}});}

  function renderHardwareState(){
    const data=hardwareStatus;if(!data)return;
    const titles={idle:'No active hardware run',preflight:'Checking devices and initial positions',running:'Hardware run in progress',stopping:'Stop requested · Awaiting service readback',completed:'Completed — position-based estimate',stopped:'Hardware run stopped · No automatic resume',fault:'Hardware run fault',unknown:'Hardware status unknown · Commands not retried'};
    const phases={preflight:'Preflight checks',select:'Switching valve',preparation:'Filling',conditioning:'Reagent conditioning',wash:'Wash to waste',delivery:'Delivering',transition:'Line displacement',formal:'New reagent delivery',wait:'Waiting',pulse_on:'Delivering pulse',pulse_off:'Between pulses',completed:'Completed'};
    const snapshot=data.projectSnapshot&&Array.isArray(data.projectSnapshot.steps)&&Array.isArray(data.projectSnapshot.ports)?data.projectSnapshot:project;
    const step=snapshot.steps.find(item=>item.id===data.stepId);
    $('hardware-run-state').textContent=titles[data.state]||titles.unknown;
    $('hardware-current-route').textContent=step?'Step '+(snapshot.steps.indexOf(step)+1)+' of '+snapshot.steps.length+' · '+(step.type==='infuse'?portName(step.sourcePort,snapshot)+' → '+portName(step.chipPort,snapshot):step.type==='wash'?portName(step.washPort,snapshot)+' → '+portName(step.wastePort,snapshot):step.label||'Wait'):(data.projectSnapshot?snapshot.name:'No active protocol snapshot');
    $('hardware-current-phase').textContent=data.state==='unknown'?'Status unknown':data.state==='stopped'||data.state==='stopping'?'Stop requested':data.state==='fault'?'Fault':phases[data.phase]||'—';
    const total=snapshot.steps.filter(item=>item.type==='infuse').reduce((n,item)=>n+item.volumeUl,0);
    $('hardware-volume').textContent=Number.isFinite(data.formalVolumeUl)?fmt(data.formalVolumeUl)+' / '+fmt(total)+' µL':'—';
    $('hardware-elapsed').textContent=Number.isFinite(data.elapsedSeconds)?clock(data.elapsedSeconds):'—';
    $('hardware-average-flow').textContent=step&&step.type==='infuse'?fmt(step.flowUlMin)+' µL/min':'—';
    $('hardware-displacement').textContent=Number.isFinite(data.displacedVolumeUl)?'Protocol line displacement estimate: '+fmt(data.displacedVolumeUl)+' µL':'';
    const pulsed=snapshot.steps.some(isPulsed);
    const warning=data.warning&&(data.warning!==LOW_FLOW_WARNING||pulsed)?data.warning:'';
    $('hardware-warning').textContent=warning;$('hardware-warning').hidden=!warning;
    $('hardware-error').textContent=data.error?(typeof data.error==='string'?data.error:JSON.stringify(data.error)):'';$('hardware-error').hidden=!data.error;
    const lines=[];
    if(data.projectSnapshot&&data.projectSnapshot.name)lines.push('Protocol (service snapshot): '+data.projectSnapshot.name);
    if(Number.isFinite(data.elapsedSeconds))lines.push('Elapsed hardware time: '+clock(data.elapsedSeconds));
    if(data.action)lines.push('Current action: '+(typeof data.action==='string'?data.action:JSON.stringify(data.action)));
    if(data.phase)lines.push('Current phase: '+(phases[data.phase]||data.phase));
    if(data.valvePort!==undefined&&data.valvePort!==null)lines.push('Valve position readback: '+portName(data.valvePort,snapshot));
    if(Number.isFinite(data.pumpPositionUl))lines.push('Pump position readback: '+fmt(data.pumpPositionUl)+' µL');
    if(Number.isFinite(data.formalVolumeUl))lines.push('New reagent volume (position-derived): '+fmt(data.formalVolumeUl)+' µL');
    if(Number.isFinite(data.displacedVolumeUl))lines.push('Line displacement (position-derived): '+fmt(data.displacedVolumeUl)+' µL');
    if(data.pulseIndex!==undefined&&data.pulseIndex!==null)lines.push('Pulse index (service readback): '+data.pulseIndex);
    if(warning)lines.push('Warning: '+warning);
    if(data.error)lines.push('Error: '+(typeof data.error==='string'?data.error:JSON.stringify(data.error)));
    if(['stopping','stopped','fault','unknown'].includes(data.state)){lines.push('STOP acknowledgement: '+(data.stopAcknowledged?'Received':'Unconfirmed'));lines.push(data.physicalStopConfirmed?'The service reported physical stop confirmation.':'Physical stop unconfirmed. Check the physical device.');}
    if(Array.isArray(data.events)&&data.events.length){lines.push('','Recent events:');for(const event of data.events.slice(-12))lines.push((event.time?String(event.time)+' ':'')+(event.message||event.kind||JSON.stringify(event)));}
    lines.push('','Volumes are position-derived estimates, not flow measurements. Actual average flow requires calibration.');
    $('hardware-run-output').textContent=lines.join('\n');renderLocks();
  }
  function acceptHardwareStatus(data){if(!data||!HARDWARE_STATES.includes(data.state))throw new Error('The hardware run state is not recognized.');if(data.runId&&hardwareStatus&&data.runId!==hardwareStatus.runId)hardwareStopRequested=false;if(hardwareStatus&&hardwareStatus.state==='unknown'&&['preflight','running'].includes(data.state))hardwareStopRequested=false;hardwareStatus=clone(data);if(['preflight','running','stopping'].includes(data.state)){monitorMode='hardware';renderMonitorMode();}if(['preflight','running','stopping'].includes(data.state))hardwareFollow=true;if(hardwareActive()&&run&&(run.running||run.paused))stopSimulation('An active hardware run was detected. Offline simulation was stopped; the two execution modes are mutually exclusive.');if(!hardwareActive()){hardwareFollow=false;if(hardwareTimer)clearTimeout(hardwareTimer);hardwareTimer=null;}renderHardwareState();}
  function unknownHardwareStatus(error){monitorMode='hardware';renderMonitorMode();hardwareStatus=Object.assign({},hardwareStatus||{},{state:'unknown',error:error.message,physicalStopConfirmed:false});hardwareFollow=false;if(hardwareTimer)clearTimeout(hardwareTimer);hardwareTimer=null;renderHardwareState();showNotice('Hardware status is unknown. No command was retried. Read run status; request a stop and check the devices if needed.',true);}
  function cancelHardwarePoll(){hardwareEpoch++;if(hardwareTimer)clearTimeout(hardwareTimer);hardwareTimer=null;}
  async function readHardwareSnapshot(){const {response,data}=await readLocalJson('/api/run-status',{cache:'no-store'});if(!response.ok){const error=new Error(data&&data.error||'Could not read hardware run status.');error.status=response.status;error.responseData=data;throw error;}return data;}
  async function initializeHardwareStatus(){if(location.protocol==='file:')return;hardwareDiscovering=true;$('hardware-run-state').textContent='Checking the local service for an existing hardware run…';renderLocks();try{acceptHardwareStatus(await readHardwareSnapshot());if(hardwareActive()){chooseTab('devices');showNotice('An existing hardware run was found. This page is monitoring its status; no start command was resent.');queueHardwarePoll();}}catch(error){unknownHardwareStatus(error);}finally{hardwareDiscovering=false;renderLocks();}}
  function queueHardwarePoll(){if(!hardwareFollow||!hardwareActive()||hardwareTimer)return;const epoch=hardwareEpoch;hardwareTimer=setTimeout(async()=>{hardwareTimer=null;try{const data=await readHardwareSnapshot();if(epoch!==hardwareEpoch)return;acceptHardwareStatus(data);queueHardwarePoll();}catch(error){if(epoch===hardwareEpoch)unknownHardwareStatus(error);}},500);}
  async function startHardware(){
    if(location.protocol==='file:'){showNotice('Open Start_Microwell.cmd to start a hardware run.',true);return;}
    if(locked()||apiBusy)return;inspected=true;if(renderValidation().errors.length){showNotice('Correct the protocol errors before starting hardware.',true);return;}
    const acknowledgements={routing:$('ack-routing').checked,primed:$('ack-primed').checked,pulsed:$('ack-pulsed').checked};if(!Object.values(acknowledgements).every(Boolean)){showNotice('Confirm all three checklist items before starting hardware.',true);return;}
    let dispatched=false;apiBusy=true;renderLocks();
    try{connectionGuard('pump');connectionGuard('valve');await getApiInfo();cancelHardwarePoll();hardwareStarting=true;hardwareStopRequested=false;for(const id of ['routing','primed','pulsed'])$('ack-'+id).checked=false;renderLocks();monitorMode='hardware';chooseTab('run');dispatched=true;const data=await fetchApi('/api/run',{project:clone(project),acknowledgements},true);hardwareStarting=false;hardwareFollow=true;acceptHardwareStatus(data);showNotice('Hardware run submitted. Progress uses service readback; low-flow average delivery still requires calibration.');queueHardwarePoll();}
    catch(error){hardwareStarting=false;if(dispatched&&(error.status===409||!(error.status>=400&&error.status<500))){unknownHardwareStatus(error);}else{$('hardware-run-state').textContent='The hardware run was not started.';$('hardware-run-output').textContent=error.responseData?JSON.stringify(error.responseData,null,2):error.message;showNotice(error.message,true);}}
    finally{apiBusy=false;renderLocks();}
  }
  async function refreshHardware(){if(location.protocol==='file:'){showNotice('Open Start_Microwell.cmd to read hardware status.',true);return;}if(apiBusy||hardwareDiscovering)return;cancelHardwarePoll();apiBusy=true;renderLocks();try{acceptHardwareStatus(await readHardwareSnapshot());showNotice(hardwareActive()?'Hardware run status refreshed; monitoring resumed without resending the start command.':'Hardware run status refreshed.');queueHardwarePoll();}catch(error){unknownHardwareStatus(error);}finally{apiBusy=false;renderLocks();}}
  async function stopHardware(){if(apiBusy||!hardwareActive()||hardwareStopRequested)return;cancelHardwarePoll();hardwareStopRequested=true;apiBusy=true;renderLocks();try{hardwareFollow=true;acceptHardwareStatus(await fetchApi('/api/run-stop',{},true));showNotice('Stop requested. A STOP acknowledgement does not confirm physical stopping.');queueHardwarePoll();}catch(error){unknownHardwareStatus(error);}finally{apiBusy=false;renderLocks();}}

  document.querySelectorAll('[data-tab]').forEach(button=>button.addEventListener('click',()=>chooseTab(button.dataset.tab)));
  $('review-run').addEventListener('click',openReview);
  $('review-back').addEventListener('click',()=>chooseTab('protocol'));
  $('review-setup').addEventListener('click',()=>chooseTab('setup'));
  $('view-active-run').addEventListener('click',()=>{const simActive=Boolean(run&&(run.running||run.paused));monitorMode=hardwareActive()||(!simActive&&(hardwareStatus||manualStopWarning))?'hardware':'simulation';chooseTab('run');});
  $('show-simulation').addEventListener('click',()=>{monitorMode='simulation';renderMonitorMode();});
  $('show-hardware').addEventListener('click',()=>{monitorMode='hardware';renderMonitorMode();});
  document.querySelectorAll('input[name="bus-mode"]').forEach(input=>input.addEventListener('change',renderBusWarning));
  $('project-name').addEventListener('change',event=>mutate(()=>{project.name=event.target.value.trim();}));
  $('usable-capacity').addEventListener('change',event=>mutate(()=>{project.hardware.usableCapacityUl=event.target.value===''?null:Number(event.target.value);}));
  $('new-project').addEventListener('click',()=>{if(locked())return;const old=clone(project);mutate(()=>{project=Core.defaultProject();project.name='New Microwell protocol';project.ports=old.ports;project.hardware=old.hardware;project.steps=[];selectedId=null;run=null;});renderRunState();showNotice('Created an empty protocol and retained the port settings. Use Undo to return.');});
  $('save-project').addEventListener('click',exportProject);$('open-project').addEventListener('click',()=>$('file-input').click());$('file-input').addEventListener('change',event=>importProject(event.target.files[0]));
  $('add-infuse').addEventListener('click',()=>addStep('infuse'));$('add-wash').addEventListener('click',()=>addStep('wash'));$('add-wait').addEventListener('click',()=>addStep('wait'));
  $('move-before').addEventListener('click',()=>moveStep(-1));$('move-after').addEventListener('click',()=>moveStep(1));
  $('duplicate-step').addEventListener('click',()=>{const index=project.steps.findIndex(s=>s.id===selectedId);if(index<0)return;mutate(()=>{const copy=clone(project.steps[index]);copy.id=uid();project.steps.splice(index+1,0,copy);selectedId=copy.id;});});
  $('delete-step').addEventListener('click',()=>{const index=project.steps.findIndex(s=>s.id===selectedId);if(index<0)return;mutate(()=>{project.steps.splice(index,1);selectedId=project.steps[Math.min(index,project.steps.length-1)]?.id||null;});});
  function undo(){if(locked()||apiBusy||!undoStack.length)return;redoStack.push(JSON.stringify(project));project=JSON.parse(undoStack.pop());run=null;if(!project.steps.some(s=>s.id===selectedId))selectedId=project.steps[0]?.id||null;saveDraft();renderAll();renderRunState();}
  function redo(){if(locked()||apiBusy||!redoStack.length)return;undoStack.push(JSON.stringify(project));project=JSON.parse(redoStack.pop());run=null;if(!project.steps.some(s=>s.id===selectedId))selectedId=project.steps[0]?.id||null;saveDraft();renderAll();renderRunState();}
  $('undo').addEventListener('click',undo);$('redo').addEventListener('click',redo);
  $('validate-plan').addEventListener('click',()=>{inspected=true;renderValidation();});$('run-simulation').addEventListener('click',startSimulation);$('pause-simulation').addEventListener('click',togglePause);$('stop-simulation').addEventListener('click',stopSimulation);
  $('export-log').addEventListener('click',()=>{if(lastRecord)download('microwell-simulation-'+lastRecord.id+'.json',JSON.stringify(lastRecord,null,2));});
  for(const device of ['pump','valve'])for(const key of ['port','address','baud'])$(device+'-'+key).addEventListener('change',event=>mutate(()=>{project.hardware[device][key==='baud'?'baudrate':key]=key==='port'?event.target.value.trim():Number(event.target.value);}));
  $('refresh-ports').addEventListener('click',refreshPorts);$('probe-pump').addEventListener('click',()=>probe('pump'));$('probe-valve').addEventListener('click',()=>probe('valve'));$('stop-pump').addEventListener('click',stopPump);
  $('run-hardware').addEventListener('click',startHardware);$('stop-hardware').addEventListener('click',stopHardware);$('refresh-hardware').addEventListener('click',refreshHardware);$('export-hardware-log').addEventListener('click',()=>{if(hardwareStatus)download('microwell-hardware-'+filename(hardwareStatus.runId||'status')+'.json',JSON.stringify({format:'microwell-hardware-log',softwareVersion:'0.1.2',exportedAt:new Date().toISOString(),status:hardwareStatus},null,2));});
  document.addEventListener('keydown',event=>{if(event.target.matches('input,textarea,select'))return;if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='z'){event.preventDefault();if(event.shiftKey)redo();else undo();}else if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){event.preventDefault();exportProject();}});
  window.addEventListener('beforeunload',event=>{if(locked()||unsaved){event.preventDefault();event.returnValue='';}});
  renderAll();renderRunState();
  if(location.protocol==='file:')$('hardware-current-route').textContent='Open Start_Microwell.cmd for device access. This file supports offline planning and simulation.';
  const ready=initializeHardwareStatus();
  // Small read-only test surface: helps verify that names stay tied to IDs.
  window.MicrowellUI={whenReady:()=>ready,getProject:()=>clone(project),getRunRecord:()=>lastRecord?clone(lastRecord):null,getHardwareStatus:()=>hardwareStatus?clone(hardwareStatus):null,getState:()=>({selectedId,activeTab,locked:locked(),running:Boolean(run&&run.running),paused:Boolean(run&&run.paused),hardwareActive:hardwareActive(),hardwareDiscovering})};
})();
