/* The master and PFL mixes share one audio clock but have separate sinks. */
class AudioRouting {
 constructor(){
  this.preferences={master:"default",cue:"none",volume:80,blend:0};
  try{Object.assign(this.preferences,JSON.parse(localStorage.getItem("pulse-audio-routing")||"{}"));}catch{}
  this.preferences.master=this.preferences.master||"default";
  this.preferences.cue=this.preferences.cue||"none";
  this.preferences.volume=this.percent(this.preferences.volume,80);
  this.preferences.blend=this.percent(this.preferences.blend,0);
  this.devices=[];this.visibilityLimited=true;this.pfl={a:false,b:false};this.masterActual="default";this.cueActual="none";
  this.masterMode="direct";this.routePromise=Promise.resolve();this.refreshId=0;
 }
 percent(value,fallback){const n=Number(value);return Number.isFinite(n)?Math.max(0,Math.min(100,n)):fallback;}
 element(id){return document.getElementById(id);}
 store(){try{localStorage.setItem("pulse-audio-routing",JSON.stringify(this.preferences));}catch{}}
 sinkId(id){return id==="default"?"":id;}
 device(id){return this.devices.find(d=>d.deviceId===id);}
 available(id){return id==="default"||id==="none"||this.visibilityLimited||!!this.device(id);}
 name(id){return id==="default"?"系统默认":id==="none"?"关闭监听":this.device(id)?.displayName||(this.visibilityLimited?"所选设备":"设备不可用");}
 alias(id){return id==="default"||id==="communications";}
 sameOutput(a,b){
  if(a===b)return true;
  if(a==="none"||b==="none")return false;
  const first=this.device(a),second=this.device(b);
  // Windows exposes both the default alias and the underlying endpoint ID.
  if(this.alias(a)||this.alias(b)){
   if(first?.groupId&&first.groupId===second?.groupId)return true;
   const normalize=value=>(value||"").replace(/^\s*(default|communications|默认|通信)?\s*[-–—:]\s*/i,"").trim().toLowerCase();
   const left=normalize(first?.label),right=normalize(second?.label);
   return !!left&&left===right;
  }
  return false;
 }
 uncertainOutput(a,b){
  if(a==="none"||b==="none"||(!this.alias(a)&&!this.alias(b)))return false;
  const first=this.device(a),second=this.device(b);
  return !(first?.groupId&&second?.groupId)&&!(first?.label&&second?.label);
 }
 status(message,error=false){
  const label=this.element("audio-device-status");if(label){label.textContent=message;label.classList.toggle("error",error);}
 }
 cueStatus(message,error=false){
  const label=this.element("cue-routing-status");if(label){label.textContent=message;label.title=message;label.classList.toggle("error",error);}
 }
 renderChoices({master=this.preferences.master,cue=this.preferences.cue}={}){
  for(const [id,value,isCue] of [["master-device",master,false],["cue-device",cue,true]]){
   const select=this.element(id);if(!select)continue;
   select.replaceChildren();
   const add=(key,label)=>{const option=document.createElement("option");option.value=key;option.textContent=label;select.append(option);};
   if(isCue)add("none","不启用耳机监听");
   add("default","系统默认输出"+(this.device("default")?.label?" · "+this.device("default").label:""));
   for(const device of this.devices)if(device.deviceId!=="default")add(device.deviceId,device.displayName);
   if(value!=="default"&&value!=="none"&&!this.device(value))add(value,"此前选择的设备（未连接）");
   select.value=value;
  }
 }
 async refreshDevices({ask=false,keepDraft=false}={}){
  const serial=++this.refreshId;
  const selection=()=>keepDraft||this.element("settings")?.open?{master:this.element("master-device")?.value||this.preferences.master,cue:this.element("cue-device")?.value||this.preferences.cue}:{};
  const media=navigator.mediaDevices;
  if(!media?.enumerateDevices){this.devices=[];this.renderChoices(selection());this.status("当前浏览器组件仅支持系统默认输出。",true);return;}
  let permissionWarning="";
  try{
   let list=await media.enumerateDevices();
   const outputs=()=>list.filter(device=>device.kind==="audiooutput"&&device.deviceId);
   if(ask&&media.getUserMedia&&(!outputs().some(device=>device.deviceId!=="default")||outputs().some(device=>!device.label))){
    let stream;
    try{
     // Chromium can hide output endpoints without capture permission. No input is recorded or routed.
     this.refreshingPermission=true;
     stream=await media.getUserMedia({audio:true});
     list=await media.enumerateDevices();
    }catch{permissionWarning=" · 无法获取完整设备名称，可检查系统设备权限";}
    finally{stream?.getTracks().forEach(track=>track.stop());this.refreshingPermission=false;}
   }
   if(serial!==this.refreshId)return;
   this.visibilityLimited=!outputs().some(device=>device.deviceId!=="default"&&device.label);
   if(!this.visibilityLimited||!this.devices.length)this.devices=outputs().map((device,index)=>({deviceId:device.deviceId,groupId:device.groupId,label:device.label,displayName:device.label||`音频输出 ${index+1}`}));
   this.renderChoices(selection());
   const count=this.devices.filter(device=>device.deviceId!=="default").length;
   this.status((count?`已发现 ${count} 个可选输出`:`当前仅检测到系统默认输出`)+permissionWarning,!!permissionWarning);
  }catch(err){if(serial===this.refreshId){this.renderChoices(selection());this.status("无法读取音频设备："+err.message,true);}}
 }
 initializeControls(notify){
  this.notify=notify;
  this.element("cue-volume").value=this.preferences.volume;
  this.element("cue-blend").value=this.preferences.blend;
  for(const id of ["a","b"]){
   const button=this.element("pfl-"+id);
   button.onclick=()=>{this.pfl[id]=!this.pfl[id];this.updateMix();if(this.pfl[id]&&this.preferences.cue==="none")this.notify("请在设置中选择独立耳机输出设备。",true);};
  }
  for(const [id,key] of [["cue-volume","volume"],["cue-blend","blend"]]){
   this.element(id).oninput=event=>{this.preferences[key]=this.percent(event.target.value,0);this.updateMix();this.store();};
  }
  this.element("refresh-audio-devices").onclick=()=>this.refreshDevices({ask:true,keepDraft:true}).then(()=>{if(this.context)return this.applyRouting();});
  this.element("test-master-device").onclick=()=>this.testOutput(this.element("master-device").value);
  this.element("test-cue-device").onclick=()=>{
   const cue=this.element("cue-device").value,master=this.element("master-device").value;
   if(cue==="none")return this.status("请先选择耳机输出设备。",true);
   if(this.sameOutput(master,cue))return this.status("主输出与耳机是同一个设备，请选择独立输出。",true);
   return this.testOutput(cue);
  };
  navigator.mediaDevices?.addEventListener?.("devicechange",()=>{
   if(!this.refreshingPermission)this.refreshDevices({keepDraft:!!this.element("settings")?.open}).then(()=>{if(this.context)return this.applyRouting();});
  });
  this.renderChoices();this.updateMix();this.cueStatus(this.preferences.cue==="none"?"耳机监听关闭":"耳机已设置 · 播放后连接");
  return this.refreshDevices();
 }
 showSettings(){
  this.renderChoices();return this.refreshDevices().then(()=>{
   if(this.routeStatus)this.status(this.routeStatus.message,this.routeStatus.error);
  });
 }
 saveSettings(){
  const master=this.element("master-device").value||"default",cue=this.element("cue-device").value||"none";
  const changed=master!==this.preferences.master||cue!==this.preferences.cue;
  this.preferences.master=master;this.preferences.cue=cue;this.store();
  if(changed&&this.context)this.applyRouting();
  if(changed&&!this.context){
   if(cue!=="none"&&this.sameOutput(master,cue))this.cueStatus("与主输出相同 · 监听已静音",true);
   else this.cueStatus(cue==="none"?"耳机监听关闭":"耳机已设置 · 播放后连接");
  }
 }
 makeStreamOutput(source){
  const destination=this.context.createMediaStreamDestination(),element=new Audio();
  source.connect(destination);element.srcObject=destination.stream;element.autoplay=false;element.playsInline=true;
  return {destination,element};
 }
 attach(context,masterSignal,decks){
  this.context=context;
  this.directGain=context.createGain();this.directGain.gain.value=1;masterSignal.connect(this.directGain).connect(context.destination);
  this.masterStreamGain=context.createGain();this.masterStreamGain.gain.value=0;masterSignal.connect(this.masterStreamGain);
  this.masterOutput=this.makeStreamOutput(this.masterStreamGain);
  this.pflSum=context.createGain();this.cueMixGain=context.createGain();this.cueMasterGain=context.createGain();
  this.cueVolume=context.createGain();this.cueVolume.gain.value=0;
  const cueLimiter=context.createDynamicsCompressor();cueLimiter.threshold.value=-3;cueLimiter.knee.value=4;cueLimiter.ratio.value=16;cueLimiter.attack.value=.003;cueLimiter.release.value=.18;
  this.pflSum.connect(this.cueMixGain).connect(this.cueVolume);masterSignal.connect(this.cueMasterGain).connect(this.cueVolume);this.cueVolume.connect(cueLimiter);
  this.cueOutput=this.makeStreamOutput(cueLimiter);
  this.pflGains={};
  for(const [id,deck] of Object.entries(decks)){
   const gain=context.createGain();gain.gain.value=0;deck.filter.connect(gain).connect(this.pflSum);this.pflGains[id]=gain;
  }
  this.updateMix();
 }
 ramp(param,value){param.setTargetAtTime(value,this.context.currentTime,.015);}
 updateMix(){
  for(const id of ["a","b"]){const button=this.element("pfl-"+id);if(button){button.classList.toggle("active",this.pfl[id]);button.setAttribute("aria-pressed",String(this.pfl[id]));}}
  const blend=this.preferences.blend/100,vol=this.preferences.volume/100;
  const volumeValue=this.element("cue-volume-val"),blendValue=this.element("cue-blend-val");
  if(volumeValue)volumeValue.textContent=this.preferences.volume+"%";
  if(blendValue)blendValue.textContent=blend===0?"PFL":blend===1?"MASTER":`${Math.round((1-blend)*100)} / ${Math.round(blend*100)}`;
  if(!this.context)return;
  const selected=Object.values(this.pfl).filter(Boolean).length;
  for(const [id,gain] of Object.entries(this.pflGains))this.ramp(gain.gain,this.pfl[id]?1/Math.sqrt(selected):0);
  this.ramp(this.cueMixGain.gain,Math.cos(blend*Math.PI/2));
  this.ramp(this.cueMasterGain.gain,Math.sin(blend*Math.PI/2));
  this.ramp(this.cueVolume.gain,this.cueActual!=="none"?vol:0);
 }
 masterModeTo(mode){
  this.masterMode=mode;
  // Switch paths atomically: the same signal is never played by both master outputs.
  this.directGain.gain.value=mode==="direct"?1:0;
  this.masterStreamGain.gain.value=mode==="stream"?1:0;
  if(mode==="direct")this.masterOutput.element.pause();
 }
 async routeElement(element,id){
  const sink=this.sinkId(id);
  if(typeof element.setSinkId==="function")await element.setSinkId(sink);
  else if(sink)throw Error("当前浏览器组件不支持指定音频输出");
  await element.play();
 }
 async routeMaster(id){
  const sink=this.sinkId(id);
  if(this.masterActual===id)return;
  if(typeof this.context.setSinkId==="function"){
   try{await this.context.setSinkId(sink);this.masterModeTo("direct");this.masterActual=id;return;}catch{}
  }else if(id==="default"){
   this.masterModeTo("direct");this.masterActual=id;return;
  }
  await this.routeElement(this.masterOutput.element,id);
  this.masterModeTo("stream");this.masterActual=id;
 }
 closeCue(){
  this.cueActual="none";this.cueVolume.gain.cancelScheduledValues(this.context.currentTime);this.cueVolume.gain.setValueAtTime(0,this.context.currentTime);this.cueOutput.element.pause();this.updateMix();
 }
 applyRouting(){
  if(!this.context)return Promise.resolve();
  this.routePromise=this.routePromise.catch(()=>{}).then(()=>this.applyCurrent());
  return this.routePromise;
 }
 async applyCurrent(){
  let master=this.preferences.master,cue=this.preferences.cue;
  const warnings=[];
  if(!this.available(master)){warnings.push("所选主输出未连接，已回退至系统默认");master="default";}
  // Mute PFL before any endpoint change, including a newly resolved device alias.
  // A refresh with the same, still independent endpoints leaves monitoring intact.
  if(master!==this.masterActual||cue!==this.cueActual||!this.available(cue)||this.sameOutput(master,cue)||this.uncertainOutput(master,cue))this.closeCue();
  try{await this.routeMaster(master);}catch(err){
   warnings.push("主输出切换失败："+err.message);
   try{await this.routeMaster("default");}catch(fallback){warnings.push("默认输出切换失败："+fallback.message);}
  }
  if(cue==="none")this.cueStatus("耳机监听关闭");
  else if(!this.available(cue)){this.cueStatus("耳机未连接 · 监听已静音",true);warnings.push("所选耳机未连接");}
  else if(this.sameOutput(this.masterActual,cue)){this.cueStatus("与主输出相同 · 监听已静音",true);warnings.push("耳机与主输出相同，已静音耳机监听");}
  else if(this.uncertainOutput(this.masterActual,cue)){this.cueStatus("请刷新设备以确认独立监听",true);warnings.push("无法确认耳机为独立设备，请刷新设备");}
  else{
   try{
    if(this.cueActual!==cue)await this.routeElement(this.cueOutput.element,cue);
    this.cueActual=cue;this.updateMix();
    this.cueStatus("耳机输出："+this.name(cue));
   }catch(err){this.closeCue();this.cueStatus("耳机连接失败 · 监听已静音",true);warnings.push("耳机输出失败："+err.message);}
  }
  this.routeStatus={message:"主输出："+this.name(this.masterActual)+" · "+(this.cueActual==="none"?"耳机未连接":"耳机："+this.name(this.cueActual))+(warnings.length?"。"+warnings.join("；"):""),error:warnings.length>0};
  this.status(this.routeStatus.message,this.routeStatus.error);
  if(warnings.length)this.notify(warnings.join("；"),true);
 }
 async testOutput(id){
  if(!this.available(id)||id==="none"){this.status("所选设备未连接，无法试听。",true);return;}
  const Context=window.AudioContext||window.webkitAudioContext;
  let context,element;
  try{
   context=new Context();await context.resume();
   let destination=context.destination;
   if(id!=="default"){
    let direct=false;
    if(typeof context.setSinkId==="function")try{await context.setSinkId(this.sinkId(id));direct=true;}catch{}
    if(!direct){
     destination=context.createMediaStreamDestination();element=new Audio();element.srcObject=destination.stream;
     await this.routeElement(element,id);
    }
   }
   const osc=context.createOscillator(),gain=context.createGain(),now=context.currentTime;
   osc.frequency.value=440;gain.gain.setValueAtTime(0,now);gain.gain.linearRampToValueAtTime(.055,now+.02);gain.gain.setValueAtTime(.055,now+.35);gain.gain.linearRampToValueAtTime(0,now+.5);
   osc.connect(gain).connect(destination);osc.start(now);osc.stop(now+.52);
   this.status("正在试听："+this.name(id));
   await new Promise(resolve=>setTimeout(resolve,650));this.status("试听完成："+this.name(id));
  }catch(err){this.status("无法试听所选设备："+err.message,true);}
  finally{if(element)element.pause();if(context&&context.state!=="closed")await context.close().catch(()=>{});}
 }
}
