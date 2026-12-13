/* Read-only draft overview. Only the existing review page can submit a job. */
(function () {
  'use strict';
  const UI=window.MicrowellI18n, Core=window.MicrowellCore;
  const {message:msg,raw,system}=UI;
  const $=id=>document.getElementById('home-'+id);
  const put=(id,value)=>UI.put($(id),value);
  const pref='microwell-start-page';
  let ctx, action, gaps={};
  const unit=n=>Number.isFinite(n)?ctx.fmt(n)+' µL':'—';
  function node(tag,cls,label){
    const el=document.createElement(tag);
    el.className=cls;
    if(label!==undefined)UI.put(el,label);
    return el;
  }
  function setRow(key,note,level){
    put(key+'-value',note);
    $(key).dataset.level=level;
  }
  function coverage(kind,label,items){
    const first=items.find(x=>!x[kind]);
    gaps[kind]=first?.step.id;
    const matched=items.filter(x=>x[kind]).length;
    const changed=items.some(x=>!x[kind]&&x[kind+'Old']);
    setRow(label,!items.length?'No infusion steps':msg(changed?'{0} / {1} matched · settings changed':'{0} / {1} steps with records',
      matched,items.length),!items.length?'neutral':matched<items.length?'check':'info');
  }
  function preparation(p,plan){
    const active=new Set(),inlets=new Set(),items=[];
    gaps={};
    if(plan){
      for(const step of p.steps){
        if(step.type==='infuse'){
          active.add(step.sourcePort);active.add(step.chipPort);inlets.add(step.chipPort);
          if(step.conditioningCycles)active.add(step.wastePort);
          const row={step};
          if(p.calibration){
            const key=ctx.routeKey(p,step);
            for(const kind of ['dead','flow']){
              const prior=p.calibration[kind].filter(r=>r.stepId===step.id);
              row[kind+'Old']=prior.length>0;
              row[kind]=prior.some(r=>r.key===key&&r.flowUlMin===step.flowUlMin&&
                r.sourcePort===step.sourcePort&&r.chipPort===step.chipPort);
            }
          }
          items.push(row);
        }else if(step.type==='wash'){
          active.add(step.washPort);active.add(step.wastePort);
        }
      }
    }
    const t=p.hardware.tubing||Core.defaultTubing();
    const missing=Array.from(active).filter(id=>t.portsCm?.[id]==null);
    if(active.size&&t.commonCm==null)missing.unshift(0);
    const count=active.size+1;
    setRow('tubing',!plan?'Check protocol first':!active.size?'No tubing used':
      msg('{0} / {1} lengths entered',count-missing.length,count),
      !plan||!active.size?'neutral':missing.length?'check':'info');
    gaps.tubing=p.steps.find(s=>s.type==='infuse'&&(missing.includes(0)||missing.includes(s.sourcePort)||missing.includes(s.chipPort))||
      s.type==='wash'&&(missing.includes(0)||missing.includes(s.washPort)||missing.includes(s.wastePort)))?.id;
    coverage('dead','dead',items);coverage('flow','flow',items);
    if(!plan)for(const k of ['dead','flow'])setRow(k,'Check protocol first','neutral');
    const accept=ctx.acceptance();
    setRow('acceptance',accept.unavailable?'Records unavailable':
      accept.failed?msg('{0} failed · {1} pending',accept.failed,accept.pending):
      msg('{0} / {1} passed · manual',accept.passed,accept.total),
      accept.failed?'bad':accept.pending||accept.unavailable?'check':'info');
    $('manual').hidden=!inlets.size;
    if(inlets.size)put('manual',msg('Verify manual priming at {0} before starting. Discharge to waste does not clear the inlet.',
      Array.from(inlets,id=>'P'+id).join(', ')));
    return {missing,items,accept};
  }
  function supplies(plan){
    const list=$('bars');list.replaceChildren();
    const rows=plan?window.MicrowellInventory.estimate(plan).filter(r=>r.planned>0):[];
    if(!rows.length)list.append(node('p','secondary',plan?'No draw or direct waste in this protocol.':'Check protocol first'));
    const peak=Math.max(0,...rows.map(r=>r.planned));
    for(const r of rows){
      const row=node('div','home-resource');
      row.dataset.role=r.role;row.dataset.level=r.state==='short'?'bad':r.state==='unknown'?'check':'info';
      const name=node('div','home-resource-name');
      name.append(node('b','',raw('P'+r.id)),node('span','',raw(r.name)));
      const track=node('div','home-track'),fill=node('span','');
      track.setAttribute('aria-hidden','true');fill.style.width=(100*r.planned/peak)+'%';track.append(fill);
      const state=r.state==='short'?msg('Short by {0}',unit(-r.free)):
        r.state==='unknown'?'Check amount':msg('Available after run {0}',unit(r.free));
      row.append(name,node('strong','',unit(r.planned)),track,node('span','home-stock-state',state));
      list.append(row);
    }
    return rows;
  }
  function brief(level,title,description,button,callback){
    $('mode').parentNode.dataset.level=level;
    put('mode',title);put('next',description);put('action',button);action=callback;
    $('action').hidden=!callback;
  }
  function render(){
    const p=ctx.getProject(),plan=ctx.compile(),s=ctx.state();
    put('experiment',ctx.experimentText(ctx.currentExperiment()));
    put('name',raw(p.name));
    put('dose',unit(plan?.totalDoseUl));put('displacement',unit(plan?.totalTransitionUl));
    put('waste',unit(plan?.totalWasteUl));put('duration',plan?ctx.clock(plan.totalSeconds):'—');
    const pulsed=p.steps.some(step=>step.type==='infuse'&&step.flowUlMin<60);
    put('timing',!plan?'Check protocol first':msg(pulsed?
      '{0} steps · Includes pulsed delivery. Valve switching and manual confirmation time excluded.':
      '{0} steps · Valve switching and manual confirmation time excluded.',p.steps.length));
    const {missing,items,accept}=preparation(p,plan);
    const rows=supplies(plan),short=rows.filter(r=>r.state==='short');
    const probes=s.probes;
    const linkFailure=probes.some(v=>['Read failed','Device error','Check device identity'].includes(v));
    setRow('connection',s.offline?'Offline editor':s.recovery?'Recovery required':
      s.hardware?'See run monitor':msg('Pump · {0} / Valve · {1}',system(probes[0]),system(probes[1])),
      s.offline?'neutral':s.recovery||linkFailure?'bad':probes.includes('Not checked')?'check':'info');
    const open=ctx.open,tools=ctx.tools;
    $('review').disabled=ctx.busy()||s.recovery||!plan;
    if(s.hardware||s.simulating){
      brief(s.unknown?'bad':'info',s.unknown?'Status unknown':s.hardware?'Hardware':'Simulation',
        'The figures below describe the draft. Check the monitor for run details.','View run',ctx.monitor);
    }else if(s.recovery){
      brief('bad','Recovery required','Check both devices before starting another run.','Check devices',ctx.recover);
    }else if(s.discovering){
      brief('neutral','Checking status','Checking the local service for an existing hardware run…','',null);
    }else if(!plan||s.limits){
      brief(!plan?'bad':'check',!plan?'Check protocol first':'Simulation only',
        !plan?'Parameters need attention. Check the protocol.':'Some settings are outside the hardware limits.',
        'Check protocol',ctx.validate);
    }else if(short.length){
      brief('bad','Insufficient capacity',msg('Check supply or waste space at {0}.',short.map(r=>'P'+r.id).join(', ')),
        'Check amounts',()=>tools('stock'));
    }else if(accept.failed){
      brief('bad','Device check failed','Review the failed check for this experiment and device setup.','Device tests',()=>open('acceptance'));
    }else if(s.unsaved){
      brief('check','Draft not saved','Export a copy to keep your changes.','Edit protocol',()=>open('protocol'));
    }else if(!s.offline&&(linkFailure||!p.hardware.pump.port||!p.hardware.valve.port||probes.includes('Not checked'))){
      brief('check','Check connections','Review the assigned serial ports and read both devices.','Open Setup',()=>open('setup'));
    }else if(missing.length){
      brief('check','Tubing incomplete',msg('Lengths needed for {0}.',missing.map(id=>id?'P'+id:UI.display('Common line')).join(', ')),
        'Enter lengths',()=>ctx.tubing(gaps.tubing));
    }else if(rows.some(r=>r.state==='unknown')){
      brief('check','Amounts to verify','Check available liquid and waste space for this run.','Check amounts',()=>tools('stock'));
    }else if(items.length&&(gaps.dead||gaps.flow)){
      const kind=gaps.dead?'dead':'flow';
      brief('check','Measurements to review','Some steps have no matching measurement records.','Flow tools',()=>ctx.calibration(kind,gaps[kind]));
    }else{
      brief('info',s.offline?'Offline editor':'Review before starting',
        'Confirm the actual tubing, fluid and device positions.','Review & run',ctx.review);
    }
  }
  function init(callbacks){
    ctx=callbacks;
    const handlers={
      plan:()=>ctx.open('protocol'),review:ctx.review,connection:()=>ctx.open('setup'),
      tubing:()=>ctx.tubing(gaps.tubing),dead:()=>ctx.calibration('dead',gaps.dead),
      flow:()=>ctx.calibration('flow',gaps.flow),acceptance:()=>ctx.open('acceptance'),
      supply:()=>ctx.tools('stock'),action:()=>action?.()
    };
    for(const [id,fn] of Object.entries(handlers))$(id).addEventListener('click',fn);
    try{$('pin').checked=localStorage.getItem(pref)==='home';}catch{/* optional preference */}
    $('pin').addEventListener('change',()=>{
      try{localStorage.setItem(pref,$('pin').checked?'home':'protocol');}
      catch{$('pin').checked=!$('pin').checked;ctx.notify('Could not save the startup page.',true);}
    });
  }
  window.MicrowellDashboard=Object.freeze({init,render,pinned:()=>$('pin').checked});
})();
