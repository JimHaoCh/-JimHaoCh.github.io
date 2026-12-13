/* Geometry-only tubing editor. Both views edit the same physical lines. */
(function () {
  'use strict';
  const Core=window.MicrowellCore, UI=window.MicrowellI18n, Profiles=window.MicrowellTubeProfiles;
  const {message:msg,raw,system,put,attr}=UI;
  const $=id=>document.getElementById(id);
  const presets=['0.3','0.5','0.8'];
  const views=['route','all','profiles'];
  const rows=[],pickers=new Map(),rateLabels=[];
  let ctx,view='route',pendingReset=null;
  const current=()=>ctx.getProject().hardware.tubing||Core.defaultTubing();
  const copy=t=>JSON.parse(JSON.stringify(t));
  function node(tag,cls,text){
    const n=document.createElement(tag);
    if(cls)n.className=cls;
    if(text!==undefined)put(n,text);
    return n;
  }
  function selectView(next){
    view=next;
    for(const key of views){
      $('tube-tab-'+key).setAttribute('aria-pressed',String(key===view));
      $('tube-'+key+'-panel').hidden=key!==view;
    }
    for(const id of ['tube-tools','tube-prime-open'])$(id).hidden=view!=='route';
    cancelReset();
    if(view==='all'&&!rows.length)buildRows();
  }
  // Presets are shortcuts on the numeric field. Explicitly choosing the
  // current default stores that number; clearing restores inheritance.
  function register(input,key,kind,title){
    const field={input,key,kind};
    input.addEventListener('input',()=>edit(field,false));
    input.addEventListener('change',()=>edit(field,true));
    if(kind==='length')return;
    const group=node('span','bore-field'),select=node('select','bore-preset');
    select.id=input.id+'-preset';
    select.setAttribute('data-edit','');
    attr(select,'aria-label',msg('Choose bore · {0}',title));
    attr(select,'title','Choose a standard bore or enter a custom value');
    const options=kind==='default'?[]:[['','Use default']];
    for(const mm of presets)options.push([mm,raw(mm+' mm')]);
    options.push(['custom','Custom…']);
    for(const [value,label] of options){
      const option=node('option','',label);option.value=value;select.append(option);
    }
    const parent=input.parentNode;
    const children=Array.from(parent.childNodes).map(n=>n===input?group:n);
    parent.replaceChildren(...children);
    group.append(input,select);
    pickers.set(input.id,select);
    select.addEventListener('change',()=>{
      if(ctx.isBusy()){ctx.renderTubing();return;}
      if(select.value==='custom'){
        sync(input);
        input.focus();input.select?.();
        return;
      }
      input.value=select.value;
      edit(field,true);
    });
  }
  function sync(input){
    const str=input.value;
    pickers.get(input.id).value=str===''?'':(presets.includes(str)?str:'custom');
  }
  function update(t,field,value){
    const key=typeof field.key==='function'?field.key():field.key;
    if(field.kind==='default')t.innerDiameterMm=value;
    else if(field.kind==='length'){
      if(key==='common')t.commonCm=value;
      else t.portsCm[key]=value;
    }else if(key==='common'){
      if(value==null)delete t.commonDiameterMm;
      else t.commonDiameterMm=value;
    }else if(value==null){
      delete t.portsDiameterMm?.[key];
      if(!Object.keys(t.portsDiameterMm||{}).length)delete t.portsDiameterMm;
    }else (t.portsDiameterMm??={})[key]=value;
  }
  function edit(field,commit){
    if(ctx.isBusy()){ctx.renderTubing();return;}
    cancelReset();
    const t=copy(current()),input=field.input;
    const value=input.validity?.badInput?NaN:input.value===''?null:Number(input.value);
    update(t,field,value);
    let error='';
    Core.validateTubing(t,(_,message)=>{error=message;});
    const all=input.id.startsWith('tube-all-');
    if(!commit){
      if(all){
        drawRows(t,false);
        put($('tube-all-status'),'');
        setError(true,error);
      }else{
        put($('tube-saved'),'');
        ctx.drawTubing(t,error);
      }
      return;
    }
    if(error){
      ctx.renderTubing();
      setError(all,msg('{0} Previous value restored.',system(error)));
    }else if(JSON.stringify(ctx.getProject().hardware.tubing)===JSON.stringify(t))ctx.renderTubing();
    else ctx.applyTubing(t);
  }
  function setError(all,message){
    const el=$(all?'tube-all-error':'tube-error');
    el.hidden=!message;put(el,message);
  }
  function buildRows(){
    for(const key of ['common','1','2','3','4','5','6','7','8']){
      const row=node('div','tube-all-row'),title=node('div','line-title');
      const code=key==='common'?'COM':'P'+key;
      const label=node('span',''),length=node('input'),id=node('input');
      const rate=node('strong'),volume=node('strong'),base='tube-all-'+key+'-';
      title.append(node('b','',raw(code)),label);
      row.append(title);
      for(const [control,suffix,caption] of [[length,'length','Length (cm)'],[id,'id','ID (mm)'],[rate,'rate','Volume per cm (µL)'],[volume,'volume','Volume (µL)']]){
        const cell=node('div','line-'+suffix);
        control.id=base+suffix;
        cell.append(node('span','line-caption',caption),control);row.append(cell);
        if(control===length||control===id){
          control.type='number';
          for(const [k,v] of Object.entries({'inputmode':'decimal',min:'0',step:'any','data-edit':'','aria-describedby':'tube-all-error'}))control.setAttribute(k,v);
          attr(control,'aria-label',msg('{0} · {1}',raw(code),system(caption)));
          control.disabled=ctx.isBusy();
          register(control,key,suffix,raw(code));
          if(control===id)pickers.get(control.id).disabled=ctx.isBusy();
          else control.setAttribute('placeholder','—');
        }
      }
      $('tube-all-rows').append(row);
      rows.push({key,label,length,id,rate,volume});
    }
  }
  function perCm(d){
    const n=Core.tubingPerCm(d);
    return n===null?'—':n<0.0001||n>1e6?n.toExponential(3):n.toFixed(4);
  }
  function rates(t,source,outlet){
    const unit=perCm(t.innerDiameterMm);
    put($('tube-rate'),raw(unit==='—'?'—':unit+' µL/cm'));
    const ids=[source,undefined,outlet];
    for(const [i,id] of ids.entries()){
      const d=Core.tubingDiameter(t,id);
      put(rateLabels[i],raw('ABC'[i]+' · '+perCm(d)+' µL/cm'));
      // Schematic weight only. A/B/C colours keep their original meanings.
      const w=d>=0.8?'5px':d>=0.5?'3.5px':'2px';
      for(const line of document.querySelectorAll('.tube-line.leg-'+'abc'[i]+' i'))line.style.height=w;
    }
  }
  function drawRows(t,refresh){
    let count=0;
    if(refresh){
      $('tube-all-default').value=t.innerDiameterMm;
      sync($('tube-all-default'));
    }
    for(const {key,label,length,id,rate,volume} of rows){
      const common=key==='common',port=common?null:ctx.getProject().ports.find(p=>p.id===Number(key));
      const cm=common?t.commonCm:t.portsCm[key],override=common?t.commonDiameterMm:t.portsDiameterMm?.[key];
      const d=Core.tubingDiameter(t,common?undefined:key);
      if(refresh){
        put(label,common?'Common line':raw(port?.name||'—'));
        length.value=cm??'';id.value=override??'';sync(id);
      }
      attr(id,'placeholder',raw(t.innerDiameterMm>0?String(t.innerDiameterMm):'—'));
      const v=Core.segmentVolume(Core.tubingPerCm(d),cm);
      if(v!==null)count++;
      put(rate,raw(perCm(d)));put(volume,raw(ctx.tubeNumber(v)));
    }
    put($('tube-count'),msg('{0} / 9 lengths entered · Blank IDs use the default.',count));
  }
  function cancelReset(){
    pendingReset=null;
    $('tube-reset-question').hidden=true;
  }
  function locks(busy){
    if(busy)cancelReset();
    $('tube-reset-open').disabled=busy||!Core.hasSegmentDiameters(ctx.getProject());
    Profiles.locks(busy);
  }
  function render(){
    const t=current();
    cancelReset();
    for(const id of ['tube-id','tube-source-id','tube-common-id','tube-outlet-id'])sync($(id));
    const notices=$('tube-cal-review');
    notices.replaceChildren();
    ctx.checkMeasurements(notices);
    notices.hidden=!notices.children.length;
    if(view==='all'){
      drawRows(t,true);
      setError(true,'');
      put($('tube-all-status'),ctx.unsaved()?'Draft not saved. Check the protocol or export JSON.':
        Core.hasSegmentDiameters(ctx.getProject())?'Individual diameters require v0.2.0 or later to open this protocol.':'');
    }
    if(view==='profiles')Profiles.render();
    locks(ctx.isBusy());
  }
  function init(app){
    ctx=app;
    Profiles.init(ctx);
    for(const name of views)$('tube-tab-'+name).addEventListener('click',()=>{
      if(name===view)return;
      selectView(name);ctx.renderTubing();
    });
    for(const id of ['tube-id','tube-all-default'])register($(id),null,'default',system('Default ID (mm)'));
    for(const [i,name] of ['source','common','outlet'].entries()){
      const key=name==='common'?'common':()=>$(name==='source'?'tube-route':'tube-destination').value;
      register($('tube-'+name),key,'length');
      register($('tube-'+name+'-id'),key,'id',raw('ABC'[i]));
      const tag=node('span','leg-'+'abc'[i]);
      $('tube-conversion').append(tag);rateLabels.push(tag);
    }
    $('tube-reset-open').addEventListener('click',()=>{
      if(ctx.isBusy()||!Core.hasSegmentDiameters(ctx.getProject()))return;
      pendingReset=JSON.stringify(current());
      put($('tube-reset-info'),msg('Use {0} mm for P1–P8 and the common line? Individual bores will be cleared. Lengths will be kept.',String(current().innerDiameterMm)));
      $('tube-reset-question').hidden=false;
    });
    $('tube-reset-cancel').addEventListener('click',cancelReset);
    $('tube-reset-confirm').addEventListener('click',()=>{
      if(ctx.isBusy()||view!=='all'||pendingReset!==JSON.stringify(current()))return;
      const t=copy(current());cancelReset();
      delete t.portsDiameterMm;delete t.commonDiameterMm;
      let error='';
      Core.validateTubing(t,(_,message)=>{error=message;});
      if(error){setError(true,error);return;}
      ctx.applyTubing(t);
    });
  }
  window.MicrowellTubing=Object.freeze({init,render,selectView,locks,rates});
})();
