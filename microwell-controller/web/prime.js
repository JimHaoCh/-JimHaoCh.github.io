/* Preparation is an independent job. Never insert these moves into the timeline. */
(function () {
  'use strict';
  const Core=window.MicrowellCore, UI=window.MicrowellI18n, msg=UI.message;
  const $=key=>document.getElementById('prime-'+key);
  const checks=['route','zero','waste'];
  const offline=location.protocol==='file:';
  let supplyReady=true;
  let app, current=null, busy=false, recovery=false, basis=null;
  const openNow=()=>!$('panel').hidden;
  const input=key=>$(key).value===''?null:Number($(key).value);
  function reset(){
    for(const key of checks)$('ack-'+key).checked=false;
  }
  function locks(locked=busy, recovering=recovery){
    busy=locked;recovery=recovering;
    if(!openNow())return;
    $('copy').disabled=busy||!basis||basis<0;
    $('simulate').disabled=busy||!current;
    for(const key of checks)$('ack-'+key).disabled=busy||offline||recovery||!current;
    $('start').disabled=busy||!supplyReady||offline||recovery||!current||checks.some(key=>!$('ack-'+key).checked);
    UI.put($('status'),recovery?'Recovery is required before starting another run.':
      !current?'Review the volumes above.':!supplyReady?'Check the available supply and waste space.':checks.every(key=>$('ack-'+key).checked)?'Ready for operator start.':'Confirm all three items to enable hardware priming.');
  }
  function makeStep(){
    return {id:'prime-1',type:'prime',sourcePort:input('source'),wastePort:8,
      volumeUl:input('total'),strokeUl:input('limit'),flowUlMin:input('rate')};
  }
  function render(){
    reset();
    const project=app.getProject(),step=makeStep(),cap=project.hardware.usableCapacityUl;
    const t=project.hardware.tubing||Core.defaultTubing();
    const v=Core.tubingVolumes(t,step.sourcePort,8);
    basis=v.intake;
    if(step.sourcePort)app.drawValve('draw',step.sourcePort);
    app.drawValve('purge',8);
    const name=id=>UI.raw(app.portName(id));
    UI.put($('draw-name'),step.sourcePort?msg('{0} → Pump',name(step.sourcePort)):'No suitable source');
    UI.put($('waste-name'),msg('Pump → {0}',name(8)));
    UI.put($('geometry'),basis===null?'—':basis.toFixed(2)+' µL');
    UI.put($('dimensions'),basis===null?'Measure A and B on the Tubing page or enter a total below.':
      msg('A {0} cm (ID {1} mm) + B {2} cm (ID {3} mm)',t.portsCm[step.sourcePort],
          Core.tubingDiameter(t,step.sourcePort),t.commonCm,Core.tubingDiameter(t)));
    UI.put($('copy'),basis>0?msg('Use {0} µL (round up)',Math.ceil(basis)):'Use estimate rounded up to 1 µL');
    UI.put($('max'),msg('Up to {0} µL per stroke · 100 strokes maximum. Same rate in both directions.',Math.floor(cap||0)));
    let error='';
    current=null;
    try{current=Core.compilePrime(project,step);}
    catch(e){error=e.message;}
    const empty=step.volumeUl===null && !$('total').validity?.badInput && error==='Priming total must be a positive whole number of µL within 100 strokes.';
    $('error').hidden=!error||empty;
    UI.put($('error'),error);
    $('strokes').replaceChildren();
    $('advice').hidden=true;
    $('once').hidden=!current;
    if(!current){
      UI.put($('summary'),empty?'Enter the total draw to preview each stroke.':'Check the priming settings.');
      UI.put($('time'),'');
    }else{
      const {strokes,totalSeconds}=current;
      UI.put($('summary'),msg('{0} strokes · {1} µL to P8',strokes.length,step.volumeUl));
      UI.put($('time'),msg('Pump motion ≈ {0}',app.clock(totalSeconds)));
      strokes.forEach((value,index)=>{
        const item=document.createElement('li'),number=document.createElement('span'),amount=document.createElement('strong'),bar=document.createElement('i');
        number.textContent=String(index+1).padStart(2,'0');
        amount.textContent=value+' µL';
        bar.style.width=(value/step.strokeUl*100)+'%';
        item.append(number,amount,bar);$('strokes').append(item);
      });
      let advice='';
      if(v.common!==null&&v.common>=Math.min(step.strokeUl,step.volumeUl))
        advice='No stroke exceeds the common-line volume. Repeating short strokes may leave air in that line.';
      else if(basis!==null&&step.volumeUl<basis)
        advice='The total is below the estimated source and common line volume. Check the priming plan.';
      $('advice').hidden=!advice;
      UI.put($('advice'),advice);
    }
    supplyReady=window.MicrowellInventory.prime(current);
    locks();
  }
  function open(previous=null){
    const project=app.getProject(),route=document.getElementById('tube-route').value;
    const sources=project.ports.filter(p=>p.id>=2&&p.id<=7&&['reagent','wash'].includes(p.role));
    $('source').replaceChildren(...sources.map(p=>{
      const option=document.createElement('option');option.value=p.id;
      UI.put(option,UI.raw(app.portName(p.id)));return option;
    }));
    $('source').value=sources.some(p=>p.id===Number(route))?route:String(sources[0]?.id||'');
    $('limit').max=String(Math.floor(project.hardware.usableCapacityUl||0));
    $('limit').value=$('limit').max;
    $('total').value='';
    $('rate').value='60';
    if(previous&&sources.some(p=>p.id===previous.sourcePort)){
      $('source').value=String(previous.sourcePort);
      $('total').value=previous.volumeUl;$('limit').value=previous.strokeUl;
      $('rate').value=String(previous.flowUlMin);
    }
    document.getElementById('tube-measure').hidden=true;
    $('panel').hidden=false;
    $('offline').hidden=!offline;$('hardware').hidden=offline;
    render();
    $('panel').scrollIntoView({block:'start'});
  }
  function close(){
    reset();current=null;
    $('panel').hidden=true;
    document.getElementById('tube-measure').hidden=false;
  }
  function submit(hardware){
    if(!openNow()||busy||!current||app.isBusy())return;
    if(hardware&&($('start').disabled||offline||recovery||checks.some(key=>!$('ack-'+key).checked)))return;
    // Check the exact plan that was visible when the operator reviewed it.
    let fresh;
    try{fresh=Core.compilePrime(app.getProject(),makeStep());}catch{render();return;}
    if(JSON.stringify(current.projectSnapshot)!==JSON.stringify(fresh.projectSnapshot)){
      render();return;
    }
    reset();locks();
    if(hardware)return app.start(fresh.projectSnapshot,{primeRouting:true,primeZero:true,primeWaste:true});
    return app.simulate(fresh);
  }
  function init(callbacks){
    app=callbacks;
    document.getElementById('tube-prime-open').addEventListener('click',()=>open());
    $('back').addEventListener('click',close);
    $('setup').addEventListener('click',app.setup);
    $('source').addEventListener('change',()=>{$('total').value='';render();});
    $('rate').addEventListener('change',render);
    for(const key of ['total','limit'])for(const event of ['input','change'])$(key).addEventListener(event,render);
    $('copy').addEventListener('click',()=>{if(basis>0&&!busy){$('total').value=String(Math.ceil(basis));render();}});
    for(const key of checks)$('ack-'+key).addEventListener('change',()=>locks());
    $('simulate').addEventListener('click',()=>submit(false));
    $('start').addEventListener('click',()=>submit(true));
  }
  window.MicrowellPrime=Object.freeze({init,locks,open,close,reset,openNow});
})();
