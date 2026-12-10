/* Microwell Flow UI. Simulation never calls serial-control endpoints. */
(function () {
  'use strict';
  const Core = window.MicrowellCore;
  const $ = id => document.getElementById(id);
  const STORAGE_KEY = 'microwell-flow-project-v1';
  const LOW_FLOW_WARNING = '低於 60 µL/min 時採反覆啟停取得平均流量，瞬時流量不連續且可能不穩定。';
  const ROLES = {reagent:'樣品／試劑',wash:'洗液',chip:'晶片入口',waste:'廢液',unused:'未使用'};
  const clone = value => JSON.parse(JSON.stringify(value));
  const uid = () => window.crypto && crypto.randomUUID ? crypto.randomUUID() : 'step-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const fmt = value => Number.isFinite(value) ? Number(value.toFixed(3)).toLocaleString('zh-TW',{maximumFractionDigits:3}) : '待填';
  const clock = seconds => {if(!Number.isFinite(seconds)||seconds<0)return '待填';const n=Math.floor(seconds),h=Math.floor(n/3600),m=Math.floor(n%3600/60),s=n%60;return (h?String(h).padStart(2,'0')+':':'')+String(m).padStart(2,'0')+':'+String(s).padStart(2,'0');};
  const el = (tag,text,className) => {const node=document.createElement(tag);if(text!==undefined&&text!==null)node.textContent=text;if(className)node.className=className;return node;};
  let project, selectedId=null, undoStack=[], redoStack=[], inspected=false, run=null, lastRecord=null, animationId=null, draggedId=null;
  let apiInfo=null, apiBusy=false, activeTab='workflow', unsaved=false;
  let hardwareStatus=null,hardwareTimer=null,hardwareStarting=false,hardwareDiscovering=false,hardwareStopRequested=false,hardwareFollow=false,hardwareEpoch=0;
  const HARDWARE_STATES=['idle','preflight','running','stopping','completed','stopped','fault'];
  if(!Core){$('notice').hidden=false;$('notice').textContent='缺少 core.js。請保留完整程式資料夾，再開啟 index.html。';$('notice').classList.add('error');return;}
  project=Core.defaultProject();
  try{const saved=localStorage.getItem(STORAGE_KEY);if(saved){project=Core.parse(saved);$('save-status').textContent='已還原此瀏覽器的上次草稿。';}}catch(error){$('save-status').textContent='未還原草稿：'+error.message;$('save-status').classList.add('error');}
  selectedId=project.steps.length?project.steps[0].id:null;

  function hardwareActive(){return hardwareStarting||Boolean(hardwareStatus&&['preflight','running','stopping','unknown'].includes(hardwareStatus.state));}
  function locked(){return Boolean(run&&(run.running||run.paused))||hardwareActive()||hardwareDiscovering;}
  function portName(id,source=project){const p=source.ports.find(port=>port.id===Number(id));return '孔 '+id+'｜'+(p&&p.name?p.name:'未命名');}
  function stepTitle(step,source=project){if(step.type==='infuse')return portName(step.sourcePort,source);if(step.type==='wash')return 'Wash · '+portName(step.washPort,source);return step.label||'等待';}
  function showNotice(message,error=false){$('notice').textContent=message;$('notice').classList.toggle('error',error);$('notice').hidden=!message;}
  function saveDraft(){
    if(readValidation().errors.length){unsaved=true;$('save-status').textContent='目前有缺漏或衝突，尚未更新本機草稿；上次有效草稿仍保留。';$('save-status').classList.add('error');return;}
    try{localStorage.setItem(STORAGE_KEY,JSON.stringify(project));unsaved=false;$('save-status').textContent='草稿已保留於此瀏覽器 · '+new Date().toLocaleTimeString('zh-TW');$('save-status').classList.remove('error');}catch(error){unsaved=true;$('save-status').textContent='瀏覽器無法儲存草稿，請使用「匯出流程」備份。';$('save-status').classList.add('error');}
  }
  function remember(){undoStack.push(JSON.stringify(project));if(undoStack.length>80)undoStack.shift();redoStack=[];}
  function mutate(fn){if(locked()||apiBusy){showNotice('執行或診斷期間，流程與孔位保持鎖定。');return;}remember();fn();run=null;inspected=false;saveDraft();renderAll();renderRunState();}
  function selectStep(id){selectedId=id;renderClips();renderInspector();renderOverview();renderLocks();}
  function chooseTab(name){activeTab=name;for(const button of document.querySelectorAll('[data-tab]')){const active=button.dataset.tab===name;button.classList.toggle('active',active);if(active)button.setAttribute('aria-current','page');else button.removeAttribute('aria-current');}for(const tab of ['workflow','ports','devices'])$(tab+'-panel').hidden=tab!==name;}
  function readValidation(){try{return Core.validate(project);}catch(error){return {errors:[{code:'INVALID',message:error.message}],warnings:[]};}}
  function compiledOrNull(){try{return Core.compile(project);}catch(error){return null;}}
  function isPulsed(step){return step.type==='infuse'&&Number(step.flowUlMin)>0&&Number(step.flowUlMin)<60;}
  function deliveryFor(step){try{return Core.compile(Object.assign({},project,{steps:[step]})).actions.find(action=>action.type==='dispense'&&action.phase==='delivery')||null;}catch(error){return null;}}
  function clear(node){node.replaceChildren();}
  function addReadout(parent,label,value){const row=el('div',null,'readout');row.append(el('span',label),el('strong',value));parent.append(row);}

  function renderAll(){
    $('project-name').value=project.name;
    $('usable-capacity').value=project.hardware.usableCapacityUl===null?'':project.hardware.usableCapacityUl;
    renderPorts();renderClips();renderInspector();renderOverview();renderSummary();renderDevices();renderLocks();
    if(inspected)renderValidation();else $('validation-box').hidden=true;
  }
  function renderLocks(){
    const busy=locked(),editingLocked=busy||apiBusy;document.querySelectorAll('[data-edit]').forEach(node=>{node.disabled=editingLocked;});
    $('undo').disabled=editingLocked||!undoStack.length;$('redo').disabled=editingLocked||!redoStack.length;
    const index=project.steps.findIndex(s=>s.id===selectedId);
    $('move-before').disabled=editingLocked||index<=0;$('move-after').disabled=editingLocked||index<0||index>=project.steps.length-1;
    $('duplicate-step').disabled=editingLocked||index<0;$('delete-step').disabled=editingLocked||index<0;
    $('open-project').disabled=editingLocked;$('file-input').disabled=editingLocked;
    $('run-simulation').disabled=editingLocked;
    $('pause-simulation').disabled=!run||(!run.running&&!run.paused);
    $('pause-simulation').textContent=run&&run.paused?'繼續模擬':run&&run.pauseRequested?'已排定步間暫停':'步間暫停';
    $('stop-simulation').disabled=!run||(!run.running&&!run.paused);
    $('export-log').disabled=!lastRecord;
    $('probe-pump').disabled=apiBusy||busy;$('probe-valve').disabled=apiBusy||busy;$('refresh-ports').disabled=apiBusy||hardwareActive();
    $('stop-pump').disabled=apiBusy||hardwareActive();
    $('run-hardware').disabled=editingLocked;
    $('stop-hardware').disabled=apiBusy||!hardwareActive()||hardwareStopRequested;
    $('refresh-hardware').disabled=apiBusy||hardwareDiscovering;
    $('export-hardware-log').disabled=!hardwareStatus||hardwareStatus.state==='idle';
    for(const id of ['routing','primed','pulsed'])$('ack-'+id).disabled=editingLocked;
    for(const device of ['pump','valve'])for(const field of ['port','address','baud'])$(device+'-'+field).disabled=busy||apiBusy;
    document.querySelectorAll('input[name="bus-mode"]').forEach(n=>n.disabled=editingLocked);
    document.querySelectorAll('.clip').forEach(node=>{node.draggable=!editingLocked;});
  }
  function renderPorts(){
    const grid=$('port-grid');clear(grid);
    for(const port of project.ports){
      const card=el('section',null,'port-card');
      const head=el('div',null,'port-heading');head.append(el('span',String(port.id),'port-number'),el('h3','實體孔 '+port.id));card.append(head);
      const nameId='port-name-'+port.id,label=el('label','樣品／用途名稱');label.htmlFor=nameId;
      const input=el('input');input.id=nameId;input.value=port.name;input.maxLength=Core.LIMITS.name;input.autocomplete='off';input.dataset.edit='';input.addEventListener('change',()=>mutate(()=>{port.name=input.value.trim();}));
      const roleId='port-role-'+port.id,roleLabel=el('label','流路用途');roleLabel.htmlFor=roleId;const select=el('select');select.id=roleId;select.dataset.edit='';for(const [value,text] of Object.entries(ROLES)){const option=el('option',text);option.value=value;select.append(option);}select.value=port.role;select.addEventListener('change',()=>mutate(()=>{port.role=select.value;}));
      const count=project.steps.filter(s=>['sourcePort','chipPort','washPort','wastePort'].some(key=>s[key]===port.id)).length;
      card.append(label,input,roleLabel,select,el('p',count?'被 '+count+' 個片段引用':'尚未被片段引用','used-by'));grid.append(card);
    }
  }
  function approximateStepTime(step){if(step.type==='wait')return step.durationSec;let value=0;if(step.type==='infuse'){value=(step.volumeUl+step.transitionUl)/step.flowUlMin*60+(step.volumeUl+step.transitionUl)/step.aspirateFlowUlMin*60;value+=(step.conditioningUl||0)*(step.conditioningCycles||0)/step.aspirateFlowUlMin*120;}else value=step.cycles*step.volumeUl*(1/step.flowUlMin+1/step.aspirateFlowUlMin)*60;return value;}
  function renderClips(){
    const target=$('clips');clear(target);
    if(!project.steps.length){target.append(el('p','按「＋ 注入」、「＋ Wash」或「＋ 等待」建立流程。','empty-state'));return;}
    project.steps.forEach((step,index)=>{
      const card=el('article',null,'clip');card.setAttribute('role','listitem');card.dataset.id=step.id;card.classList.toggle('selected',step.id===selectedId);card.draggable=!locked();
      if(run){card.classList.toggle('current',run.compiled.actions[run.index]&&run.compiled.actions[run.index].stepId===step.id&&locked());card.classList.toggle('completed',run.completedSteps.includes(step.id));}
      const button=el('button',null,'clip-select');button.type='button';button.setAttribute('aria-pressed',String(step.id===selectedId));button.addEventListener('click',()=>selectStep(step.id));
      const order=el('span',null,'clip-order');order.append(el('span',String(index+1).padStart(2,'0')+' · '+(step.type==='infuse'?'注入':step.type==='wash'?'Wash':'等待')),el('span','⋮⋮'));button.append(order,el('h3',stepTitle(step)));
      if(step.type==='infuse'){
        button.append(el('span','→ '+portName(step.chipPort),'clip-route'));
        const values=el('span',null,'clip-volume');values.append(el('span','置換 '+fmt(step.transitionUl)+' µL'),el('span','正式 '+fmt(step.volumeUl)+' µL'));button.append(values);
        const pulsed=isPulsed(step),bar=el('span',null,'clip-bar');bar.classList.toggle('pulsed',pulsed);const total=Number(step.volumeUl)+Number(step.transitionUl);const left=el('span',null,'transition'),right=el('span',null,'delivery');const portion=total>0?Math.max(0,Math.min(100,100*step.transitionUl/total)):0;left.style.width=portion+'%';right.style.width=(100-portion)+'%';bar.append(left,right);button.append(bar,el('span',(pulsed?'脈衝平均流率':'連續流率')+' · '+fmt(step.flowUlMin)+' µL/min','clip-time'));
        if(pulsed)button.append(el('span','排液時 60 µL/min · 每脈衝 '+fmt(step.pulseVolumeUl??1)+' µL','clip-time'),el('span','低於 60 µL/min，流量可能不穩定','clip-warning'));
      }else if(step.type==='wash'){button.append(el('span','→ '+portName(step.wastePort),'clip-route'),el('span',fmt(step.volumeUl)+' µL × '+step.cycles+' 次','clip-volume'),el('span','清洗幫浦與所選通路','clip-time'));}
      else{button.append(el('span',clock(step.durationSec),'clip-volume'),el('span','此步驟不移動幫浦','clip-time'));}
      card.append(button,el('div','理論 '+clock(approximateStepTime(step))+' · 含備液，不含切閥','clip-state'));
      card.addEventListener('dragstart',event=>{if(locked()){event.preventDefault();return;}draggedId=step.id;event.dataTransfer.setData('text/plain',step.id);event.dataTransfer.effectAllowed='move';card.classList.add('dragging');});
      card.addEventListener('dragend',()=>{draggedId=null;document.querySelectorAll('.clip').forEach(n=>n.classList.remove('dragging','drop-target'));});
      card.addEventListener('dragover',event=>{if(!locked()&&draggedId&&draggedId!==step.id){event.preventDefault();event.dataTransfer.dropEffect='move';card.classList.add('drop-target');}});
      card.addEventListener('dragleave',()=>card.classList.remove('drop-target'));
      card.addEventListener('drop',event=>{event.preventDefault();card.classList.remove('drop-target');if(locked()||!draggedId||draggedId===step.id)return;const from=project.steps.findIndex(s=>s.id===draggedId),to=project.steps.findIndex(s=>s.id===step.id);if(from<0||to<0)return;mutate(()=>{const [moved]=project.steps.splice(from,1);project.steps.splice(to,0,moved);selectedId=moved.id;});draggedId=null;});
      target.append(card);
    });
  }
  function numericField(parent,step,key,label,min=0,max=null,note=''){
    const box=el('div',null,'field'),id='field-'+key,lab=el('label',label),input=el('input');lab.htmlFor=id;input.id=id;input.type='number';input.min=String(min);if(max!==null)input.max=String(max);input.step=key==='pulseVolumeUl'?'1':'any';input.value=step[key]===null?'':step[key]===undefined&&key==='pulseVolumeUl'?1:step[key];input.dataset.edit='';input.addEventListener('change',()=>mutate(()=>{step[key]=input.value===''?null:Number(input.value);}));box.append(lab,input);if(note)box.append(el('small',note));parent.append(box);
  }
  function portField(parent,step,key,label,roles){
    const box=el('div',null,'field'),id='field-'+key,lab=el('label',label),select=el('select');lab.htmlFor=id;select.id=id;select.dataset.edit='';
    for(const port of project.ports){const option=el('option',portName(port.id)+' · '+ROLES[port.role]);option.value=port.id;option.disabled=!roles.includes(port.role)&&step[key]!==port.id;select.append(option);}select.value=step[key];select.addEventListener('change',()=>mutate(()=>{step[key]=Number(select.value);}));box.append(lab,select);parent.append(box);
  }
  function renderInspector(){
    const fields=$('inspector-fields'),readout=$('inspector-readout');clear(fields);clear(readout);const step=project.steps.find(s=>s.id===selectedId);
    if(!step){$('inspector-title').textContent='選取一個片段';$('step-type-badge').textContent='';fields.append(el('p','可從左側新增或選取片段。','secondary small'));return;}
    $('inspector-title').textContent=stepTitle(step);$('step-type-badge').textContent=step.type==='infuse'?'注入':step.type==='wash'?'Wash':'等待';
    if(step.type==='infuse'){
      portField(fields,step,'sourcePort','來源樣品孔',['reagent']);portField(fields,step,'chipPort','晶片入口孔',['chip']);
      numericField(fields,step,'volumeUl','正式新試劑量（µL）',0.001,null,'以晶片入口收到的新試劑量計算。');
      numericField(fields,step,'transitionUl','前段置換量（µL）',0,null,'另計用量；管路與混合過渡量待校正。');
      const pulsed=isPulsed(step);
      numericField(fields,step,'flowUlMin','目標平均流率（µL/min）',1,null,'低於 60：脈衝平均；60 以上：連續排液。實機流率需通過設備檢查。');
      if(pulsed){numericField(fields,step,'pulseVolumeUl','每脈衝排液量（µL）',1,250,'預設 1 µL，可填整數；脈衝期間以 60 µL/min 排液。');fields.append(el('p',LOW_FLOW_WARNING,'pulse-warning'));}
      const details=el('details');details.append(el('summary','備液與新試劑調理'));const inner=el('div',null,'detail-fields');numericField(inner,step,'aspirateFlowUlMin','備液／調理流率（µL/min）',0.001);numericField(inner,step,'conditioningUl','新試劑調理量／次（µL）',0);numericField(inner,step,'conditioningCycles','調理次數（0 = 略過）',0);portField(inner,step,'wastePort','調理排液孔',['waste']);details.append(inner);fields.append(details);
      const total=Number(step.volumeUl)+Number(step.transitionUl);addReadout(readout,'本段排液總量',fmt(total)+' µL');addReadout(readout,pulsed?'排液與間歇理論時間':'連續排液理論時間',clock(total/step.flowUlMin*60));addReadout(readout,'含備液理論時間',clock(approximateStepTime(step)));const track=el('div',null,'capacity-track'),fill=el('div');fill.style.width=Math.min(100,Math.max(0,total/project.hardware.usableCapacityUl*100))+'%';fill.classList.toggle('over',total>project.hardware.usableCapacityUl);track.append(fill);readout.append(track,el('p',fmt(total)+'／'+fmt(project.hardware.usableCapacityUl)+' µL 可用容量；本段內不補液，不足時阻擋，無自動拆段。'));
      renderDeliveryPreview(readout,step);
    }else if(step.type==='wash'){
      portField(fields,step,'washPort','洗液來源孔',['wash']);portField(fields,step,'wastePort','廢液孔',['waste']);numericField(fields,step,'volumeUl','每次清洗量（µL）',0.001);numericField(fields,step,'cycles','清洗次數',1);numericField(fields,step,'flowUlMin','排液流率（µL/min）',0.001);numericField(fields,step,'aspirateFlowUlMin','吸液流率（µL/min）',0.001);addReadout(readout,'本段清洗用量',fmt(step.volumeUl*step.cycles)+' µL');addReadout(readout,'理論清洗時間',clock(approximateStepTime(step)));readout.append(el('p','此 Wash 只走洗液 → 幫浦／閥公共通路 → 廢液；不代表晶片入口管已換液。'));
    }else{
      const box=el('div',null,'field'),lab=el('label','步驟名稱'),input=el('input');lab.htmlFor='wait-label';input.id='wait-label';input.value=step.label||'';input.maxLength=120;input.dataset.edit='';input.addEventListener('change',()=>mutate(()=>{step.label=input.value.trim();}));box.append(lab,input);fields.append(box);numericField(fields,step,'durationSec','等待時間（秒）',0.001);addReadout(readout,'等待時間',clock(step.durationSec));readout.append(el('p','用於反應或人工觀察；不自動觸發相機或外部設備。'));
    }
  }
  function renderDeliveryPreview(parent,step){
    const action=deliveryFor(step);if(!action)return;
    const details=el('details',null,'delivery-preview');details.id='delivery-preview';details.append(el('summary','排液與通訊排程示意'));
    const list=el('ol');list.append(el('li','步驟開始：選來源孔 → 備液 → 選晶片孔；每項等待設備回覆及到位。'));
    if(action.deliveryMode==='pulsed'&&action.pulse){const pulse=action.pulse;
      addReadout(details,'模式','脈衝平均流量');addReadout(details,'排液時流率',fmt(pulse.baseFlowUlMin)+' µL/min');addReadout(details,'每週期理論時間',fmt(pulse.cycleSeconds)+' 秒');addReadout(details,'排液／間歇',fmt(pulse.onSeconds)+'／'+fmt(pulse.offSeconds)+' 秒');
      list.append(el('li','每週期：定量排液 '+fmt(pulse.pulseVolumeUl)+' µL → 回讀位置確認 → 間歇；共 '+pulse.count+' 個脈衝。'));
      list.append(el('li','末次排液 '+fmt(pulse.lastVolumeUl)+' µL，理論排液 '+fmt(pulse.lastOnSeconds)+' 秒，末次間歇 '+fmt(pulse.lastOffSeconds)+' 秒。'));
      details.append(el('p','排液為有限量目標移動，到量後等待；不對每個脈衝反覆發送 STOP。最後保留間歇，完整片段平均量以全段時間計。'));
      if(!Number.isInteger(pulse.lastVolumeUl))details.append(el('p','末次脈衝含小數 µL：可做離線模擬，實機整數定量檢查會阻擋，不自動四捨五入。','pulse-warning'));
    }else{addReadout(details,'模式','連續排液');list.append(el('li','以 '+fmt(action.flowUlMin)+' µL/min 排液 '+fmt(action.volumeUl)+' µL；前段置換與正式量共用此行程。'));}
    list.append(el('li','全段完成後才允許下一步補液、切換試劑或步間暫停。'));details.append(list,el('p','這是邏輯排程示意。通訊、加減速及到位等待會增加時間；實際平均流量需由收集體積與經過時間校正。'));parent.append(details);
  }
  function renderOverview(){
    const segments=$('overview-segments'),ruler=$('timeline-ruler');clear(segments);clear(ruler);const compiled=compiledOrNull();const total=compiled?compiled.totalSeconds:0;
    for(let i=0;i<=4;i++)ruler.append(el('span',clock(total*i/4)));
    if(!compiled||total<=0)return;
    for(const action of compiled.actions){if(!(action.durationSec>0))continue;
      const pulsed=action.deliveryMode==='pulsed';const parts=pulsed?[{volume:action.volumeUl,kind:'delivery',label:'脈衝排液（含前段置換與間歇）'}]:action.phase==='delivery'&&action.type==='dispense'?[{volume:action.transitionUl||0,kind:'transition',label:'前段置換'},{volume:action.formalVolumeUl||0,kind:'delivery',label:'正式注入'}]:[{volume:action.volumeUl,kind:action.phase==='conditioning'?'wash':action.phase==='delivery'?'delivery':action.phase,label:action.label}];
      for(const part of parts){let seconds=action.durationSec;if(parts.length===2)seconds=action.volumeUl>0?action.durationSec*part.volume/action.volumeUl:0;if(seconds<=0)continue;const button=el('button',null,part.kind);button.classList.toggle('pulsed',pulsed);button.type='button';button.style.width=(100*seconds/total)+'%';button.title=action.label+' · '+part.label+' · '+clock(seconds);button.setAttribute('aria-label',button.title);button.classList.toggle('selected',action.stepId===selectedId);button.addEventListener('click',()=>selectStep(action.stepId));segments.append(button);}
    }
  }
  function renderSummary(){const target=$('plan-summary');clear(target);const compiled=compiledOrNull();if(!compiled){target.append(el('span','參數有缺漏或衝突，請檢查流程。'));return;}for(const [label,value] of [['正式新試劑',fmt(compiled.totalDoseUl)+' µL'],['前段置換',fmt(compiled.totalTransitionUl)+' µL'],['排往廢液',fmt(compiled.totalWasteUl)+' µL'],['理論總時間',clock(compiled.totalSeconds)]]){const group=el('span',label);group.append(el('strong',value));target.append(group);}}
  function renderValidation(){const result=readValidation();$('validation-box').hidden=false;$('validation-box').classList.toggle('has-errors',result.errors.length>0);$('validation-title').textContent=result.errors.length?'有 '+result.errors.length+' 項需要修正':'離線流程檢查通過';const list=$('validation-list');clear(list);for(const item of [...result.errors,...result.warnings]){const li=el('li',null,result.errors.includes(item)?'error':'');const button=el('button',item.message);button.type='button';button.addEventListener('click',()=>{if(item.stepId){chooseTab('workflow');selectStep(item.stepId);$('inspector-title').scrollIntoView({block:'nearest',behavior:'auto'});}else if(item.portId){chooseTab('ports');const node=$('port-name-'+item.portId);if(node)node.focus();}});li.append(button);list.append(li);}if(!result.errors.length&&!result.warnings.length)list.append(el('li','可以開始離線模擬。'));return result;}

  function addStep(type){mutate(()=>{const first=role=>{const p=project.ports.find(p=>p.role===role);return p?p.id:1;};let step={id:uid(),type};if(type==='infuse')Object.assign(step,{sourcePort:first('reagent'),chipPort:first('chip'),volumeUl:100,transitionUl:20,flowUlMin:10,pulseVolumeUl:1,aspirateFlowUlMin:120,conditioningUl:0,conditioningCycles:0,wastePort:first('waste')});else if(type==='wash')Object.assign(step,{washPort:first('wash'),wastePort:first('waste'),volumeUl:100,cycles:1,flowUlMin:120,aspirateFlowUlMin:120});else Object.assign(step,{durationSec:60,label:'反應等待'});const index=project.steps.findIndex(s=>s.id===selectedId);project.steps.splice(index<0?project.steps.length:index+1,0,step);selectedId=step.id;});}
  function moveStep(delta){const index=project.steps.findIndex(s=>s.id===selectedId),other=index+delta;if(index<0||other<0||other>=project.steps.length)return;mutate(()=>{[project.steps[index],project.steps[other]]=[project.steps[other],project.steps[index]];});}
  function download(name,content){const blob=new Blob([content],{type:'application/json;charset=utf-8'}),url=URL.createObjectURL(blob),a=el('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  function filename(base){return String(base||'microwell-workflow').replace(/[<>:"/\\|?*\u0000-\u001f]/g,'_').slice(0,80);}
  function exportProject(){try{download(filename(project.name)+'.json',Core.serialize(project));unsaved=false;showNotice('已匯出流程，包含孔位名稱、用途與步驟參數。');}catch(error){showNotice('流程無法匯出：'+error.message,true);inspected=true;renderValidation();}}
  async function importProject(file){if(!file||locked()||apiBusy)return;if(file.size>2*1024*1024){showNotice('流程檔超過 2 MB，未匯入。',true);return;}try{const loaded=Core.parse(await file.text());if(locked()||apiBusy){showNotice('讀檔期間已開始執行或診斷，本次匯入未套用；目前流程已保留。');return;}remember();project=loaded;selectedId=project.steps.length?project.steps[0].id:null;inspected=false;run=null;saveDraft();renderAll();renderRunState();showNotice('已匯入流程；目前仍為離線模擬模式。');}catch(error){showNotice('匯入失敗，原流程已保留：'+error.message,true);}finally{$('file-input').value='';}}

  function logEvent(kind,message,extra={}){if(!lastRecord)return;const event=Object.assign({wallTime:new Date().toISOString(),simulationSeconds:run?Number(run.elapsed.toFixed(5)):0,kind,message},extra);lastRecord.events.push(event);const node=el('li'),time=el('time',clock(event.simulationSeconds));node.append(time,document.createTextNode(message));const list=$('log-list');if(lastRecord.events.length===1)clear(list);list.append(node);while(list.children.length>250)list.firstChild.remove();list.scrollTop=list.scrollHeight;}
  async function startSimulation(){
    if(locked()||apiBusy)return;
    if(location.protocol!=='file:'){
      apiBusy=true;renderLocks();
      try{acceptHardwareStatus(await readHardwareSnapshot());if(hardwareActive()){chooseTab('devices');showNotice('本機服務已有實機流程；請先完成或中止，再開始離線模擬。',true);queueHardwarePoll();return;}}
      catch(error){unknownHardwareStatus(error);return;}finally{apiBusy=false;renderLocks();}
    }
    beginSimulation();
  }
  function beginSimulation(){
    if(locked()||apiBusy)return;inspected=true;const result=renderValidation();if(result.errors.length){showNotice('請先修正流程錯誤，再開始模擬。',true);return;}
    let compiled;try{compiled=Core.compile(project);}catch(error){showNotice(error.message,true);return;}
    if(!compiled.actions.length){showNotice('流程沒有可模擬的步驟。',true);return;}
    if(animationId)cancelAnimationFrame(animationId);
    lastRecord={format:'microwell-simulation-log',version:1,softwareVersion:'0.1.1',id:uid(),startedAt:new Date().toISOString(),status:'running',mode:'simulation',projectSnapshot:clone(compiled.projectSnapshot||project),timeBasis:'理論動作時間，包含脈衝間歇；未包含通訊、切閥與到位等待。',warnings:clone(compiled.warnings||[]),deliveryPlans:compiled.actions.filter(action=>action.phase==='delivery'&&action.type==='dispense').map(action=>({stepId:action.stepId,deliveryMode:action.deliveryMode||'continuous',averageFlowUlMin:action.flowUlMin,pulse:action.pulse?clone(action.pulse):null})),events:[]};
    run={compiled,index:0,elapsedAction:0,elapsed:0,piston:0,valve:null,dose:0,completedSteps:[],running:true,paused:false,pauseRequested:false,lastTimestamp:performance.now(),actionStarted:false};
    showNotice('模擬已開始；不會向實體設備發送任何控制指令。');logEvent('start','開始離線模擬；泵內初始量與液路皆為虛擬狀態。');if(compiled.actions.some(action=>action.deliveryMode==='pulsed'))logEvent('warning',LOW_FLOW_WARNING,{code:'PULSED_LOW_FLOW'});renderLocks();renderClips();renderRunState();animationId=requestAnimationFrame(tick);
  }
  function beginAction(action){run.actionStarted=true;run.actionStartPiston=run.piston;run.actionStartDose=run.dose;if(action.type==='select')run.valve=action.portId;let label=action.label;if(action.deliveryMode==='pulsed')label+=' · 脈衝平均 '+fmt(action.flowUlMin)+' µL/min，排液時 '+fmt(action.pulse.baseFlowUlMin)+' µL/min，'+fmt(action.pulse.onSeconds)+' 秒排液／'+fmt(action.pulse.offSeconds)+' 秒間歇';logEvent('action_start',label,{stepId:action.stepId,actionId:action.id,actionType:action.type,portId:action.portId,portName:portName(action.portId,lastRecord.projectSnapshot),deliveryMode:action.deliveryMode||null,pulse:action.pulse?clone(action.pulse):null});}
  function advanceAction(action,seconds){
    const before=run.elapsedAction;run.elapsedAction+=seconds;run.elapsed+=seconds;
    const progress=Core.deliveryAt(action,run.elapsedAction);
    if(action.type==='aspirate')run.piston=run.actionStartPiston+progress.deliveredUl;
    else if(action.type==='dispense'){run.piston=Math.max(0,run.actionStartPiston-progress.deliveredUl);if(action.phase==='delivery')run.dose=run.actionStartDose+progress.formalDeliveredUl;}
    return before;
  }
  function finishAction(action){
    logEvent('action_complete',action.label+' · 模擬完成',{stepId:action.stepId,actionId:action.id});
    const next=run.compiled.actions[run.index+1],stepFinished=!next||next.stepId!==action.stepId;
    if(stepFinished&&!run.completedSteps.includes(action.stepId))run.completedSteps.push(action.stepId);
    run.index++;run.elapsedAction=0;run.actionStarted=false;
    if(run.index>=run.compiled.actions.length){run.running=false;lastRecord.status='completed';lastRecord.completedAt=new Date().toISOString();lastRecord.formalVolumeUl=run.dose;logEvent('complete','離線模擬全部完成。');renderClips();renderLocks();return;}
    if(stepFinished&&run.pauseRequested){run.running=false;run.paused=true;run.pauseRequested=false;lastRecord.status='paused';logEvent('paused','已在步驟邊界暫停；目前步驟已完成。');renderClips();renderLocks();}
  }
  function tick(timestamp){
    animationId=null;if(!run||!run.running)return;
    let remaining=Math.max(0,(timestamp-run.lastTimestamp)/1000)*Number($('simulation-speed').value);run.lastTimestamp=timestamp;let iterations=0;
    while(run.running&&run.index<run.compiled.actions.length&&iterations++<10000){const action=run.compiled.actions[run.index];if(!run.actionStarted)beginAction(action);const left=Math.max(0,action.durationSec-run.elapsedAction);if(left===0){advanceAction(action,0);finishAction(action);continue;}if(remaining<=0)break;const portion=Math.min(left,remaining);advanceAction(action,portion);remaining-=portion;if(run.elapsedAction>=action.durationSec-1e-9){finishAction(action);}else break;}
    renderRunState();if(run.running)animationId=requestAnimationFrame(tick);
  }
  function renderRunState(){
    if(!run){$('run-state').textContent='尚未開始模擬';$('run-current').textContent='先設定孔位與步驟，再檢查流程。';$('run-clock').textContent='00:00';$('run-valve').textContent='未選通';$('run-piston').textContent='0 µL';$('run-dose').textContent='0 µL';$('run-instant-flow').textContent='0 µL/min';$('playhead').style.left='0%';return;}
    const action=run.compiled.actions[run.index],status=lastRecord.status;
    $('run-state').textContent=status==='completed'?'模擬完成':status==='interrupted'?'模擬已中斷':run.paused?'步間暫停':run.pauseRequested?'模擬中 · 將於步間暫停':'離線模擬中';
    let detail=action?action.label:'';
    const progress=action?Core.deliveryAt(action,run.elapsedAction):null;
    if(action&&action.phase==='delivery'&&action.type==='dispense'&&run.running){detail+=' · '+(progress.deliveredUl<(action.transitionUl||0)?'前段置換，正式量尚未計入':'正式新試劑注入');if(action.deliveryMode==='pulsed'){detail+=' · '+(progress.on?'脈衝排液':'間歇等待')+'（平均 '+fmt(action.flowUlMin)+' µL/min）';$('run-state').textContent=(progress.on?'脈衝排液':'間歇等待')+' · 離線模擬'+(run.pauseRequested?' · 將於步間暫停':'');}}
    if(status==='completed')detail='所有步驟完成；結果為理論模擬。';if(status==='interrupted')detail='目前片段未完成；不自動續跑或補送。';if(run.paused)detail='下一步尚未開始；選「繼續模擬」後才補液／切換。';
    $('run-current').textContent=detail;$('run-clock').textContent=clock(run.elapsed);$('run-valve').textContent=run.valve===null?'未選通':portName(run.valve,lastRecord.projectSnapshot);$('run-piston').textContent=fmt(run.piston)+' µL';$('run-dose').textContent=fmt(run.dose)+' µL';$('run-instant-flow').textContent=fmt(run.running&&progress?progress.instantFlowUlMin:0)+' µL/min';$('playhead').style.left=Math.max(0,Math.min(100,100*run.elapsed/run.compiled.totalSeconds))+'%';
    document.querySelectorAll('.clip').forEach(node=>{node.classList.toggle('current',Boolean(action&&action.stepId===node.dataset.id&&locked()));node.classList.toggle('completed',run.completedSteps.includes(node.dataset.id));});
  }
  function togglePause(){if(!run)return;if(run.paused){run.paused=false;run.running=true;run.lastTimestamp=performance.now();lastRecord.status='running';logEvent('resume','從步驟邊界繼續模擬。');renderLocks();animationId=requestAnimationFrame(tick);}else if(run.running){run.pauseRequested=!run.pauseRequested;logEvent('pause_request',run.pauseRequested?'已排定：目前完整步驟結束後暫停。':'已取消步間暫停。');renderLocks();renderRunState();}}
  function stopSimulation(reason){if(!run||(!run.running&&!run.paused))return;if(animationId)cancelAnimationFrame(animationId);animationId=null;const current=run.compiled.actions[run.index];run.running=false;run.paused=false;run.pauseRequested=false;lastRecord.status='interrupted';lastRecord.interruptedAt=new Date().toISOString();lastRecord.formalVolumeUl=run.dose;lastRecord.interruptedAction=current?clone(current):null;lastRecord.actionElapsedSeconds=run.elapsedAction;logEvent('interrupted',typeof reason==='string'?reason:'使用者中止模擬；未完成片段不計為完成。',{stepId:current&&current.stepId});showNotice('模擬已中止。再次開始會建立新紀錄，從第一步重新模擬。');renderLocks();renderRunState();renderClips();}

  function renderDevices(){for(const device of ['pump','valve']){const config=project.hardware[device];$(device+'-port').value=config.port||'';$(device+'-address').value=config.address;const select=$(device+'-baud');clear(select);for(const value of Core.BAUDRATES){const option=el('option',String(value));option.value=String(value);select.append(option);}select.value=String(config.baudrate||9600);}}
  async function readLocalJson(path,options={}){const controller=typeof AbortController==='function'?new AbortController():null;let timer=null,response;try{if(controller){options=Object.assign({},options,{signal:controller.signal});timer=setTimeout(()=>controller.abort(),8000);}response=await fetch(path,options);const data=await response.json();return {response,data};}catch(cause){const error=new Error(controller&&controller.signal.aborted?'本機服務超過 8 秒未回覆；操作結果未確認。':response?'本機服務回覆無法解析。':cause.message||'本機服務無法連線。');if(response)error.status=response.status;error.endpoint=path;throw error;}finally{if(timer)clearTimeout(timer);}}
  async function getApiInfo(){if(location.protocol==='file:')throw new Error('目前直接開啟離線檔案。請以啟動程式開啟本機服務後使用設備診斷與實機操作。');if(apiInfo)return apiInfo;const {response,data:info}=await readLocalJson('/api/info',{cache:'no-store'});if(!response.ok)throw new Error('本機服務未就緒。');if(!info||!info.token)throw new Error('本機服務未提供驗證資訊。');apiInfo=info;return info;}
  async function fetchApi(path,body,acceptRunState=false){const info=await getApiInfo();const {response,data}=await readLocalJson(path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json','X-Microwell-Token':info.token}:{},body:body?JSON.stringify(body):undefined,cache:'no-store'});if(!data||typeof data!=='object')throw new Error('本機服務回覆格式無法辨識。');if(!response.ok||(data.error&&!(acceptRunState&&HARDWARE_STATES.includes(data.state)))){const error=new Error(typeof data.error==='string'?data.error:'診斷失敗（'+response.status+'）。');error.responseData=data;error.status=response.status;error.endpoint=path;throw error;}return data;}
  function connectionGuard(device){const config=project.hardware[device];if(!config.port)throw new Error('請填入 '+(device==='pump'?'幫浦':'閥')+' 的 USB 串口。');const mode=document.querySelector('input[name="bus-mode"]:checked');if(!mode)throw new Error('請先選擇目前 RS485 接線方式。');const a=project.hardware.pump,b=project.hardware.valve;const normalize=p=>String(p||'').trim().toLowerCase();const same=normalize(a.port)&&normalize(a.port)===normalize(b.port);if(mode.value==='shared'&&(!same||a.address===b.address||a.baudrate!==b.baudrate))throw new Error('共用匯流排需同一串口、不同設備地址及相同鮑率。請先單台確認地址；此版不自動改址。');if(mode.value==='isolated'&&same&&a.address===b.address)throw new Error('兩台設定為同一串口與地址，可能發生回覆衝突。單台查詢時請清空未接設備的串口，或分別使用不同轉接器。');if(!Number.isInteger(config.address)||config.address<1||config.address>247||config.address===127)throw new Error('請輸入 1–247 的一般設備地址，排除 127；不可使用廣播位址。');return {device,port:config.port.trim(),address:config.address,baudrate:config.baudrate};}
  async function diagnostic(task){if(apiBusy)return;apiBusy=true;renderLocks();try{await task();}catch(error){$('diagnostic-output').textContent=error.responseData?JSON.stringify(error.responseData,null,2):error.message;showNotice(error.message,true);}finally{apiBusy=false;renderLocks();}}
  async function refreshPorts(){await diagnostic(async()=>{const info=await getApiInfo();const data=await fetchApi('/api/ports');clear($('available-ports'));for(const port of data.ports||[]){const option=el('option',port.description||'');option.value=port.device;$('available-ports').append(option);}$('api-status').textContent='本機診斷服務已就緒 · '+(data.ports||[]).length+' 個串口。';$('diagnostic-output').textContent=JSON.stringify(data,null,2);});}
  async function probe(device){if(locked()){showNotice('先結束目前流程，再進行實機診斷。',true);return;}await diagnostic(async()=>{const body=connectionGuard(device);const data=await fetchApi('/api/probe',body);$('api-status').textContent='本機唯讀查詢完成；未啟動泵送。';$('diagnostic-output').textContent=JSON.stringify(data,null,2);showNotice((device==='pump'?'幫浦':'切換閥')+'唯讀查詢完成。');});}
  async function stopPump(){if(hardwareActive()){await stopHardware();return;}await diagnostic(async()=>{const body=connectionGuard('pump');await getApiInfo();let data;try{data=await fetchApi('/api/stop',{port:body.port,address:body.address,baudrate:body.baudrate},true);}catch(error){const sent=error.responseData&&error.responseData.command_may_have_executed;if(sent===false){error.message='未送出停止寫入；設備狀態仍待確認。'+error.message;}else if(sent!==true&&error.status>=400&&error.status<500){error.message='停止請求未被服務接受；未送出停止寫入，設備狀態仍待確認。'+error.message;}else{error.message='STOP 回覆未確認；設備可能已收到，狀態未確認，未自動重送。'+error.message;}throw error;}$('diagnostic-output').textContent=JSON.stringify(data,null,2);if(HARDWARE_STATES.includes(data.state)){hardwareStopRequested=true;acceptHardwareStatus(data);chooseTab('devices');queueHardwarePoll();showNotice('已由服務中止目前實機流程；機械停止仍須確認。');}else showNotice(data.physical_stop_confirmed?'已取得停止確認。':'STOP 已處理；機械停止仍未確認，請查看設備狀態。',!data.physical_stop_confirmed);});}

  function renderHardwareState(){
    const data=hardwareStatus;if(!data)return;
    const titles={idle:'服務目前沒有執行中的實機流程',preflight:'實機啟動前檢查中',running:'實機流程執行中',stopping:'已要求中止，等待服務回讀',completed:'實機流程已完成；定量仍須水路校正',stopped:'實機流程已中止；不自動續跑',fault:'實機流程故障中止',unknown:'實機狀態未知；未自動重送啟動或停止'};
    $('hardware-run-state').textContent=titles[data.state]||titles.unknown;
    const lines=[];if(data.projectSnapshot&&data.projectSnapshot.name)lines.push('執行流程（服務快照）：'+data.projectSnapshot.name);if(Number.isFinite(data.elapsedSeconds))lines.push('實機經過時間：'+clock(data.elapsedSeconds));
    if(data.action)lines.push('目前動作：'+(typeof data.action==='string'?data.action:JSON.stringify(data.action)));
    if(data.phase)lines.push('目前階段：'+({preflight:'啟動前檢查',select:'切閥與到位確認',preparation:'備液',conditioning:'新試劑調理',wash:'清洗',delivery:'注入',transition:'前段置換',formal:'正式新試劑注入',wait:'等待',pulse_on:'脈衝排液',pulse_off:'間歇等待',completed:'流程結束'}[data.phase]||data.phase));
    if(data.valvePort!==undefined&&data.valvePort!==null)lines.push('閥回讀孔位：'+portName(data.valvePort,data.projectSnapshot||project));
    if(Number.isFinite(data.pumpPositionUl))lines.push('幫浦回讀位置：'+fmt(data.pumpPositionUl)+' µL');
    if(Number.isFinite(data.formalVolumeUl))lines.push('正式新試劑量（位置推算）：'+fmt(data.formalVolumeUl)+' µL');
    if(Number.isFinite(data.displacedVolumeUl))lines.push('前段置換量（位置推算）：'+fmt(data.displacedVolumeUl)+' µL');
    if(data.pulseIndex!==undefined&&data.pulseIndex!==null)lines.push('脈衝序次（服務回讀）：'+data.pulseIndex);
    if(data.warning)lines.push('警示：'+data.warning);if(data.error)lines.push('錯誤：'+(typeof data.error==='string'?data.error:JSON.stringify(data.error)));
    if(['stopping','stopped','fault','unknown'].includes(data.state)){lines.push('STOP 指令應答：'+(data.stopAcknowledged?'已取得':'尚未確認'));lines.push(data.physicalStopConfirmed?'服務已回報停止確認。':'機械停止未確認；請查看實體設備狀態。');}
    if(Array.isArray(data.events)&&data.events.length){lines.push('','最近事件：');for(const event of data.events.slice(-12))lines.push((event.time?String(event.time)+' ':'')+(event.message||event.kind||JSON.stringify(event)));}
    lines.push('','以上體積由位置推算，並非流量感測值；實際平均流量須量測校正。');$('hardware-run-output').textContent=lines.join('\n');renderLocks();
  }
  function acceptHardwareStatus(data){if(!data||!HARDWARE_STATES.includes(data.state))throw new Error('無法辨識實機流程狀態。');if(data.runId&&hardwareStatus&&data.runId!==hardwareStatus.runId)hardwareStopRequested=false;if(hardwareStatus&&hardwareStatus.state==='unknown'&&['preflight','running'].includes(data.state))hardwareStopRequested=false;hardwareStatus=clone(data);if(['preflight','running','stopping'].includes(data.state))hardwareFollow=true;if(hardwareActive()&&run&&(run.running||run.paused))stopSimulation('偵測到實機流程正在執行，已中止離線模擬；兩種執行模式互斥。');if(!hardwareActive()){hardwareFollow=false;if(hardwareTimer)clearTimeout(hardwareTimer);hardwareTimer=null;}renderHardwareState();}
  function unknownHardwareStatus(error){hardwareStatus=Object.assign({},hardwareStatus||{},{state:'unknown',error:error.message,physicalStopConfirmed:false});hardwareFollow=false;if(hardwareTimer)clearTimeout(hardwareTimer);hardwareTimer=null;renderHardwareState();showNotice('實機狀態未知，未自動重送。請讀取流程狀態，必要時中止並查看實體設備。',true);}
  function cancelHardwarePoll(){hardwareEpoch++;if(hardwareTimer)clearTimeout(hardwareTimer);hardwareTimer=null;}
  async function readHardwareSnapshot(){const {response,data}=await readLocalJson('/api/run-status',{cache:'no-store'});if(!response.ok){const error=new Error(data&&data.error||'無法讀取實機流程狀態。');error.status=response.status;error.responseData=data;throw error;}return data;}
  async function initializeHardwareStatus(){if(location.protocol==='file:')return;hardwareDiscovering=true;$('hardware-run-state').textContent='正在確認本機服務是否已有實機流程…';renderLocks();try{acceptHardwareStatus(await readHardwareSnapshot());if(hardwareActive()){chooseTab('devices');showNotice('已找到服務中正在執行的實機流程；此頁僅接續顯示狀態，未重新送出啟動。');queueHardwarePoll();}}catch(error){unknownHardwareStatus(error);}finally{hardwareDiscovering=false;renderLocks();}}
  function queueHardwarePoll(){if(!hardwareFollow||!hardwareActive()||hardwareTimer)return;const epoch=hardwareEpoch;hardwareTimer=setTimeout(async()=>{hardwareTimer=null;try{const data=await readHardwareSnapshot();if(epoch!==hardwareEpoch)return;acceptHardwareStatus(data);queueHardwarePoll();}catch(error){if(epoch===hardwareEpoch)unknownHardwareStatus(error);}},500);}
  async function startHardware(){
    if(locked()||apiBusy)return;inspected=true;if(renderValidation().errors.length){showNotice('請先修正流程錯誤，再啟動實機。',true);return;}
    const acknowledgements={routing:$('ack-routing').checked,primed:$('ack-primed').checked,pulsed:$('ack-pulsed').checked};if(!Object.values(acknowledgements).every(Boolean)){showNotice('啟動實機前，請逐項核對三個檢查項目。',true);return;}
    let dispatched=false;apiBusy=true;renderLocks();
    try{connectionGuard('pump');connectionGuard('valve');await getApiInfo();cancelHardwarePoll();hardwareStarting=true;hardwareStopRequested=false;for(const id of ['routing','primed','pulsed'])$('ack-'+id).checked=false;renderLocks();dispatched=true;const data=await fetchApi('/api/run',{project:clone(project),acknowledgements},true);hardwareStarting=false;hardwareFollow=true;acceptHardwareStatus(data);showNotice('已提交實機流程；進度採服務回讀，低流率平均量仍需自行校正。');queueHardwarePoll();}
    catch(error){hardwareStarting=false;if(dispatched&&(error.status===409||!(error.status>=400&&error.status<500))){unknownHardwareStatus(error);}else{$('hardware-run-state').textContent='實機流程未啟動。';$('hardware-run-output').textContent=error.responseData?JSON.stringify(error.responseData,null,2):error.message;showNotice(error.message,true);}}
    finally{apiBusy=false;renderLocks();}
  }
  async function refreshHardware(){if(apiBusy||hardwareDiscovering)return;cancelHardwarePoll();apiBusy=true;renderLocks();try{acceptHardwareStatus(await readHardwareSnapshot());showNotice(hardwareActive()?'已更新實機流程狀態並接續追蹤；未重送啟動。':'已更新實機流程狀態。');queueHardwarePoll();}catch(error){unknownHardwareStatus(error);}finally{apiBusy=false;renderLocks();}}
  async function stopHardware(){if(apiBusy||!hardwareActive()||hardwareStopRequested)return;cancelHardwarePoll();hardwareStopRequested=true;apiBusy=true;renderLocks();try{hardwareFollow=true;acceptHardwareStatus(await fetchApi('/api/run-stop',{},true));showNotice('已提出中止要求；STOP 應答不等於機械停止確認。');queueHardwarePoll();}catch(error){unknownHardwareStatus(error);}finally{apiBusy=false;renderLocks();}}

  document.querySelectorAll('[data-tab]').forEach(button=>button.addEventListener('click',()=>chooseTab(button.dataset.tab)));
  $('project-name').addEventListener('change',event=>mutate(()=>{project.name=event.target.value.trim();}));
  $('usable-capacity').addEventListener('change',event=>mutate(()=>{project.hardware.usableCapacityUl=event.target.value===''?null:Number(event.target.value);}));
  $('new-project').addEventListener('click',()=>{if(locked())return;const old=clone(project);mutate(()=>{project=Core.defaultProject();project.name='新 Microwell 流程';project.ports=old.ports;project.hardware=old.hardware;project.steps=[];selectedId=null;run=null;});renderRunState();showNotice('已建立空白流程，保留孔位設定；可用「復原」返回。');});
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
  $('run-hardware').addEventListener('click',startHardware);$('stop-hardware').addEventListener('click',stopHardware);$('refresh-hardware').addEventListener('click',refreshHardware);$('export-hardware-log').addEventListener('click',()=>{if(hardwareStatus)download('microwell-hardware-'+filename(hardwareStatus.runId||'status')+'.json',JSON.stringify({format:'microwell-hardware-log',softwareVersion:'0.1.1',exportedAt:new Date().toISOString(),status:hardwareStatus},null,2));});
  document.addEventListener('keydown',event=>{if(event.target.matches('input,textarea,select'))return;if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='z'){event.preventDefault();if(event.shiftKey)redo();else undo();}else if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){event.preventDefault();exportProject();}});
  window.addEventListener('beforeunload',event=>{if(locked()||unsaved){event.preventDefault();event.returnValue='';}});
  renderAll();renderRunState();
  const ready=initializeHardwareStatus();
  // Small read-only test surface: helps verify that names stay tied to IDs.
  window.MicrowellUI={whenReady:()=>ready,getProject:()=>clone(project),getRunRecord:()=>lastRecord?clone(lastRecord):null,getHardwareStatus:()=>hardwareStatus?clone(hardwareStatus):null,getState:()=>({selectedId,activeTab,locked:locked(),running:Boolean(run&&run.running),paused:Boolean(run&&run.paused),hardwareActive:hardwareActive(),hardwareDiscovering})};
})();
