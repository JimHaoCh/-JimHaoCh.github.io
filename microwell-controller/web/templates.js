/* Local, step-only templates. Hardware, port names and confirmations stay out. */
(function () {
  'use strict';
  const KEY='microwell-step-templates-v1', Core=window.MicrowellCore, UI=window.MicrowellI18n;
  const $=id=>document.getElementById('template-'+id);
  const presets={single:'Single infusion',sequence:'Two reagents with a wait',wash:'Wash to waste',flowcheck:'Switch reagents with a manual check'};
  const fields={
    infuse:['sourcePort','chipPort','wastePort','volumeUl','transitionUl','flowUlMin','pulseVolumeUl','aspirateFlowUlMin','conditioningUl','conditioningCycles'],
    wash:['washPort','wastePort','volumeUl','cycles','aspirateFlowUlMin','flowUlMin'],
    checkpoint:['label'],
    wait:['label','durationSec']
  };
  let app,custom=[],damaged=false,deleting=false,invalid=false;
  function pickSteps(steps){
    return steps.map(s=>{
      const result={type:s.type,id:s.id};
      if(!Object.hasOwn(fields,s.type))throw new Error('Invalid template');
      for(const k of fields[s.type])if(s[k]!==undefined)result[k]=s[k];
      return result;
    });
  }
  function load(){
    try{
      const rows=JSON.parse(localStorage.getItem(KEY)||'[]');
      if(!Array.isArray(rows)||rows.some(r=>typeof r?.id!=='string'||!r.id.startsWith('tpl-')||
          typeof r.name!=='string'||!Array.isArray(r.steps)||!r.steps.length||r.steps.length>Core.LIMITS.steps))throw new Error();
      custom=rows.map(r=>({name:r.name,id:r.id,steps:pickSteps(r.steps)}));damaged=false;
    }catch{damaged=true;custom=[];}
  }
  function status(message='',error=false){
    $('status').hidden=!message;
    $('status').classList.toggle('error',error);
    UI.put($('status'),message);
  }
  function store(rows){
    try{
      if(damaged)throw new Error();
      localStorage.setItem(KEY,JSON.stringify(rows));custom=rows;return true;
    }catch{status('Templates could not be saved. Export your protocol as JSON.',true);return false;}
  }
  function choices(id){
    $('select').replaceChildren();
    for(const [key,title] of [...Object.entries(presets),...custom.map(r=>[r.id,UI.raw(r.name)])]){
      const node=document.createElement('option');node.value=key;UI.put(node,title);$('select').append(node);
    }
    $('select').value=id;
  }
  function stepsFor(id){
    const saved=custom.find(r=>r.id===id);
    if(saved)return pickSteps(saved.steps);
    const [a,wash,b]=Core.defaultProject().steps;
    const first=role=>app.getProject().ports.filter(p=>p.role===role).map(p=>p.id);
    const sources=first('reagent');
    for(const s of [a,b,wash])s.wastePort=first('waste')[0];
    wash.washPort=first('wash')[0];a.sourcePort=sources[0];b.sourcePort=sources[1];
    a.chipPort=b.chipPort=first('chip')[0];
    if(id==='wash')return [wash];
    if(id==='single')return [a];
    if(id==='flowcheck')return [a,{type:'checkpoint',id:Core.newId('checkpoint'),
      label:UI.display('Check chip filling and the next fluid path')},wash,b];
    if(id==='sequence')return [a,{type:'wait',id:Core.newId('wait'),label:UI.display('Reaction wait'),durationSec:60},b];
    return [];
  }
  function setLocked(busy){
    $('apply').disabled=busy||invalid;
    $('save').disabled=busy||damaged;
    $('delete').disabled=busy||damaged;
  }
  function preview(){
    if($('panel').hidden)return;
    deleting=false;status();UI.put($('delete'),'Delete template');
    const id=$('select').value,steps=stepsFor(id),project=app.getProject();
    const saved=custom.some(r=>r.id===id);
    $('delete').hidden=!saved;
    UI.put($('note'),saved?'Review physical ports before replacing the timeline. Undo restores the previous steps.':
      'Example values only. Check rate, displacement and port assignments before use.');
    $('preview').replaceChildren();
    const errors=Core.validate({...project,steps}).errors;
    invalid=errors.length>0;
    UI.put($('count'),UI.message('Preview · {0} steps',steps.length));
    if(invalid)status('This template does not match the current ports or capacity. Check Setup and the protocol.',true);
    else for(const s of steps){
      const row=document.createElement('li');
      const name=p=>UI.raw(app.portName(p));
      const label=s.type==='checkpoint'?UI.message('Checkpoint · {0}',UI.raw(s.label)):
        s.type==='wait'?UI.message('Wait · {0} s',s.durationSec):
        s.type==='wash'?UI.message('{0} → {1} · {2} µL × {3}',name(s.washPort),name(s.wastePort),s.volumeUl,s.cycles):
        UI.message('{0} → {1} · {2} µL + {3} µL displacement · {4} µL/min',name(s.sourcePort),name(s.chipPort),s.volumeUl,s.transitionUl,s.flowUlMin);
      UI.put(row,label);$('preview').append(row);
    }
    if(damaged)status('Local templates are unavailable. The built-in examples are still available.',true);
    setLocked(app.isBusy());
  }
  function close(){$('panel').hidden=true;deleting=false;}
  function init(callbacks){
    app=callbacks;
    document.getElementById('open-templates').addEventListener('click',()=>{
      if(app.isBusy())return;
      if(!$('panel').hidden){close();return;}
      load();choices('single');$('panel').hidden=false;preview();
    });
    $('close').addEventListener('click',close);
    $('select').addEventListener('change',preview);
    $('save').addEventListener('click',()=>{
      if(app.isBusy())return;
      const name=$('name').value.trim(),project=app.getProject();
      if(!name||name.length>64||custom.some(r=>r.name===name))return status('Enter a unique template name (1–64 characters).',true);
      if(Core.validate(project).errors.length)return status('Check the current protocol before saving it as a template.',true);
      const id=Core.newId('tpl');
      if(!store([...custom,{id,name,steps:pickSteps(project.steps)}]))return;
      $('name').value='';choices(id);preview();status('Saved in this browser.');
    });
    $('delete').addEventListener('click',()=>{
      if(app.isBusy()||$('delete').hidden)return;
      if(!deleting){deleting=true;UI.put($('delete'),'Confirm deletion');return;}
      if(store(custom.filter(r=>r.id!==$('select').value))){choices('single');preview();status('Template deleted.');}
    });
    $('apply').addEventListener('click',()=>{
      if(app.isBusy()||$('panel').hidden)return;
      const steps=stepsFor($('select').value).map(s=>({...s,id:Core.newId(s.type)}));
      if(Core.validate({...app.getProject(),steps}).errors.length){preview();return;}
      close();app.apply(steps);
    });
  }
  window.MicrowellTemplates=Object.freeze({init,preview,close,setLocked});
})();
