/* Browser-local snapshots of geometry only. Previewing never mutates a protocol. */
(function(){
  'use strict';
  const KEY='microwell-tube-profiles-v1';
  const Core=window.MicrowellCore, UI=window.MicrowellI18n;
  const {message:msg,raw}=UI;
  const $=id=>document.getElementById('profile-'+id);
  const ports=[undefined,1,2,3,4,5,6,7,8];
  let app,rows=[],loaded,unavailable=false,pending=null,changed=false;
  const current=()=>app.getProject().hardware.tubing||Core.defaultTubing();
  const selected=()=>rows.find(r=>r.name===$('select').value);
  const normalize=name=>name.normalize('NFKC').toLocaleLowerCase('en-US');
  const validName=name=>typeof name==='string'&&name.trim()===name&&name.length>0&&
    name.length<=64&&!/[\x00-\x1f\x7f]/.test(name);
  const length=(t,id)=>id===undefined?t.commonCm??null:t.portsCm[id]??null;
  const override=(t,id)=>id===undefined?t.commonDiameterMm:t.portsDiameterMm?.[id];
  function copy(t){
    // A profile is deliberately independent of the experiment, names and hardware.
    const result={innerDiameterMm:t.innerDiameterMm,commonCm:t.commonCm??null,portsCm:{...t.portsCm}};
    if(t.commonDiameterMm!=null)result.commonDiameterMm=t.commonDiameterMm;
    if(t.portsDiameterMm)result.portsDiameterMm={...t.portsDiameterMm};
    return result;
  }
  function status(text='',error=false){
    $('status').hidden=!text;
    $('status').classList.toggle('error',error);
    UI.put($('status'),text);
  }
  function load(){
    unavailable=false;rows=[];
    try{
      loaded=localStorage.getItem(KEY);
      const values=loaded===null?[]:JSON.parse(loaded);
      const names=new Set();
      if(!Array.isArray(values))throw new Error();
      for(const r of values){
        if(!validName(r?.name)||names.has(normalize(r.name)))throw new Error();
        Core.validateTubing(r.tubing,()=>{throw new Error();});
        names.add(normalize(r.name));
      }
      rows=values;
    }catch{
      unavailable=true;
      status('Profiles cannot be read. Existing records will not be overwritten.',true);
    }
  }
  function stillCurrent(){
    try{if(!unavailable&&localStorage.getItem(KEY)===loaded)return true;}catch{/* reload below */}
    render();
    if(!unavailable)status('Profiles changed elsewhere. Check the updated list and try again.',true);
    return false;
  }
  function store(next){
    try{
      if(!stillCurrent())return false;
      localStorage.setItem(KEY,JSON.stringify(next));
      return true;
    }catch{
      status('Could not save changes to profiles. Check browser storage and try again.',true);
      return false;
    }
  }
  function locks(busy){
    if(busy)cancel();
    const blocked=busy||unavailable||!!pending;
    $('name').disabled=blocked;
    $('save').disabled=blocked;
    $('select').disabled=busy||!rows.length;
    $('delete').disabled=blocked||!selected();
    $('apply').disabled=blocked||!changed||!selected();
    $('confirm').disabled=busy||!pending;
  }
  function cancel(){
    pending=null;
    $('prompt').hidden=true;
  }
  function showVolumes(a,b){
    const source=document.getElementById('tube-route').value;
    const outlet=document.getElementById('tube-destination').value;
    const available=!!source&&!!outlet&&document.getElementById('tube-no-route').hidden;
    UI.put($('route'),available?msg('Route comparison · P{0} → P{1}',source,outlet):'No route available');
    UI.put($('help'),available?'Choose a different port pair on the route tab. Previewing a profile does not change the draft.':
      'Assign a source and outlet in Setup to compare volumes.');
    $('comparison').hidden=$('explanation').hidden=!available;
    $('rows').replaceChildren();
    if(!available)return;
    const first=Core.tubingVolumes(a,source,outlet);
    const other=b?Core.tubingVolumes(b,source,outlet):{};
    const format=n=>n==null?'—':Math.abs(n)>0&&(Math.abs(n)<0.005||Math.abs(n)>=1e6)?n.toExponential(2):n.toFixed(2);
    for(const [key,title] of [['source',raw('A · P'+source)],['common','B · Common'],['outlet',raw('C · P'+outlet)],
       ['intake','Intake A + B'],['delivery','Delivery B + C'],['total','Total A + B + C']]){
      const x=first[key],y=other[key],delta=x==null||y==null?null:y-x;
      const tr=document.createElement('tr'),th=document.createElement('th');
      th.setAttribute('scope','row');UI.put(th,title);tr.append(th);
      for(const value of [format(x),format(y),(delta>0?'+':'')+format(delta)]){
        const cell=document.createElement('td');cell.textContent=value;tr.append(cell);
      }
      $('rows').append(tr);
    }
  }
  function showDifferences(a,b){
    const list=$('dimensions');
    list.replaceChildren();
    $('differences').hidden=!b;changed=false;
    if(!b)return;
    if(a.innerDiameterMm!==b.innerDiameterMm){
      const item=document.createElement('li');
      UI.put(item,msg('Default bore · {0} mm → {1} mm',a.innerDiameterMm,b.innerDiameterMm));
      list.append(item);
    }
    for(const id of ports){
      if(length(a,id)===length(b,id)&&(override(a,id)??null)===(override(b,id)??null))continue;
      const dimension=t=>msg('{0} mm × {1} cm',override(t,id)??msg('default {0}',t.innerDiameterMm),length(t,id)??'—');
      const item=document.createElement('li'),label=document.createElement('b');
      label.textContent=id===undefined?'B':'P'+id;
      item.append(label,UI.text(msg('{0} → {1}',dimension(a),dimension(b))));
      list.append(item);
    }
    changed=!!list.children.length;
    UI.put($('changes'),changed?'Changes across all ports · current → saved':'Matching dimensions and defaults.');
  }
  function preview(){
    cancel();
    const a=current(),b=selected()?.tubing;
    showVolumes(a,b);showDifferences(a,b);locks(app.isBusy());
  }
  function render(name=$('select').value){
    status();load();
    $('select').replaceChildren();
    for(const r of rows.length?rows:[null]){
      const option=document.createElement('option');
      option.value=r?.name||'';
      UI.put(option,r?raw(r.name):'No saved profiles');
      $('select').append(option);
    }
    $('select').value=rows.find(r=>r.name===name)?.name||rows[0]?.name||'';
    preview();
  }
  function save(){
    if(app.isBusy()||unavailable||pending)return;
    const name=$('name').value.trim();
    if(!validName(name)||rows.some(r=>normalize(r.name)===normalize(name))){
      status('Enter a unique profile name (1–64 characters).',true);return;
    }
    if(!store([...rows,{name,tubing:copy(current())}]))return;
    $('name').value='';
    render(name);
    if(!unavailable)status(msg('Saved “{0}” in this browser.',raw(name)));
  }
  function request(action){
    const row=selected();
    if(app.isBusy()||pending||!row||!stillCurrent()||(action==='apply'&&!changed))return;
    status();
    pending={action,row,previous:JSON.stringify(current())};
    $('prompt').hidden=false;
    const apply=action==='apply';
    UI.put($('question'),msg(apply?
      'Replace all tubing dimensions with “{0}”, including blank lengths? This also affects ports outside the displayed route. Undo restores the current settings.':
      'Delete “{0}” from this browser? This cannot be undone. The current tubing stays unchanged.',raw(row.name)));
    UI.put($('confirm'),apply?'Confirm application':'Confirm deletion');
    $('confirm').className=apply?'primary':'danger';
    locks(false);
  }
  function confirm(){
    if(!pending||app.isBusy()||!stillCurrent())return;
    const {action,row,previous}=pending;
    if(row!==selected()||previous!==JSON.stringify(current())){render();return;}
    cancel();
    if(action==='delete'){
      if(!store(rows.filter(r=>r!==row))){locks(app.isBusy());return;}
      render();
      if(!unavailable)status('Profile deleted. Current tubing is unchanged.');
    }else{
      app.applyTubing(copy(row.tubing));
      render(row.name);
      if(!unavailable)status('Profile applied. Check the tubing and review calibration before running.');
    }
  }
  function init(callbacks){
    app=callbacks;
    $('save').addEventListener('click',save);
    $('select').addEventListener('change',()=>{status();preview();});
    $('apply').addEventListener('click',()=>request('apply'));
    $('delete').addEventListener('click',()=>request('delete'));
    $('confirm').addEventListener('click',confirm);
    $('cancel').addEventListener('click',()=>{cancel();locks(app.isBusy());});
  }
  window.MicrowellTubeProfiles=Object.freeze({init,render,locks});
})();
