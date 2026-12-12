/* Read-only line history. Never infer concentration, cleanliness or volume. */
(function(){
  'use strict';
  const UI=window.MicrowellI18n, msg=UI.message;
  const $=id=>document.getElementById('liquid-'+id);
  const text=(tag,value)=>{
    const node=document.createElement(tag);
    UI.put(node,value);
    return node;
  };
  let app,selected,follow,available=false;
  const p=id=>'P'+id;
  const moving=s=>s?.type==='infuse'||s?.type==='wash'||s?.type==='prime';
  const source=s=>s.type==='wash'?s.washPort:s.sourcePort;
  const outlet=s=>s.type==='infuse'?s.chipPort:s.wastePort;
  const pair=(src,dst)=>UI.raw(p(src)+' → '+p(dst));
  function title(step,full=false){
    if(step.type==='wash')return msg('P{0} → P{1} · Wash × {2}',step.washPort,step.wastePort,step.cycles);
    if(step.type==='infuse'){
      const delivery=msg('P{0} → P{1} · Infusion',step.sourcePort,step.chipPort);
      return full&&step.conditioningCycles?msg('{0}  |  {1}',
        msg('P{0} → P{1} · Conditioning × {2}',step.sourcePort,step.wastePort,step.conditioningCycles),delivery):delivery;
    }
    return UI.system(step.type==='wait'?'Waiting · No transfer':'Manual check · No transfer');
  }

  // One last-use entry per physical branch; an arbitrary number of wash cycles
  // leave the same source designation. Waste-only actions never change the chip.
  function history(steps,index){
    const lines=new Map();
    let common,previousCommon,previousOutlet;
    for(let i=0;i<=index;i++){
      const step=steps[i];
      if(!moving(step))continue;
      const entry={number:i+1,source:source(step)};
      previousCommon=common;
      previousOutlet=lines.get(outlet(step));
      common=entry;
      lines.set(entry.source,entry);
      if(step.type==='infuse'&&step.conditioningCycles)lines.set(step.wastePort,entry);
      lines.set(outlet(step),entry);
    }
    return {lines,common,previousCommon,previousOutlet};
  }
  function entry(port,last,number,project){
    const row=document.createElement('div');
    const input=port&&['wash','reagent'].includes(port.role);
    row.className='liquid-entry';
    row.dataset.current=String(last?.number===number);
    row.dataset.source=last?String(last.source):'';
    if(port)row.dataset.port=String(port.id);
    const name=last?UI.raw(app.portName(last.source,project)):null;
    const label=port?UI.raw(app.portName(port.id,project)):name||'No source recorded';
    const main=text('strong',label);
    if(input||!port)main.dataset.mark='';
    row.append(main);
    if(last||input)row.append(text('small',last?msg('Step {0}',last.number):'No draw yet'));
    if(port&&!input){
      const detail=text('p',name?msg('Last source · {0}',name):'No source recorded');
      detail.dataset.mark='';
      row.append(detail);
    }
    return row;
  }
  function notices(step,h){
    const box=$('notice');
    const add=value=>box.append(text('p',value));
    box.replaceChildren();
    box.classList.remove('warning');
    if(!step)return add('No previous run is assumed. Check the starting contents manually.');
    if(!moving(step))return add('This step does not move liquid. Prior line history is retained.');
    if(h.previousCommon&&h.previousCommon.source!==source(step)){
      add(msg('Common line · Source changes from P{0} to P{1}.',h.previousCommon.source,source(step)));
      box.classList.add('warning');
    }
    if(step.type==='wash')return add(msg('P{0} was routed to waste. Chip inlet lines are unchanged.',step.washPort));
    if(step.conditioningCycles)add(msg('Conditioning sends liquid to P{0} before the infusion. It bypasses the chip inlet.',step.wastePort));
    if(!h.previousOutlet)add(msg('P{0} · First use. Initial contents unknown.',step.chipPort));
    else if(h.previousOutlet.source!==step.sourcePort){
      box.classList.add('warning');
      add(msg('P{0} · Source changes from P{1} to P{2}. Check residual liquid.',step.chipPort,h.previousOutlet.source,step.sourcePort));
    }else add(msg('P{0} · Same source as the last infusion.',step.chipPort));
    add(msg('Planned displacement · {0} µL',app.fmt(step.transitionUl)));
  }
  function draw(index){
    if(!available)return;
    const project=app.getProject(),steps=project.steps;
    if(!Number.isInteger(index)||index < -1||index>=steps.length)return;
    const step=steps[index];
    selected=step?.id??null;
    $('step').value=String(index);
    $('prev').disabled=index===-1;
    $('next').disabled=index===steps.length-1;
    UI.put($('route'),step?msg('Step {0} · {1}',index+1,title(step,true)):'No routes planned yet.');
    const h=history(steps,index);
    $('path').dataset.source=String(h.common?.source??'');
    $('common').replaceChildren(entry(null,h.common,index+1,project));
    $('source-lines').replaceChildren();
    $('output-lines').replaceChildren();
    const unused=[];
    for(const port of [...project.ports].sort((a,b)=>a.id-b.id)){
      if(port.role==='unused'){unused.push(p(port.id));continue;}
      const box=$(port.role==='chip'||port.role==='waste'?'output-lines':'source-lines');
      box.append(entry(port,h.lines.get(port.id),index+1,project));
    }
    $('unused').hidden=!unused.length;
    if(unused.length)UI.put($('unused'),msg('Unused ports · {0}',unused.join(', ')));
    notices(step,h);
  }
  function render(){
    const project=app.getProject(),select=$('step');
    available=window.MicrowellCore.validate(project).errors.length===0;
    select.replaceChildren();
    select.disabled=!available;
    $('error').hidden=available;
    $('map').hidden=!available;
    if(!available){$('prev').disabled=$('next').disabled=true;return;}
    const option=(value,label)=>{
      const node=text('option',label);
      node.value=String(value);select.append(node);
    };
    option(-1,'Before step 1');
    project.steps.forEach((step,i)=>option(i,msg('Step {0} · {1}',i+1,title(step))));
    const current=app.selectedId();
    if(follow!==current||selected===undefined){follow=current;selected=current;}
    let index=selected===null?-1:project.steps.findIndex(step=>step.id===selected);
    if(index<0&&selected!==null)index=0;
    draw(index);
  }

  // Confirmed controller transfers come from readback events, not the current
  // selected port. Earlier services only expose step boundaries and prime volume.
  function lastTransfer(status,run,steps){
    if(!status){
      for(let i=run.index-1;i>=0;i--){
        const action=run.compiled.actions[i];
        if(action.type!=='dispense')continue;
        const step=steps.find(s=>s.id===action.stepId);
        return step?{sourcePort:source(step),portId:action.portId}:null;
      }
      return null;
    }
    if(Object.hasOwn(status,'lastDispense'))return status.lastDispense;
    let limit=status.state==='completed'?steps.length:steps.findIndex(s=>s.id===status.stepId);
    if(status.primeDischargedUl>0&&steps[0]?.type==='prime')limit=1;
    for(let i=limit-1;i>=0;i--){
      if(moving(steps[i]))return {sourcePort:source(steps[i]),portId:outlet(steps[i])};
    }
    return null;
  }
  function currentPair(step,phase,port){
    if(!moving(step))return null;
    // Selecting the source does not distinguish an upcoming conditioning
    // cycle from the later chip fill. Never guess a destination here.
    if(step.type==='infuse'&&step.conditioningCycles&&phase==='select'&&
        port!==step.chipPort&&port!==step.wastePort)return null;
    const toWaste=phase==='conditioning'||(step.type==='infuse'&&step.conditioningCycles&&port===step.wastePort);
    return pair(source(step),toWaste?step.wastePort:outlet(step));
  }
  let cacheRecord,cacheIndex,cacheState;
  function monitor({mode,run,lastRecord,hardwareStatus}){
    const hw=mode==='hardware',status=hw?hardwareStatus:null;
    const record=hw?status:lastRecord, state=hw?status?.state:lastRecord?.status;
    const container=$('monitor');
    if(!record||state==='idle'||(!hw&&!run)){
      container.hidden=true;cacheRecord=null;return;
    }
    // Hardware snapshots are replaced on polling. Simulation mutates only the
    // action index and state relevant to this strip between animation frames.
    if(cacheRecord===record&&cacheIndex===run?.index&&cacheState===state)return;
    cacheRecord=record;cacheIndex=run?.index;cacheState=state;
    container.hidden=false;
    container.replaceChildren();
    const steps=record.projectSnapshot?.steps;
    const uncertain=!Array.isArray(steps)||['fault','stopping','stopped','unknown','interrupted'].includes(state);
    container.classList.toggle('warning',uncertain);
    if(uncertain){
      UI.put(container,'Route status unknown. Verify the lines before continuing.');
      return;
    }
    const last=lastTransfer(status,run,steps);
    if(last&&[last.sourcePort,last.portId].every(id=>Number.isInteger(id)&&id>=1&&id<=8)){
      const line=text('p','Last completed transfer');
      line.append(' ',text('strong',pair(last.sourcePort,last.portId)));
      container.append(line);
    }else container.append(text('p','No completed transfer yet'));
    if(state==='running'){
      const a=hw?status:run.compiled.actions[run.index];
      const step=steps.find(s=>s.id===a?.stepId);
      const route=currentPair(step,a?.phase,hw?a?.motionPort:a?.portId);
      if(route)container.append(text('p',msg('Current step · {0}',route)));
    }
    container.append(text('p','Command history only · Contents unverified'));
  }
  function init(callbacks){
    app=callbacks;
    $('step').addEventListener('change',()=>draw(Number($('step').value)));
    $('prev').addEventListener('click',()=>draw(Number($('step').value)-1));
    $('next').addEventListener('click',()=>draw(Number($('step').value)+1));
  }
  // Browsing the preview cannot change the active run or its hardware settings.
  window.MicrowellLiquids=Object.freeze({init,render,locks(){},monitor});
})();
