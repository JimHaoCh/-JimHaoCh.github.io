/* Manual observations. No serial access or dose changes on import, measurement or selection. */
(function (root, make) {
  'use strict';
  const api=make(root);
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.MicrowellCalibration=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(root){
  'use strict';
  const kinds={cal:'dead',rate:'flow'};
  const common=['id','stepId','key','at','experimentId','chipId','sourcePort','chipPort','flowUlMin','notes'];
  const fields={dead:[...common,'firstUl','stableUl'],flow:[...common,'seconds','volumeUl','massMg','density']};
  const positive=x=>Number.isFinite(x)&&x>0;
  const port=x=>Number.isInteger(x)&&x>=1&&x<=8;
  const exact=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&
    Object.keys(obj).length===keys.length&&keys.every(key=>Object.prototype.hasOwnProperty.call(obj,key));
  const text=(s,n,empty=false)=>typeof s==='string'&&s.length<=n&&(empty||!!s.trim())&&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(s);
  const rateOf=r=>r.volumeUl/r.seconds*60;
  const errorOf=(value,setpoint)=>(value/setpoint-1)*100;
  function validFlow(r){
    const measured=rateOf(r);
    return positive(r.seconds)&&positive(r.volumeUl)&&positive(measured)&&
      Number.isFinite(errorOf(measured,r.flowUlMin))&&
      ((r.massMg===null&&r.density===null)||
        (positive(r.massMg)&&positive(r.density)&&r.massMg/r.density===r.volumeUl));
  }
  function validObservation(kind,r){
    return exact(r,fields[kind])&&text(r.id,128)&&text(r.stepId,128)&&text(r.key,4096)&&text(r.notes,240,true)&&
      text(r.experimentId,64)&&text(r.chipId,64,true)&&
      text(r.at,24)&&Number.isFinite(Date.parse(r.at))&&new Date(r.at).toISOString()===r.at&&
      port(r.sourcePort)&&port(r.chipPort)&&r.chipPort!==r.sourcePort&&
      positive(r.flowUlMin)&&r.flowUlMin>=1&&
      (kind==='dead'?Number.isFinite(r.firstUl)&&r.firstUl>=0&&positive(r.stableUl)&&r.stableUl>=r.firstUl:validFlow(r));
  }
  function valid(data){
    const ids=new Set();
    return !!exact(data,['dead','flow'])&&['dead','flow'].every(kind=>
      Array.isArray(data[kind])&&data[kind].length<=100&&data[kind].every(r=>{
        if(!validObservation(kind,r)||ids.has(r.id))return false;
        ids.add(r.id);
        return true;
      }));
  }
  // Compute the arithmetic mean and sample CV of per-trial rates. Scaling by
  // the largest reading avoids squaring large rates or overflowing their sum.
  function stats(readings){
    if(!readings.length)return {mean:null,cv:null};
    const values=readings.map(rateOf), scale=Math.max(...values), n=values.length;
    const scaled=values.map(x=>x/scale);
    const mean=scaled.reduce((s,v)=>s+v,0)/n;
    const variance=n<2?null:scaled.reduce((s,v)=>s+(v-mean)**2,0)/(n-1);
    return {mean:mean*scale,cv:n<2?null:Math.sqrt(variance)/mean*100};
  }

  let app,UI,Core,msg,busy=false,focusId,stepId,context,preview;
  const $=id=>document.getElementById(id);
  const put=(id,value)=>UI.put($(id),value);
  const number=id=>$(id).value.trim()===''||$(id).validity?.badInput?null:Number($(id).value);
  const format=n=>n===null||!Number.isFinite(n)?'—':
    (Math.abs(n)>0&&Math.abs(n)<0.0005||Math.abs(n)>=1e7?n.toExponential(3):app.fmt(n));
  const ul=n=>n===null||!Number.isFinite(n)?'—':format(n)+' µL';
  const pct=n=>n===null||!Number.isFinite(n)?'—':format(n)+'%';
  const records=kind=>app.getProject().calibration?.[kind]||[];
  const currentStep=()=>app.getProject().steps.find(step=>step.type==='infuse'&&step.id===stepId);
  const selected=prefix=>records(kinds[prefix]).find(r=>r.id===$(prefix+'-record').value);
  const inputs={cal:['first','stable','notes'],rate:['seconds','volume','mass','density','notes']};
  function matches(r,step,key){
    return !!step&&r.stepId===step.id&&r.key===key&&r.flowUlMin===step.flowUlMin&&
      r.chipPort===step.chipPort&&r.sourcePort===step.sourcePort;
  }
  function contextKey(step){
    return step?app.routeKey(app.getProject(),step):null;
  }
  function clearFields(prefix){
    for(const id of inputs[prefix])$(prefix+'-'+id).value='';
    put(prefix+'-result','');
  }
  function options(id,rows,preferred){
    const select=$(id);
    select.replaceChildren(...rows.map(([value,label])=>{
      const item=document.createElement('option');
      item.value=value;UI.put(item,label);
      return item;
    }));
    select.value=rows.some(([value])=>value===preferred)?preferred:rows[0]?.[0]||'';
  }
  function observation(prefix){
    if(prefix==='cal'){
      const firstUl=number('cal-first'),stableUl=number('cal-stable');
      return Number.isFinite(firstUl)&&firstUl>=0&&positive(stableUl)&&stableUl>=firstUl?{firstUl,stableUl}:null;
    }
    const mass=$('rate-source').value==='mass';
    const seconds=number('rate-seconds'),massMg=mass?number('rate-mass'):null,density=mass?number('rate-density'):null;
    const volumeUl=mass?(positive(density)&&positive(massMg)?massMg/density:null):number('rate-volume');
    const result={seconds,massMg,density,volumeUl};
    return validFlow({...result,flowUlMin:currentStep()?.flowUlMin})?result:null;
  }
  function updateInput(prefix){
    const kind=kinds[prefix],step=currentStep(),value=observation(prefix);
    let problem='';
    if(prefix==='rate'){
      const mass=$('rate-source').value==='mass';
      $('rate-volume-group').hidden=mass;
      $('rate-mass-group').hidden=!mass;
      put('rate-preview',value?msg('{0} in {1} s · {2} µL/min',ul(value.volumeUl),format(value.seconds),format(rateOf(value))):'');
    }
    if(!step)problem='Add an infusion to the timeline to start calibration.';
    else if(!context?.ready)problem='Check the protocol and route before saving measurements.';
    else if(records(kind).length>=100)problem='100 records reached. Export and remove a record to continue.';
    else if(!value)problem=prefix==='cal'?'Enter both volumes. The stable reading must be positive and at least the first arrival.':
      'Enter positive time and volume, or positive time, net mass and density.';
    else if(!text($(prefix+'-notes').value,240,true))problem='Use up to 240 characters for measurement notes.';
    const touched=inputs[prefix].some(id=>$(prefix+'-'+id).value||$(prefix+'-'+id).validity?.badInput);
    $(prefix+'-status').classList.toggle('cal-invalid',!!problem&&touched);
    put(prefix+'-status',problem);
    $(prefix+'-save').disabled=busy||!!problem;
    return !problem;
  }
  function save(prefix){
    if(busy||app.isBusy()||!updateInput(prefix))return;
    const p=app.getProject(),step=currentStep(),kind=kinds[prefix],key=contextKey(step);
    if(!step||context.id!==step.id||context.key!==key||Core.validate(p).errors.length){render();return;}
    const experiment=app.currentExperiment();
    const row={id:Core.newId('cal'),stepId:step.id,key,at:new Date().toISOString(),
      experimentId:experiment.id,chipId:experiment.chipId,
      sourcePort:step.sourcePort,chipPort:step.chipPort,flowUlMin:step.flowUlMin,
      notes:$(prefix+'-notes').value.trim(),...observation(prefix)};
    const data={...(p.calibration||{dead:[],flow:[]}),[kind]:[...records(kind),row]};
    if(!valid(data)||new TextEncoder().encode(JSON.stringify({...p,calibration:data},null,2)).length>Core.LIMITS.jsonBytes){
      put(prefix+'-result','Cannot add this record. Check the fields or export older records.');
      return;
    }
    app.mutate(()=>{p.calibration=data;});
    if(p.calibration!==data)return;
    clearFields(prefix);
    render();
    $(prefix+'-record').value=row.id;
    review(prefix);
    put(prefix+'-result',prefix==='cal'?'Measurement added. Check the proposed volume before applying.':'Measurement added. The setpoint is unchanged.');
  }
  function localTime(at){
    const d=new Date(at),pad=n=>String(n).padStart(2,'0');
    return [d.getFullYear(),pad(d.getMonth()+1),pad(d.getDate())].join('-')+' '+pad(d.getHours())+':'+pad(d.getMinutes());
  }
  function fillRecords(prefix,step,key,reset){
    const rows=records(kinds[prefix]).slice().reverse();
    const list=rows.map(r=>[r.id,msg('{0} · P{1} → P{2} · {3}',
      prefix==='cal'?ul(r.stableUl):format(rateOf(r))+' µL/min',r.sourcePort,r.chipPort,
      UI.raw([localTime(r.at),r.experimentId,r.chipId].filter(Boolean).join(' · ')))]);
    const latest=rows.find(r=>matches(r,step,key))||rows.find(r=>r.stepId===step?.id)||rows[0];
    const previous=selected(prefix);
    options(prefix+'-record',list.length?list:[['','No saved measurements']],!reset&&previous?previous.id:latest?.id);
    review(prefix);
  }
  function proposal(row,step){
    if(!row||!step||!matches(row,step,contextKey(step)))return null;
    const capacity=app.getProject().hardware.usableCapacityUl;
    const proposed=Math.ceil(row.stableUl),total=step.volumeUl+proposed;
    const fits=positive(capacity)&&positive(step.volumeUl)&&Number.isFinite(total)&&total<=capacity;
    return {id:row.id,stepId:step.id,key:row.key,old:step.transitionUl,proposed,capacity,total,fits};
  }
  function review(prefix){
    const row=selected(prefix),step=currentStep(),match=row&&matches(row,step,contextKey(step));
    const state=prefix+'-state';
    $(state).classList.toggle('cal-caution',!!row&&!match);
    put(state,!row?'No saved measurements':match?msg('Matching setup · {0} µL/min',format(row.flowUlMin)):
      row.stepId===step?.id?'Setup changed. This record cannot be used for the current route.':'Recorded for another step. Excluded from this step.');
    const note=row?[msg(row.chipId?'Experiment {0} · Chip {1}':'Experiment {0}',row.experimentId,row.chipId)]:[];
    if(row?.notes)note.push(UI.raw(row.notes));
    put(prefix+'-comment',UI.lines(note));
    if(prefix==='rate'){
      put('rate-reading',row?msg('{0} in {1} s · {2} µL/min',ul(row.volumeUl),format(row.seconds),format(rateOf(row))):'');
      if(row?.massMg!=null)$('rate-reading').append(UI.text(UI.raw(' · '+format(row.massMg)+' mg / '+format(row.density)+' g/mL')));
      return;
    }
    preview=proposal(row,step);
    $('cal-preview').hidden=!row;
    $('cal-proposal').hidden=!preview;
    $('cal-apply').disabled=busy||!preview?.fits||!context.ready||preview.old===preview.proposed;
    if(!row)return;
    put('cal-observed',ul(row.firstUl));put('cal-measured',ul(row.stableUl));put('cal-width',ul(row.stableUl-row.firstUl));
    if(!preview)return;
    const {old,proposed,total,capacity,fits}=preview;
    put('cal-change',msg('Displacement · {0} → {1}',ul(old),ul(proposed)));
    put('cal-dose',msg('Target {0}',ul(step.volumeUl)));
    put('cal-offset',msg('Displacement {0}',ul(proposed)));
    const scale=Math.max(total,capacity);
    $('cal-bar-dose').style.width=(positive(scale)?step.volumeUl/scale*100:0)+'%';
    $('cal-bar-offset').style.width=(positive(scale)?proposed/scale*100:0)+'%';
    put('cal-capacity',msg(fits?'One fill · {0} of {1}':'Cannot apply. Total {0} exceeds usable capacity {1}.',ul(total),ul(capacity)));
    $('cal-capacity').classList.toggle('cal-invalid',!fits);
    if(fits&&old===proposed)put('cal-capacity',msg('Already set · {0} of {1}',ul(total),ul(capacity)));
  }
  function apply(){
    if(busy||app.isBusy()||!preview||$('cal-apply').disabled)return;
    const step=currentStep(),row=selected('cal'),fresh=proposal(row,step);
    if(!fresh?.fits||fresh.old===fresh.proposed||JSON.stringify(preview)!==JSON.stringify(fresh)){render();return;}
    const project=app.getProject();
    const next={...project,steps:project.steps.map(s=>s===step?{...step,transitionUl:fresh.proposed}:s)};
    if(Core.validate(next).errors.length){put('cal-result','Check the protocol before applying.');return;}
    app.mutate(()=>{step.transitionUl=fresh.proposed;});
    render();
    put('cal-result','Displacement updated. Use Undo in Protocol to restore the previous value.');
  }
  function remove(prefix){
    if(busy||app.isBusy())return;
    const row=selected(prefix),kind=kinds[prefix];
    if(!row)return;
    app.mutate(()=>{app.getProject().calibration[kind]=records(kind).filter(r=>r.id!==row.id);});
    render();
    put(prefix+'-result','Record removed. Protocol settings are unchanged.');
  }
  function cell(value){
    let field=String(value??'');
    if(typeof value==='string'&&/^[\s\u0000-\u001f\u200b]*[=+\-@＝＋－＠\t\r\n]/u.test(field))field="'"+field;
    return '"'+field.replace(/"/g,'""')+'"';
  }
  function exportAll(prefix){
    const rows=records(kinds[prefix]);if(!rows.length)return;
    const header=['record_id','date_utc','experiment_id','chip_id','step_id','source_port','chip_port','setpoint_uL_min','notes',
      ...(prefix==='cal'?['first_uL','stable_uL','rounded_up_uL']:['time_s','mass_mg','density_g_mL','volume_uL','measured_uL_min','error_pct'])];
    const table=[header,...rows.map(r=>[r.id,r.at,r.experimentId,r.chipId,r.stepId,r.sourcePort,r.chipPort,r.flowUlMin,r.notes,
      ...(prefix==='cal'?[r.firstUl,r.stableUl,Math.ceil(r.stableUl)]:
        [r.seconds,r.massMg,r.density,r.volumeUl,rateOf(r),errorOf(rateOf(r),r.flowUlMin)])])];
    const csv='\uFEFF'+table.map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n';
    try{app.download(prefix==='cal'?'microwell-displacement.csv':'microwell-flow.csv',csv,'text/csv;charset=utf-8');}
    catch{app.showNotice('Could not export CSV. Check browser download settings.',true);}
  }
  function locks(locked=busy){
    busy=locked;
    if(!app||!context)return;
    for(const prefix of Object.keys(kinds)){
      const empty=!records(kinds[prefix]).length;
      $(prefix+'-step').disabled=busy||!stepId;
      $(prefix+'-record').disabled=busy||empty;
      $(prefix+'-delete').disabled=busy||empty;
      $(prefix+'-export').disabled=empty;
      for(const id of inputs[prefix])$(prefix+'-'+id).disabled=busy||!stepId;
      $(prefix+'-save').disabled=busy||!context[prefix+'Ready'];
    }
    $('rate-source').disabled=busy||!stepId;
    $('cal-open').disabled=busy||!stepId;
    $('cal-apply').disabled=busy||!preview?.fits||!context.ready||preview.old===preview.proposed;
  }
  function render(){
    const project=app.getProject(),steps=project.steps.filter(s=>s.type==='infuse');
    const active=app.selectedId();
    if(active!==focusId){focusId=active;if(steps.some(s=>s.id===active))stepId=active;}
    const step=currentStep()||steps[0];
    stepId=step?.id;
    const key=contextKey(step),exp=app.currentExperiment();
    const changed=context?.id!==stepId||context?.key!==key||context?.experimentId!==exp.id||context?.chipId!==exp.chipId;
    // Never silently reassign an unsaved observation to a new experiment.
    for(const prefix of Object.keys(kinds)){
      if(changed)clearFields(prefix);
      else put(prefix+'-result','');
    }
    context={id:stepId,key,experimentId:exp.id,chipId:exp.chipId,
      ready:!!step&&text(key,4096)&&!Core.validate(project).errors.length};
    const choices=steps.map(s=>[s.id,msg('Step {0} · {1} → {2}',project.steps.indexOf(s)+1,app.portName(s.sourcePort),app.portName(s.chipPort))]);
    const v=step?Core.tubingVolumes(project.hardware.tubing,step.sourcePort,step.chipPort):{};
    put('cal-draw',ul(v.intake));put('cal-delivery',ul(v.delivery));put('cal-current',ul(step?.transitionUl));
    const matched=records('flow').filter(r=>matches(r,step,key));
    const {mean,cv}=stats(matched);
    put('rate-mean',format(mean));put('rate-cv',pct(cv));
    put('rate-error',pct(mean===null?null:errorOf(mean,step.flowUlMin)));
    put('rate-count',msg('Included readings · {0} of {1}',matched.length,records('flow').length));
    for(const prefix of Object.keys(kinds)){
      options(prefix+'-step',choices.length?choices:[['','No infusion steps']],stepId);
      put(prefix+'-context',!step?'No infusion steps':msg(step.flowUlMin<60?'Setpoint {0} µL/min · Pulsed average':'Setpoint {0} µL/min',format(step.flowUlMin)));
      fillRecords(prefix,step,key,changed);
      context[prefix+'Ready']=updateInput(prefix);
    }
    locks();
  }
  function init(callbacks){
    app=callbacks;UI=root.MicrowellI18n;Core=root.MicrowellCore;msg=UI.message;
    for(const prefix of Object.keys(kinds)){
      $(prefix+'-step').addEventListener('change',()=>{stepId=$(prefix+'-step').value;render();});
      $(prefix+'-record').addEventListener('change',()=>{put(prefix+'-result','');review(prefix);});
      for(const field of [...inputs[prefix],...(prefix==='rate'?['source']:[])]){
        for(const event of ['input','change'])$(prefix+'-'+field).addEventListener(event,()=>{
          put(prefix+'-result','');
          context[prefix+'Ready']=updateInput(prefix);
        });
      }
      $(prefix+'-save').addEventListener('click',()=>save(prefix));
      $(prefix+'-delete').addEventListener('click',()=>remove(prefix));
      $(prefix+'-export').addEventListener('click',()=>exportAll(prefix));
    }
    $('cal-apply').addEventListener('click',apply);
    $('cal-open').addEventListener('click',()=>{if(!busy&&!app.isBusy()&&stepId)app.goStep(stepId);});
  }
  function selectStep(id){
    if(!app||busy||app.isBusy()||!app.getProject().steps.some(step=>step.type==='infuse'&&step.id===id))return false;
    focusId=app.selectedId();
    stepId=id;
    return true;
  }
  return Object.freeze({init,render,locks,valid,stats,selectStep});
});
