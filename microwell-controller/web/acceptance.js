/* Operator observations only. This workspace has no serial or run-control API. */
(function () {
  'use strict';
  const UI=window.MicrowellI18n, msg=UI.message;
  const storageKey='microwell-acceptance-v1';
  const kinds={connection:'Communication',position:'Position readback',stop:'Stop response'};
  const results={pending:'Not tested',pass:'Passed',fail:'Failed'};
  const links={unknown:'Unchecked',ok:'Reply received',fail:'Communication failed'};
  const fields=['kind','outcome','operator','notes','observed','pump-link','valve-link','position','valve','software-ms','physical-ms'];
  const $=id=>document.getElementById('accept-'+id);
  const put=(id,value)=>UI.put($(id),value);
  const value=id=>$(id).value.trim();
  const numeric=id=>$(id).validity?.badInput?NaN:value(id)===''?null:Number(value(id));
  const has=(map,key)=>Object.prototype.hasOwnProperty.call(map,key);
  const inRange=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
  const validTime=n=>n===null||(Number.isFinite(n)&&n>=0);
  const text=(s,n)=>typeof s==='string'&&s.length<=n&&!/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(s);
  let app, context, rows=[], unavailable=false, busy=false, removal=null;
  const hardware=h=>{
    // Only fields identifying the two serial endpoints are relevant here.
    const endpoint=key=>{
      const d=h[key],u=h.usbPairing?.[key];
      return {port:d.port,address:d.address,baudrate:d.baudrate,model:h[key+'Model'],
        serial:u?.serial_number??null,location:u?.location??null,vid:u?.vid??null,pid:u?.pid??null,
        hardwareId:u?.hardware_id??null};
    };
    return {pump:endpoint('pump'),valve:endpoint('valve'),paired:!!h.usbPairing};
  };
  function current(){
    const experiment=app.currentExperiment();
    return {experimentId:experiment.id,chipId:experiment.chipId,hardware:hardware(app.getProject().hardware)};
  }
  function matches(a,b){
    return a&&b&&a.experimentId===b.experimentId&&a.chipId===b.chipId&&
      JSON.stringify(a.hardware)===JSON.stringify(b.hardware);
  }
  function validation(r){
    if(!has(kinds,r.kind)||!has(results,r.outcome))return 'Choose an item and an assessment.';
    if(!text(r.experimentId,64)||!r.experimentId.trim()||!text(r.chipId,64))return 'Check the experiment and chip IDs.';
    if(!text(r.operator,64)||!r.operator.trim())return 'Enter the operator name.';
    if(!text(r.notes,500)||!r.notes&&r.outcome!=='pass')return 'Add a note for an untested or failed item.';
    const h=r.hardware;
    if(!h||![h.pump,h.valve].every(d=>d&&text(d.port,256)&&text(d.model,120)&&
        inRange(d.address,1,247)&&d.address!==127&&window.MicrowellCore.BAUDRATES.includes(d.baudrate))){
      return 'Check the device settings before saving.';
    }
    if(r.outcome==='pending')return r.observed===false?'':'Choose an item and an assessment.';
    const {pump,valve}=h;
    const same=pump.port.trim().toLowerCase()===valve.port.trim().toLowerCase();
    if(!pump.port.trim()||!valve.port.trim()||(same&&(pump.address===valve.address||pump.baudrate!==valve.baudrate))){
      return 'Check the device settings before saving.';
    }
    if(r.kind==='connection'){
      if(!has(links,r.pumpLink)||!has(links,r.valveLink)||
         (r.outcome==='pass'&&(r.pumpLink!=='ok'||r.valveLink!=='ok'))||
         (r.pumpLink==='unknown'&&r.valveLink==='unknown'))return 'Record both replies to mark communication as passed.';
    }
    if(r.kind==='position'&&((r.positionUl!==null&&!inRange(r.positionUl,0,250))||
       (r.valvePort!==null&&!inRange(r.valvePort,1,8))||
       (r.outcome==='pass'&&(r.positionUl===null||r.valvePort===null)))){
      return 'Use whole readings from 0 to 250 µL and P1 to P8. A pass requires both.';
    }
    if(r.kind==='stop'&&(!validTime(r.softwareMs)||!validTime(r.physicalMs)||
       (r.outcome==='pass'&&r.physicalMs===null))){
      return 'Use nonnegative times. A pass requires an observed physical stop time.';
    }
    return r.observed===true?'':'Confirm that you observed the physical equipment.';
  }
  function load(){
    try{
      const raw=localStorage.getItem(storageKey);
      const records=raw===null?[]:JSON.parse(raw);
      if(!Array.isArray(records)||records.some(r=>!r||!text(r.id,128)||!r.id||
         !Number.isFinite(Date.parse(r.at))||validation(r))||
         new Set(records.map(r=>r.id)).size!==records.length)throw new Error();
      rows=records;
      unavailable=false;
    }catch{
      unavailable=true; // Never replace unreadable records with an empty list.
    }
  }
  function latest(){
    const now=current();
    return Object.keys(kinds).map(kind=>rows.find(r=>r.kind===kind&&matches(r,now))?.outcome||'pending');
  }
  function summary(){
    const states=latest();
    const count=key=>states.filter(state=>state===key).length;
    return {total:states.length,passed:count('pass'),failed:count('fail'),pending:count('pending'),
      count:rows.length,unavailable};
  }
  function feedback(message,error=false){
    put('feedback',message);
    $('feedback').classList.toggle('error',error);
  }
  function changeRecords(next){
    try{
      localStorage.setItem(storageKey,JSON.stringify(next));
      rows=next;
      return true;
    }catch{
      feedback('Could not save this change. Existing records were kept.',true);
      return false;
    }
  }
  function draft(){
    const kind=value('kind'),outcome=value('outcome'),tested=outcome!=='pending';
    const r={...context,kind,outcome,operator:value('operator'),notes:value('notes'),observed:tested&&$('observed').checked};
    if(tested&&kind==='connection')Object.assign(r,{pumpLink:value('pump-link'),valveLink:value('valve-link')});
    if(tested&&kind==='position')Object.assign(r,{positionUl:numeric('position'),valvePort:numeric('valve')});
    if(tested&&kind==='stop')Object.assign(r,{softwareMs:numeric('software-ms'),physicalMs:numeric('physical-ms')});
    return r;
  }
  function refreshFields(){
    const r=draft();
    for(const kind of Object.keys(kinds))$(kind+'-group').hidden=r.outcome==='pending'||kind!==r.kind;
    $('confirm').hidden=r.outcome==='pending';
    const problem=unavailable?'Cannot read local acceptance records. Existing data was left untouched.':validation(r);
    $('save').disabled=busy||!!problem;
    feedback(problem,unavailable);
  }
  function resetReadings(){
    $('observed').checked=false;
    for(const field of ['pump-link','valve-link'])$(field).value='unknown';
    for(const field of ['position','valve','physical-ms','software-ms'])$(field).value='';
  }
  function save(){
    if(busy||app.busy())return;
    if(!matches(context,current())){render();return;}
    load();
    refreshFields();
    if($('save').disabled)return;
    const r={id:crypto.randomUUID(),at:new Date().toISOString(),...draft()};
    if(!changeRecords([r,...rows]))return;
    resetReadings();
    $('notes').value='';
    $('outcome').value='pending';
    render(r.id);
    feedback('Manual record saved. The protocol is unchanged.');
  }
  const deviceLabel=h=>msg('Pump {0} · Valve {1}',...[h.pump,h.valve].map(d=>
    UI.raw([d.port||'—','#'+d.address,d.baudrate+' Bd',d.serial,d.location].filter(Boolean).join(' · '))));
  const selected=()=>rows.find(r=>r.id===$('record').value);
  function showRecord(){
    const r=selected();
    $('detail').hidden=!r;
    removal=null;
    $('confirm-delete').hidden=true;
    if(!r)return;
    const fit=matches(r,context);
    $('match').classList.toggle('other',!fit);
    put('match',fit?'Matches this experiment and setup':'Different experiment, chip or device settings');
    put('meta',UI.lines([UI.raw([r.experimentId,r.chipId,r.operator].filter(Boolean).join(' · ')),deviceLabel(r.hardware)]));
    const unit=(v,u)=>Number.isFinite(v)?v+' '+u:'—';
    let reading='Not tested';
    if(r.outcome!=='pending'){
      if(r.kind==='connection')reading=msg('Pump {0} · Valve {1}',UI.system(links[r.pumpLink]),UI.system(links[r.valveLink]));
      if(r.kind==='position')reading=msg('Pump {0} · Valve {1}',unit(r.positionUl,'µL'),r.valvePort?'P'+r.valvePort:'—');
      if(r.kind==='stop')reading=msg('Software {0} · Physical stop {1}',unit(r.softwareMs,'ms'),unit(r.physicalMs,'ms'));
    }
    put('readings',reading);
    put('comment',UI.raw(r.notes));
  }
  function render(preferred){
    const next=current();
    const changed=context&&!matches(context,next);
    if(!context||changed){
      resetReadings();
      $('operator').value=app.currentExperiment().operator||'';
      $('notes').value='';
      $('outcome').value='pending';
    }
    context=next;
    load();
    put('experiment',msg(context.chipId?'Experiment {0} · Chip {1}':'Experiment {0}',context.experimentId,context.chipId));
    put('device',deviceLabel(context.hardware));
    const latestItems=latest();
    $('current').replaceChildren(...Object.values(kinds).map((label,index)=>{
      const row=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd');
      UI.put(dt,label);
      dd.dataset.result=latestItems[index];
      UI.put(dd,unavailable?'—':results[latestItems[index]]);
      row.append(dt,dd);
      return row;
    }));
    const retain=preferred||$('record').value;
    const options=rows.map(r=>{
      const option=document.createElement('option');
      option.value=r.id;
      UI.put(option,msg('{0} · {1} · {2} · {3}',UI.system(kinds[r.kind]),UI.system(results[r.outcome]),
        new Date(r.at).toLocaleString(),UI.raw(r.experimentId)));
      return option;
    });
    if(!rows.length){
      const option=document.createElement('option');
      option.value='';
      UI.put(option,'No manual records');
      options.push(option);
    }
    $('record').replaceChildren(...options);
    $('record').value=rows.some(r=>r.id===retain)?retain:options[0].value;
    showRecord();
    locks(app.busy());
    refreshFields();
    if(changed&&!unavailable)feedback('Setup changed. Check the current experiment before entering new observations.');
  }
  function remove(){
    if(busy||app.busy()||!removal||removal!==selected()?.id)return;
    load();
    if(unavailable){render();return;}
    if(changeRecords(rows.filter(r=>r.id!==removal)))render();
  }
  function cell(v){
    let field=String(v??'');
    if(typeof v==='string'&&/^[\s\u0000-\u001f\u200b]*[=+\-@＝＋－＠\t\r\n]/u.test(field))field="'"+field;
    return '"'+field.replace(/"/g,'""')+'"';
  }
  function exportAll(format){
    if(!rows.length)return;
    try{
      if(format==='json'){
        app.download('microwell-acceptance.json',JSON.stringify({format:'microwell-acceptance',version:1,
          exportedAt:new Date().toISOString(),records:rows},null,2));
        return;
      }
      const header=['date_utc','record_id','experiment_id','chip_id','operator','kind','outcome','physical_observation',
        'pump_link','valve_link','pump_reading_uL','valve_port','software_ms','physical_ms','notes','paired'];
      for(const role of ['pump','valve'])for(const key of ['model','port','address','baudrate','serial','location','vid','pid','hardware_id'])header.push(role+'_'+key);
      const table=[header,...rows.map(r=>[r.at,r.id,r.experimentId,r.chipId,r.operator,r.kind,r.outcome,r.observed,
        r.pumpLink,r.valveLink,r.positionUl,r.valvePort,r.softwareMs,r.physicalMs,r.notes,r.hardware.paired,
        ...[r.hardware.pump,r.hardware.valve].flatMap(d=>[d.model,d.port,d.address,d.baudrate,d.serial,d.location,d.vid,d.pid,d.hardwareId])])];
      app.download('microwell-acceptance.csv','\uFEFF'+table.map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n','text/csv;charset=utf-8');
    }catch{app.notify('Could not export records. Check browser download settings.',true);}
  }
  function locks(locked){
    busy=locked;
    if(!context)return;
    for(const id of fields)$(id).disabled=busy;
    $('save').disabled=busy||unavailable||!!validation(draft());
    $('delete').disabled=$('remove').disabled=busy||unavailable||!rows.length;
    $('record').disabled=$('csv').disabled=$('json').disabled=!rows.length;
  }
  function init(ctx){
    app=ctx;
    load();
    for(const id of fields){
      const changed=()=>{
        if(id==='kind'){resetReadings();$('outcome').value='pending';$('notes').value='';}
        if(id==='outcome')$('observed').checked=false;
        refreshFields();
      };
      $(id).addEventListener('change',changed);
      if($(id).tagName==='INPUT'&&id!=='observed')$(id).addEventListener('input',changed);
    }
    $('setup').addEventListener('click',app.setup);
    $('home').addEventListener('click',app.home);
    $('save').addEventListener('click',save);
    $('record').addEventListener('change',showRecord);
    $('remove').addEventListener('click',()=>{
      removal=selected()?.id;
      $('confirm-delete').hidden=!removal;
    });
    $('cancel').addEventListener('click',showRecord);
    $('delete').addEventListener('click',remove);
    for(const format of ['csv','json'])$(format).addEventListener('click',()=>exportAll(format));
    window.addEventListener('storage',event=>{
      if(event.key!==null&&event.key!==storageKey)return;
      if(context)render();else load();
    });
  }
  window.MicrowellAcceptance=Object.freeze({init,render,locks,summary});
})();
