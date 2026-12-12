/* Per-job estimates from the planner. No persistent deductions or device commands. */
(function(root, factory){
  'use strict';
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.MicrowellInventory=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(){
  'use strict';
  const isObject=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
  const roles=['reagent','wash','waste'];
  const amount=x=>Number.isFinite(x)&&x>=0&&x<=Number.MAX_SAFE_INTEGER;
  const validName=x=>typeof x==='string'&&x.length<=64&&x.trim()!==''&&!/[\ud800-\udfff]/u.test(x);
  function valid(inventory){
    if(!isObject(inventory))return false;
    return Object.entries(inventory).every(([key,row])=>
      /^[1-8]$/.test(key)&&isObject(row)&&Object.keys(row).length===4&&
      ['name','role','availableUl','reserveUl'].every(k=>Object.hasOwn(row,k))&&
      validName(row.name)&&roles.includes(row.role)&&
      (row.availableUl===null||amount(row.availableUl))&&
      (row.reserveUl===null||(row.role!=='waste'&&amount(row.reserveUl))));
  }
  function budget(compiled){
    const totals={...compiled.perPortConsumption};
    for(const action of compiled.actions){
      if(action.type==='dispense'&&['prime','conditioning','wash'].includes(action.phase)){
        totals[action.portId]=(totals[action.portId]||0)+action.volumeUl;
      }
    }
    return totals;
  }
  function matches(entry,port){
    return Boolean(entry&&entry.name===port.name&&entry.role===port.role);
  }
  // Forecast a single compiled job, optionally followed by one more planned job.
  // Only the submitted job is checked for a blocking shortfall.
  function estimate(compiled,additional){
    const snapshot=compiled.projectSnapshot;
    const totals=budget(compiled), extra=additional?budget(additional):{};
    return snapshot.ports.filter(p=>roles.includes(p.role)).map(port=>{
      const stored=snapshot.inventory?.[port.id];
      const stale=Boolean(stored&&!matches(stored,port));
      const entry=stale?null:stored;
      const available=entry?.availableUl??null, reserve=entry?.reserveUl??0;
      const planned=(totals[port.id]||0)+(extra[port.id]||0);
      const left=available===null?null:available-planned;
      const free=available===null?null:available-reserve-planned;
      const state=!planned?'unused':free===null?'unknown':free<0?'short':'ok';
      return {id:port.id,role:port.role,name:port.name,available,reserve,planned,left,free,state,stale};
    });
  }
  function check(compiled){
    const project=compiled?.projectSnapshot;
    if(!project||!Array.isArray(project.ports)||!Array.isArray(compiled.actions)||!compiled.perPortConsumption)return false;
    if(!Object.hasOwn(project,'inventory'))return true;
    return valid(project.inventory)&&!estimate(compiled).some(row=>row.state==='short');
  }

  let app,Core,UI,msg,busy=false,portSignature;
  const $=key=>document.getElementById('stock-'+key);
  const number=n=>{
    if(n===null)return '—';
    if(n!==0&&(Math.abs(n)<0.001||Math.abs(n)>1e7))return n.toExponential(3);
    return app.fmt(n);
  };
  function element(tag,cls,text){
    const node=document.createElement(tag);
    if(cls)node.className=cls;
    if(text!==undefined)UI.put(node,text);
    return node;
  }
  function input(port,field,title){
    const id='stock-'+field+'-'+port.id,label=element('label'),control=element('input');
    label.setAttribute('for',id);control.id=id;
    control.type='number';control.min='0';control.max=String(Number.MAX_SAFE_INTEGER);control.step='any';
    control.setAttribute('inputmode','decimal');control.setAttribute('data-edit','');
    UI.attr(control,'aria-label',msg('{0} · {1} (µL)',UI.raw(app.portName(port.id)),UI.system(title)));
    control.setAttribute('placeholder',field==='reserve'?'0':'—');
    control.addEventListener('change',()=>commit(control,port.id,field));
    label.append(element('span','stock-caption',title),control);
    return label;
  }
  function cell(port,key,title){
    const node=element('div','stock-'+key);
    const value=element('strong','stock-data');value.id='stock-'+key+'-'+port.id;
    node.append(element('span','stock-caption',title),value);
    if(key==='balance'){
      const bar=element('span','stock-bar');bar.id='stock-bar-'+port.id;
      bar.setAttribute('aria-hidden','true');bar.append(element('i'));node.append(bar);
    }
    return node;
  }
  function createRow(port){
    const waste=port.role==='waste';
    const row=element('div','stock-row stock-grid'+(waste?' waste':''));
    row.id='stock-row-'+port.id;
    const name=element('div','stock-name');
    name.append(element('span',null,'P'+port.id),element('strong',null,UI.raw(port.name)));
    row.append(name,input(port,'available',waste?'Waste space':'Current'),
      waste?element('span','stock-blank','—'):input(port,'reserve','Keep in bottle'),
      cell(port,'demand',waste?'Direct waste':'Planned draw'),cell(port,'left',waste?'Space left':'After run'),
      cell(port,'balance',waste?'Waste check':'Usable balance'));
    return row;
  }
  function commit(control,id,field){
    if(busy||app.isBusy())return;
    const project=app.getProject(),port=project.ports.find(p=>p.id===id);
    const key=field+'Ul',entry=project.inventory?.[id];
    const previous=matches(entry,port)?entry:null;
    const value=control.value===''?null:Number(control.value);
    if(control.validity?.badInput||(value!==null&&!amount(value))||!validName(port.name)){
      control.value=previous?.[key]??'';
      UI.put($('error'),!validName(port.name)?'Set a valid port name in Setup first.':
        'Enter a nonnegative volume or leave the field blank. Previous value restored.');
      $('error').hidden=false;
      return;
    }
    $('error').hidden=true;
    app.mutate(()=>{
      const next={name:port.name,role:port.role,availableUl:null,reserveUl:null,...previous,[key]:value};
      const inventory={...project.inventory,[id]:next};
      if(next.availableUl===null&&next.reserveUl===null)delete inventory[id];
      if(Object.keys(inventory).length)project.inventory=inventory;
      else delete project.inventory;
    });
  }
  function forecast(){
    try{return Core.compile(app.getProject());}catch{return null;}
  }
  function state(rows){
    return ['short','unknown','ok'].find(s=>rows.some(row=>row.state===s))||'unused';
  }
  function summary(rows){
    const used=rows.filter(r=>r.planned>0);
    const short=used.filter(r=>r.state==='short').length;
    const unknown=used.filter(r=>r.state==='unknown').length;
    if(!used.length)return 'No draw or direct waste in this protocol.';
    if(short||unknown)return msg('Shortfalls {0} · Unchecked {1}',short,unknown);
    return 'Entered volumes cover this plan.';
  }
  function render(){
    const project=app.getProject();
    const ports=project.ports.filter(port=>roles.includes(port.role));
    // Keep input nodes stable across native blur/change → click and keyboard tabbing.
    const signature=JSON.stringify(ports.map(port=>[port.id,port.role,port.name]));
    if(signature!==portSignature){
      $('lines').replaceChildren(...ports.map(createRow));
      portSignature=signature;
    }
    const compiled=forecast(),rows=compiled?estimate(compiled):[];
    $('summary').dataset.state=state(rows);
    UI.put($('summary'),compiled?summary(rows):'Check the protocol to see planned volumes.');
    $('error').hidden=true;
    for(const port of ports){
      const id=port.id,row=rows.find(r=>r.id===id),entry=project.inventory?.[id];
      const stored=matches(entry,port)?entry:null;
      const input=$('available-'+id);
      input.value=stored?.availableUl??'';
      if(port.role!=='waste')$('reserve-'+id).value=stored?.reserveUl??'';
      $('row-'+id).dataset.state=row?.state||'unused';
      UI.put($('demand-'+id),number(row?.planned??null));
      UI.put($('left-'+id),number(row?.left??null));
      let label='—';
      if(row?.stale)label='Port changed · re-enter';
      else if(row?.state==='unknown')label='Check manually';
      else if(row?.state==='short')label=msg('Short {0} µL',number(-row.free));
      else if(row?.state==='ok')label=msg('{0} µL free',number(row.free));
      else if(row)label='Not used';
      UI.put($('balance-'+id),label);
      const bar=$('bar-'+id);
      bar.hidden=row?.state!=='ok'||!row.available;
      if(!bar.hidden)bar.firstChild.style.width=Math.max(0,Math.min(100,100*row.free/row.available))+'%';
    }
    locks(busy);
  }
  function locks(locked){
    busy=Boolean(locked);
    for(const input of $('lines').querySelectorAll('input'))input.disabled=busy;
  }
  function listShort(rows){
    return rows.filter(r=>r.state==='short').map(r=>msg('P{0} · short {1} µL',r.id,number(-r.free)));
  }
  function banner(key,compiled){
    const box=$(key);
    box.hidden=true;box.replaceChildren();box.dataset.state='unused';
    if(!compiled)return false;
    const rows=estimate(compiled),used=rows.filter(r=>r.planned>0);
    if(!used.length)return true;
    const details=element('div');
    box.classList.add('stock-banner');
    box.hidden=false;
    box.dataset.state=state(rows);
    details.append(element('strong',null,summary(rows)));
    for(const warning of listShort(used))details.append(element('p',null,warning));
    const unknown=used.filter(r=>r.state==='unknown').map(r=>'P'+r.id);
    if(unknown.length)details.append(element('p',null,msg('Verify manually · {0}',unknown.join(', '))));
    if(key==='prime'){
      const protocol=forecast();
      if(protocol){
        const combined=estimate(compiled,protocol);
        for(const r of combined){
          const prime=used.find(item=>item.id===r.id);
          if(!prime)continue;
          details.append(element('p',null,msg('P{0} · Prime {1} + protocol {2} = {3} µL',
            r.id,number(prime.planned),number(r.planned-prime.planned),number(r.planned))));
        }
        const short=listShort(combined);
        if(short.length)details.append(element('p','pulse-warning',msg('Combined plan needs more · {0}',UI.lines(short))));
      }
      details.append(element('p',null,'Only this priming job is checked for start. Update the amounts before running the protocol.'));
    }else{
      for(const r of used.filter(r=>r.state==='ok')){
        details.append(element('p',null,msg('P{0} · {1} µL free after this job',r.id,number(r.free))));
      }
      details.append(element('p',null,'Check current amounts after any priming or previous run. No automatic deductions.'));
    }
    const edit=element('button',null,'Edit amounts');
    edit.type='button';edit.id='stock-edit-'+key;
    edit.addEventListener('click',()=>{if(!app.isBusy())app.goStock();});
    box.append(details,edit);
    return check(compiled);
  }
  function init(callbacks){
    app=callbacks;Core=window.MicrowellCore;UI=window.MicrowellI18n;msg=UI.message;
    portSignature=null;
  }
  return Object.freeze({valid,check,estimate,init,render,locks,review:c=>banner('review',c),prime:c=>banner('prime',c)});
});
