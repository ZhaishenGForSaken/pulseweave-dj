const $ = id => document.getElementById(id);
const colors = {a:"#64e5d2",b:"#b9a1ff"};
const prompts = {a:"Melodic Techno，强劲的四拍底鼓，层叠合成器，夜店氛围，渐进式 build-up，无人声",b:"Progressive House，律动强劲的 Bass，明亮的合成器，高潮推进，无人声"};
const decks = {};
const audioRouting=new AudioRouting();
let context, master, analyser, active=null, auto=false, transition=null, pendingTransition=null, bridge=null, bridgeJob=null, bridgeSource=null, bridgeGain=null, bridgeLow=null, toastTimer;
let config={mode:"local",url:"http://127.0.0.1:8001",token:"",model:"",save_tracks:false,save_transitions:false};
let cacheRefreshId=0,cacheWriteFailed=false;
let localBackendStatus=null,localBackendRequest=0,localBackendAction=false;
try {Object.assign(config,JSON.parse(localStorage.getItem("pulse-backend")||"{}"));}catch{}

function createDeck(id){
 const el=$("deck-"+id);
 el.innerHTML=`<div class="deck-head"><span class="deck-id">DECK ${id.toUpperCase()}</span><span class="state" id="state-${id}">EMPTY</span></div>
 <div class="track-title"><div style="min-width:0"><div class="trackname" id="name-${id}">未加载音轨</div><div class="track-meta" id="meta-${id}">等待生成音乐</div></div><div><div class="bpm" id="bpm-${id}">—<small>BPM</small></div><div class="key-badge" id="key-${id}" title="音轨调性估计">KEY —</div></div></div>
 <div class="wave"><canvas id="wave-${id}"></canvas><small>点击定位播放</small></div><div class="time"><strong id="current-${id}">00:00</strong><span id="duration-${id}">00:00</span></div>
 <div class="deck-controls"><div class="platter"><div class="disc" id="disc-${id}"></div><span class="disc-label">${id.toUpperCase()}</span></div><div class="transport"><button class="play" id="play-${id}">▶ PLAY</button><button id="cue-${id}" title="返回 CUE 点；右键设置 CUE">CUE</button><button id="sync-${id}">SYNC</button><button id="loop-${id}">LOOP 8</button><button id="stop-${id}">■ STOP</button></div></div>
 <div class="tempo-control"><label>TEMPO</label><input type="range" id="tempo-${id}" min="-24" max="24" step=".1" value="0"><output id="tempo-val-${id}">0.0%</output></div>
 <div class="timing-controls"><button id="keylock-${id}" class="active" aria-pressed="true" title="Key Lock 保持原曲音高">KEY LOCK</button><button id="quantize-${id}" class="active" aria-pressed="true" title="将定位、CUE 和循环吸附到节拍网格">QUANTIZE</button><button id="grid-minus-${id}" title="节拍网格提前 10 毫秒（Shift：50 毫秒）">GRID−</button><button id="grid-plus-${id}" title="节拍网格延后 10 毫秒（Shift：50 毫秒）">GRID+</button><small id="tempo-state-${id}" aria-live="polite">保调就绪</small></div>
 <div class="deck-section"><div class="section-title">AI GENERATE <small>独立生成 · 后台执行</small></div><textarea class="prompt" id="prompt-${id}" placeholder="描述音乐曲风、氛围、节奏…">${prompts[id]}</textarea>
 <div class="formrow"><div><label>音乐风格</label><select id="genre-${id}"><option>自定义</option><option>Melodic Techno</option><option>Progressive House</option><option>Tech House</option><option>Drum & Bass</option><option>Afro House</option><option>Trance</option></select></div><div><label>BPM</label><input type="number" id="target-${id}" min="30" max="300" value="${id==="a"?128:132}"></div><div><label>时长</label><select id="length-${id}"><option value="30">30 秒</option><option selected value="60">60 秒</option><option value="120">2 分钟</option><option value="180">3 分钟</option><option value="240">4 分钟</option></select></div></div>
 <details class="details"><summary>人声 / 歌词（可选）</summary><textarea id="lyrics-${id}" placeholder="留空生成纯音乐"></textarea></details><div class="generate-row"><button class="generate" id="generate-${id}">✧ 生成音乐</button><button id="import-${id}">＋ 导入音频</button></div><input class="hidden" type="file" accept="audio/*,.wav,.mp3,.flac,.ogg,.m4a" id="file-${id}"><div class="deck-status" id="status-${id}">输入 Prompt 或导入音频开始。</div></div>`;
 const d=decks[id]={id,buffer:null,source:null,playing:false,offset:0,started:0,rate:1,bpm:0,beatOffset:0,cue:0,manualCue:false,loop:false,autoLoop:false,generating:false,serial:0,status:"EMPTY",trackName:"",peaks:[],analysis:null,key:null,analysisPending:false,analysisPromise:null,keyLock:true,quantize:true,gridShift:0,tempoCache:new Map(),tempoRevision:0};
 try{const saved=JSON.parse(localStorage.getItem("pulse-timing-options")||"{}")[id];if(saved){d.keyLock=saved.keyLock!==false;d.quantize=saved.quantize!==false;}}catch{}
 $("play-"+id).onclick=()=>d.playing?pause(d):startManual(d);
 $("stop-"+id).onclick=()=>stop(d);
 $("cue-"+id).onclick=()=>{pause(d);d.offset=d.cue;};
 $("cue-"+id).oncontextmenu=e=>{
  e.preventDefault();if(!d.buffer)return;if(pendingTransition)cancelTransition();
  d.manualCue=!e.shiftKey;d.cue=d.manualCue?snapDeckBeat(d,position(d)):Math.max(0,Math.min(d.beatOffset,d.buffer.duration-.01));
  invalidateBridge();notify("Deck "+id.toUpperCase()+(d.manualCue?" CUE 已设置":" 已恢复自动选点"));
 };
 $("sync-"+id).onclick=()=>syncDeck(d,other(d));
 $("tempo-"+id).oninput=e=>{
  if(!d.buffer){e.target.value=0;return;}
  if(transition||pendingTransition)cancelTransition();
  const target=1+Number(e.target.value)/100;
  // Supersede any earlier Worker result even before the debounce expires.
  ++d.tempoRevision;d.tempoTarget=target;clearTimeout(d.tempoDebounce);updateTimingStatus(d);
  d.tempoDebounce=setTimeout(()=>setRate(d,target),100);
 };
 $("tempo-"+id).onchange=()=>{if(d.tempoTarget){clearTimeout(d.tempoDebounce);setRate(d,d.tempoTarget);}};
 $("keylock-"+id).onclick=()=>{
  if(transition||pendingTransition)cancelTransition();
  d.keyLock=!d.keyLock;saveTimingOptions();invalidateBridge();
  if(d.buffer)setRate(d,d.tempoTarget??d.rate);else updateTimingStatus(d);
 };
 $("quantize-"+id).onclick=()=>{if(transition||pendingTransition)cancelTransition();d.quantize=!d.quantize;saveTimingOptions();invalidateBridge();updateTimingStatus(d);maybeBridge();};
 $("grid-minus-"+id).onclick=e=>nudgeGrid(d,e.shiftKey?-.05:-.01);
 $("grid-plus-"+id).onclick=e=>nudgeGrid(d,e.shiftKey ? .05 : .01);
 $("tempo-state-"+id).ondblclick=()=>{if(d.buffer&&d.gridShift)nudgeGrid(d,-d.gridShift);};
 updateTimingStatus(d);
 $("loop-"+id).onclick=()=>toggleLoop(d);
 $("generate-"+id).onclick=()=>generate(d);
 $("import-"+id).onclick=()=>$("file-"+id).click();
 $("file-"+id).onchange=async e=>{const f=e.target.files[0];if(f){try{await audioReady();await installTrack(d,await f.arrayBuffer(),f.name,Number($("target-"+id).value),false);setStatus(d,"READY","已导入 "+f.name);}catch(err){notify(err.message,true);}}e.target.value="";};
 $("wave-"+id).onclick=e=>{if(d.buffer){const rect=e.currentTarget.getBoundingClientRect();seek(d,(e.clientX-rect.left)/rect.width*d.buffer.duration);}};
 $("genre-"+id).onchange=e=>{if(e.target.value!=="自定义")$("prompt-"+id).value=e.target.value+"，夜店舞曲，有力的 Kick 和 Bass，平稳的 4/4 节拍";};
}
function createMixer(){
 $("channels").innerHTML=["a","b"].map(id=>`<div class="channel deck-${id}"><h3>CH ${id.toUpperCase()}</h3>${[["high","HIGH",-18,12,0],["mid","MID",-18,12,0],["low","LOW",-24,12,0],["filter","FILTER",0,100,50]].map(([key,label,min,max,val])=>`<div class="dial-group"><label>${label}</label><input id="${key}-${id}" type="range" min="${min}" max="${max}" value="${val}"><output id="${key}-val-${id}">${key==="filter"?"OFF":"0 dB"}</output></div>`).join("")}<div class="dial-group"><label>VOLUME</label><div class="volume-zone"><input class="vertical" id="volume-${id}" type="range" min="0" max="100" value="85"><div class="meterbar" id="channel-meter-${id}"></div></div><output id="volume-val-${id}">85%</output></div><button class="pfl-button" id="pfl-${id}" aria-pressed="false" title="推子前耳机监听，不影响主音响">PFL ${id.toUpperCase()}</button></div>`).join("");
 $("meter").innerHTML=('<div class="meterbar">'+"<i></i>".repeat(12)+'</div>').repeat(2);
 for(const id of ["a","b"]){
  $("channel-meter-"+id).innerHTML="<i></i>".repeat(12);
  for(const key of ["high","mid","low","filter","volume"]){
   const slider=$(key+"-"+id);
   slider.oninput=()=>{const v=Number(slider.value);$(key+"-val-"+id).textContent=key==="volume"?v+"%":key==="filter"?(v===50?"OFF":v<50?"LPF":"HPF"):v+" dB";if(context)updateChannel(decks[id]);};
  }
 }
}
function other(d){return decks[d.id==="a"?"b":"a"];}
function notify(message,error=false){const el=$("toast");el.textContent=message;el.className="toast visible"+(error?" error":"");clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.className="toast",4200);}
async function refreshSessionCache(response){
 const label=$("session-cache-status");if(!label)return;
 if(response?.headers?.get("X-Pulse-Cache-Status")==="error"){
  cacheWriteFailed=true;label.classList.add("error");
  label.textContent="缓存异常";
  notify("音频仍可播放，但本地保存或缓存失败。",true);
 }
 const refreshId=++cacheRefreshId;
 try{
  const result=await fetch("/session-cache");if(!result.ok)return;
  const summary=await result.json();if(refreshId!==cacheRefreshId)return;
  const tracks=Number(summary.tracks)||0,transitions=Number(summary.transitions)||0,saved=Number(summary.archived??summary.saved_count)||0;
  label.textContent=`缓存 ${tracks} 首 / ${transitions} 转场 · 已保存 ${saved}`+(cacheWriteFailed?" · 异常":"");
  label.title="生成的音频临时缓存于本地，正常退出时清理。自动保存的音频保留在 "+(summary.saved_path||"saved-sessions 文件夹")+(cacheWriteFailed?"。本次运行中有音频保存或缓存失败。":"。");
 }catch{}
}
function setStatus(d,state,message){d.status=state;const e=$("state-"+d.id);e.textContent=state;e.dataset.kind=state.toLowerCase();if(message!==undefined)$("status-"+d.id).textContent=message;}
function audioReady(){
 const starting=!context;
 if(starting){
  context=new (window.AudioContext||window.webkitAudioContext)();
  master=context.createGain();master.gain.value=Number($("master").value)/100*.88;
  const limiter=context.createDynamicsCompressor();limiter.threshold.value=-3;limiter.knee.value=4;limiter.ratio.value=16;limiter.attack.value=.003;limiter.release.value=.18;
  analyser=context.createAnalyser();analyser.fftSize=1024;master.connect(limiter).connect(analyser);
  for(const d of Object.values(decks)){
   d.low=context.createBiquadFilter();d.low.type="lowshelf";d.low.frequency.value=180;
   d.mid=context.createBiquadFilter();d.mid.type="peaking";d.mid.frequency.value=1050;d.mid.Q.value=.8;
   d.high=context.createBiquadFilter();d.high.type="highshelf";d.high.frequency.value=4500;
   d.filter=context.createBiquadFilter();d.filter.frequency.value=22000;d.filter.Q.value=.4;
   d.volume=context.createGain();d.fade=context.createGain();d.channelAnalyser=context.createAnalyser();d.channelAnalyser.fftSize=512;
   d.mixLow=context.createBiquadFilter();d.mixLow.type="lowshelf";d.mixLow.frequency.value=160;
   d.low.connect(d.mid).connect(d.high).connect(d.filter).connect(d.mixLow).connect(d.volume).connect(d.channelAnalyser).connect(d.fade).connect(master);updateChannel(d);
  }
  bridgeLow=context.createBiquadFilter();bridgeLow.type="lowshelf";bridgeLow.frequency.value=160;
  bridgeGain=context.createGain();bridgeGain.gain.value=0;bridgeLow.connect(bridgeGain).connect(master);setCrossfade(Number($("crossfade").value));
  audioRouting.attach(context,analyser,decks);
  mixRecording.attach(context,analyser);
 }
 const resumed=context.state==="suspended"?context.resume():Promise.resolve();
 if(starting)audioRouting.initialized=resumed.then(()=>audioRouting.applyRouting());
 return resumed.then(()=>audioRouting.initialized);
}
function updateChannel(d){
 const now=context.currentTime;
 for(const key of ["low","mid","high"])d[key].gain.setTargetAtTime(Number($(key+"-"+d.id).value),now,.025);
 const v=Number($("filter-"+d.id).value);d.filter.type=v>50?"highpass":"lowpass";
 d.filter.frequency.setTargetAtTime(v<50?90*Math.pow(22000/90,v/50):v>50?30*Math.pow(700,(v-50)/50):22000,now,.02);
 d.volume.gain.setTargetAtTime(Number($("volume-"+d.id).value)/100,now,.02);
}
function setCrossfade(v){
 $("crossfade").value=v;
 if(!context)return;
 for(const [d,gain] of [[decks.a,Math.cos(v*Math.PI/200)],[decks.b,Math.sin(v*Math.PI/200)]]){
  holdParam(d.fade.gain);d.fade.gain.setTargetAtTime(gain,context.currentTime,.025);
  holdParam(d.mixLow.gain);d.mixLow.gain.setTargetAtTime(0,context.currentTime,.025);
 }
}
function saveTimingOptions(){
 try{localStorage.setItem("pulse-timing-options",JSON.stringify(Object.fromEntries(Object.values(decks).map(d=>[d.id,{keyLock:d.keyLock,quantize:d.quantize}]))));}catch{}
}
function updateTimingStatus(d){
 for(const [key,value] of [["keylock",d.keyLock],["quantize",d.quantize]]){
  const button=$(key+"-"+d.id);if(button){button.classList.toggle("active",value);button.setAttribute("aria-pressed",String(value));}
 }
 const status=$("tempo-state-"+d.id);if(!status)return;
 const current=d.sourceTempo||d.preparedTempo;
 const pending=d.tempoPending||d.tempoTarget!=null;
 status.dataset.state=pending?"preparing":current?.fallback?"fallback":d.keyLock?"locked":"disabled";
 const grid=d.gridShift?` · ${d.gridShift>0?"+":""}${Math.round(d.gridShift*1000)}ms`:"";
 status.textContent=(pending?"保调准备中…":current?.fallback&&d.keyLock?"保调失败 · 变调播放":d.keyLock?"保调就绪":"变调模式")+grid;
 status.title=(current?.reason||"保调在后台准备，原曲时间线不变。双击重置节拍网格偏移。")+grid;
}
function resetTempo(d){
 clearTimeout(d.tempoDebounce);d.tempoRevision=(d.tempoRevision||0)+1;
 for(const entry of d.tempoCache?.values()||[])entry.controller?.abort();
 d.tempoCache=new Map();d.tempoTarget=null;d.tempoPending=false;d.preparedTempo=null;d.sourceTempo=null;
 d.gridShift=0;d.baseBeatOffset=d.beatOffset||0;d.analysisGrid=null;
 updateTimingStatus(d);
}
function rebuildBeatGrid(d){
 const shift=d.gridShift||0,period=beatDuration(d),origin=(d.baseBeatOffset??d.beatOffset)+shift;
 d.beatOffset=((origin%period)+period)%period;
 const info=d.analysis;
 d.analysisGrid=info&&shift?{...info,beatOffset:d.beatOffset,
  beats:info.beats?.map(t=>t+shift).filter(t=>t>=0&&t<d.buffer.duration),
  downbeats:info.downbeats?.map(t=>t+shift).filter(t=>t>=0&&t<d.buffer.duration),
  bars:info.bars?.map(row=>({...row,time:row.time+shift,end:Number.isFinite(row.end)?row.end+shift:row.end})).filter(row=>row.time>=0&&row.time<d.buffer.duration)}:null;
}
function snapDeckBeat(d,p,direction="nearest",force=false){
 const max=Math.max(0,(d.buffer?.duration||0)-.01);
 return (d.quantize||force)?TempoEngine.snapBeat(p,d.beatOffset,beatDuration(d),max,direction):Math.max(0,Math.min(max,p));
}
function nudgeGrid(d,amount){
 if(!d.buffer)return;if(transition||pendingTransition)cancelTransition();
 const oldCue=d.cue;d.gridShift=Math.max(-beatDuration(d),Math.min(beatDuration(d),(d.gridShift||0)+amount));rebuildBeatGrid(d);
 if(!d.manualCue)d.cue=snapDeckBeat(d,d.beatOffset,"nearest",true);
 else if(d.quantize)d.cue=snapDeckBeat(d,d.cue);
 if(!d.playing&&Math.abs(d.offset-oldCue)<.06)d.offset=d.cue;
 invalidateBridge();updateTimingStatus(d);maybeBridge();
}
function tempoRepresentation(d,rate=d.rate){
 const prepared=d.preparedTempo;
 if(d.keyLock&&prepared?.original===d.buffer&&Math.abs(prepared.rate-rate)<1e-6)return prepared;
 return TempoEngine.raw(d.buffer,rate,d.keyLock&&!TempoEngine.unity(rate)?"保调尚未准备完成":"");
}
async function prepareDeckTempo(d,rate){
 const buffer=d.buffer;
 if(!buffer)throw Error("暂无音轨");
 if(!d.keyLock||TempoEngine.unity(rate))return TempoEngine.raw(buffer,rate);
 const key=rate.toFixed(6);d.tempoCache=d.tempoCache||new Map();
 const cached=d.tempoCache.get(key);if(cached?.original===buffer)return cached.promise;
 for(const [oldKey,entry] of d.tempoCache){if(!entry.result){entry.controller.abort();d.tempoCache.delete(oldKey);}}
 const controller=new AbortController(),entry={original:buffer,controller,result:null};
 entry.promise=(async()=>{
  let result;
  try{result=await TempoEngine.prepare(context,buffer,rate,controller.signal);}
  catch(error){if(controller.signal.aborted||d.buffer!==buffer)throw error;result=TempoEngine.raw(buffer,rate,error.message);}
  if(controller.signal.aborted||d.buffer!==buffer)throw new DOMException("Tempo preparation cancelled","AbortError");
  entry.result=result;return result;
 })();
 d.tempoCache.set(key,entry);
 while(d.tempoCache.size>2){const old=d.tempoCache.keys().next().value;if(old===key)break;d.tempoCache.get(old).controller.abort();d.tempoCache.delete(old);}
 try{return await entry.promise;}catch(error){if(d.tempoCache.get(key)===entry)d.tempoCache.delete(key);throw error;}
}
function sourceLoop(d){
 if(!d.source?.loop)return null;
 const scale=d.sourceTempo?.scale||1;
 return {start:d.source.loopStart/scale,end:d.source.loopEnd/scale};
}
function setSourceLoop(d,source,start,end){
 const scale=d.sourceTempo?.scale||1;
 source.loopStart=Math.max(0,start*scale);source.loopEnd=Math.min(source.buffer.duration,end*scale);
 source.loop=end-start>.3&&source.loopEnd>source.loopStart;
}
function position(d){
 if(!d.buffer)return 0;
 let p=d.playing?d.offset+Math.max(0,context.currentTime-d.started)*d.rate:d.offset;
 const loop=sourceLoop(d);
 if(d.playing&&loop&&p>=loop.end)p=loop.start+(p-loop.start)%(loop.end-loop.start);
 return Math.max(0,Math.min(d.buffer.duration,p));
}
function stopRetiringSources(d){
 for(const retired of [...(d.retiringSources||[])]){
  retired.source.onended=null;try{retired.source.stop();}catch{}retired.clean();
 }
}
function disconnect(d,fade=0,when=context?.currentTime||0){
 if(!fade&&(!context||when<=context.currentTime+.002))stopRetiringSources(d);
 if(!d.source)return;
 const old=d.source,gate=d.sourceGate;old.onended=null;
 d.source=null;d.sourceGate=null;d.sourceTempo=null;
 const retiring={source:old,clean:null};
 const clean=retiring.clean=()=>{d.retiringSources?.delete(retiring);try{old.disconnect();}catch{}try{gate?.disconnect();}catch{}};
 const retain=()=>{d.retiringSources=d.retiringSources||new Set();d.retiringSources.add(retiring);old.onended=clean;};
 if(fade>0&&gate){
  gate.gain.cancelScheduledValues(when);gate.gain.setValueAtTime(gate.gain.value,when);gate.gain.linearRampToValueAtTime(0,when+fade);
  retain();try{old.stop(when+fade+.005);}catch{clean();}
 }else if(context&&when>context.currentTime+.002){retain();try{old.stop(when);}catch{clean();}}
 else{try{old.stop();}catch{}clean();}
}
function play(d,when=context.currentTime,offset=d.offset,options={}){
 if(!d.buffer)return;
 if(typeof musicLibrary!=="undefined")musicLibrary.stopMasterPreview?.();
 const representation=options.representation||tempoRepresentation(d),fade=options.fade||0;
 disconnect(d,fade,when);
 const s=context.createBufferSource(),gate=context.createGain();
 s.buffer=representation.buffer;s.playbackRate.value=representation.nativeRate;s.connect(gate).connect(d.low);
 if(fade){gate.gain.setValueAtTime(0,when);gate.gain.linearRampToValueAtTime(1,when+fade);}else gate.gain.value=1;
 d.source=s;d.sourceGate=gate;d.sourceTempo=representation;d.offset=Math.max(0,Math.min(offset,d.buffer.duration-.001));d.started=when;d.playing=true;
 if(options.loopRegion)setSourceLoop(d,s,options.loopRegion.start,options.loopRegion.end);
 else if(d.loop||d.autoLoop)applyLoop(d,s,d.offset);
 s.onended=()=>{if(d.source===s){d.source=null;d.sourceGate=null;d.sourceTempo=null;stopRetiringSources(d);try{s.disconnect();gate.disconnect();}catch{}d.playing=false;d.offset=d.buffer.duration;setStatus(d,"ENDED","音轨结束");updateTimingStatus(d);if(active===d.id&&!transition)active=null;}};
 s.start(when,Math.min(s.buffer.duration-.0001,d.offset*representation.scale));setStatus(d,"PLAYING","正在播放");updateTimingStatus(d);
}
async function startManual(d){
 if(!d.buffer){notify("请先生成或导入音乐",true);return;}
 if(pendingTransition)cancelTransition();
 await audioReady();if(!Object.values(decks).some(x=>x.playing)){active=d.id;setCrossfade(d.id==="a"?0:100);}
 if(d.offset>=d.buffer.duration-.01)d.offset=d.cue;play(d);active=active||d.id;maybeBridge();
}
function pause(d){
 if(transition||pendingTransition)cancelTransition();
 if(!d.playing){stopRetiringSources(d);return;}d.offset=position(d);disconnect(d);d.playing=false;d.autoLoop=false;setStatus(d,"PAUSED","已暂停");if(active===d.id&&!other(d).playing)active=null;
}
function stop(d,quiet=false){
 if((transition||pendingTransition)&&!quiet)cancelTransition();
 if(d.playing||d.source||d.retiringSources?.size)disconnect(d);d.playing=false;d.offset=d.cue;d.autoLoop=false;
 if(d.buffer)setStatus(d,"READY",quiet?"等待播放":"已停止");if(active===d.id&&!transition)active=null;
}
function seek(d,p){if(transition||pendingTransition)cancelTransition();p=snapDeckBeat(d,p);d.playing?play(d,context.currentTime,p,{fade:.025}):d.offset=p;}
function applyPreparedTempo(d,rate,representation){
 const p=position(d),loop=sourceLoop(d),old=d.sourceTempo;
 const changed=Math.abs(rate-d.rate)>1e-6||old&&old.buffer!==representation.buffer||old&&old.nativeRate!==representation.nativeRate;
 d.rate=rate;d.preparedTempo=representation;d.tempoTarget=null;d.tempoPending=false;
 if(d.playing&&d.source&&changed)play(d,context.currentTime,p,{representation,loopRegion:loop,fade:.035});
 else updateTimingStatus(d);
}
async function setRate(d,rate){
 if(!Number.isFinite(rate)||!d.buffer)return false;
 rate=Math.max(.6,Math.min(1.6,rate));clearTimeout(d.tempoDebounce);
 const revision=++d.tempoRevision,buffer=d.buffer,keyLock=d.keyLock;
 d.tempoTarget=rate;d.tempoPending=true;updateTimingStatus(d);
 let representation;
 try{representation=await prepareDeckTempo(d,rate);}catch(error){
  if(revision!==d.tempoRevision||d.buffer!==buffer)return false;
  representation=TempoEngine.raw(buffer,rate,error.message);
 }
 if(revision!==d.tempoRevision||d.buffer!==buffer||d.keyLock!==keyLock)return false;
 applyPreparedTempo(d,rate,representation);invalidateBridge();maybeBridge();
 return true;
}
async function syncDeck(d,target){
 if(!d.buffer||!target.buffer){notify("两侧都需加载音乐",true);return;}
 if(transition||pendingTransition)cancelTransition();
 if(!await setRate(d,TransitionPlanner.tempoRate(target,d,"beat")))return;
 if(d.playing&&target.playing&&d.quantize){
  const p=position(d),loop=sourceLoop(d);
  let aligned=TempoEngine.alignBeat(p,d.beatOffset,beatDuration(d),position(target),target.beatOffset,beatDuration(target));
  if(loop&&aligned<loop.start)aligned+=beatDuration(d);
  if(loop&&aligned>=loop.end)aligned-=beatDuration(d);
  if(aligned>=0&&aligned<d.buffer.duration-.01&&Math.abs(aligned-p)>.008)play(d,context.currentTime,aligned,{loopRegion:loop,fade:.035});
 }
 notify("Deck "+d.id.toUpperCase()+" BPM 已同步"+(d.playing&&target.playing&&d.quantize?" · 相位对齐":""));
}
function beatDuration(d){return 60/(d.bpm||128);}
function applyLoop(d,source,p,tail=false){
 const span=beatDuration(d)*8,beat=beatDuration(d),end=d.buffer.duration;
 let start=tail?snapDeckBeat(d,end-span,"down",true):d.quantize?snapDeckBeat(d,p,"down"):p;
 start=Math.max(0,Math.min(start,end-span));setSourceLoop(d,source,start,Math.min(end,start+span));
}
function toggleLoop(d){
 if(pendingTransition)cancelTransition();
 if(!d.buffer)return;const wasLoop=d.loop||d.autoLoop;d.loop=!wasLoop;d.autoLoop=false;
 if(d.source){if(d.loop)applyLoop(d,d.source,position(d));else{const p=position(d);d.source.loop=false;d.offset=p;d.started=context.currentTime;}}
}
function ensureTailLoop(d){
 if(!d.source||d.loop||d.autoLoop)return;
 const p=position(d);d.autoLoop=true;applyLoop(d,d.source,p,true);
 const loop=sourceLoop(d);if(loop&&p>=loop.end-.02)play(d,context.currentTime,loop.start,{loopRegion:loop,fade:.025});
 setStatus(d,"PLAYING","等待下一首，循环乐段中");
}
function releaseAutoLoop(d){
 if(!d.autoLoop)return;
 const p=position(d);d.autoLoop=false;
 if(d.source&&!d.loop){d.source.loop=false;d.offset=p;d.started=context.currentTime;}
 if(d.playing)setStatus(d,"PLAYING","正在播放");
}
function analyze(buffer,target){
 const samples=buffer.getChannelData(0),rate=buffer.sampleRate,hop=Math.round(rate*.02),len=Math.min(Math.floor(samples.length/hop),4500),onset=new Float32Array(len);
 let previous=0,avg=0;
 for(let i=0;i<len;i++){let sum=0;for(let j=i*hop;j<(i+1)*hop;j+=8)sum+=samples[j]*samples[j];const energy=Math.sqrt(sum/(hop/8));onset[i]=Math.max(0,energy-previous);avg+=onset[i];previous=energy;}
 avg/=Math.max(1,len);
 let best=-1,bestLag=60/target/.02;const scores=new Map();
 for(let lag=10;lag<=75;lag++){
  const bpm=60/(lag*.02);if(bpm<Math.max(30,target*.74)||bpm>Math.min(300,target*1.3))continue;
  let score=0,norm=0;for(let i=lag;i<len;i++){score+=onset[i]*onset[i-lag];norm+=onset[i]*onset[i];}
  score=score/(norm||1)-Math.abs(Math.log(bpm/target))*.08;scores.set(lag,score);if(score>best){best=score;bestLag=lag;}
 }
 if(scores.has(bestLag-1)&&scores.has(bestLag+1)){
  const before=scores.get(bestLag-1),after=scores.get(bestLag+1),denom=before-2*best+after;
  if(denom<0)bestLag+=Math.max(-.5,Math.min(.5,.5*(before-after)/denom));
 }
 let bpm=best>.09?Math.round(60/(bestLag*.02)*10)/10:target;if(Math.abs(bpm-target)<1.5)bpm=target;
 const period=60/bpm/.02,bins=new Float32Array(Math.max(1,Math.round(period)));
 for(let i=0;i<len;i++)bins[Math.floor(i%period)%bins.length]+=Math.max(0,onset[i]-avg*.4);
 let max=0;for(let i=1;i<bins.length;i++)if(bins[i]>bins[max])max=i;
 const phase=period-max<=2?0:max*.02;
 return {bpm,beatOffset:phase,confidence:best>.09?"已分析节拍":"目标 BPM"};
}
function waveformPeaks(buffer){
 const raw=buffer.getChannelData(0),out=new Float32Array(900),block=Math.max(1,Math.floor(raw.length/900));let max=.001;
 for(let x=0;x<900;x++){let v=0;for(let i=x*block;i<Math.min(raw.length,(x+1)*block);i+=8)v=Math.max(v,Math.abs(raw[i]));out[x]=v;max=Math.max(max,v);}
 for(let i=0;i<out.length;i++)out[i]/=max;return out;
}
async function analysisWave(buffer,signal){
 const rate=16000,frames=Math.min(Math.floor(buffer.duration*rate),rate*1800);
 const bytes=new Uint8Array(44+frames*2),v=new DataView(bytes.buffer);
 const ascii=(offset,s)=>{for(let i=0;i<s.length;i++)bytes[offset+i]=s.charCodeAt(i);};
 ascii(0,"RIFF");v.setUint32(4,36+frames*2,true);ascii(8,"WAVE");ascii(12,"fmt ");
 v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,rate,true);
 v.setUint32(28,rate*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);ascii(36,"data");v.setUint32(40,frames*2,true);
 const channels=Array.from({length:Math.min(2,buffer.numberOfChannels)},(_,i)=>buffer.getChannelData(i));
 const step=buffer.sampleRate/rate;
 for(let i=0;i<frames;i++){
  if(i%32768===0){
   if(signal?.aborted)throw Error("分析取消");
   // Large imports are encoded in small batches so transport controls stay responsive.
   await new Promise(resolve=>setTimeout(resolve,0));
  }
  const start=Math.floor(i*step),end=Math.min(buffer.length,Math.max(start+1,Math.floor((i+1)*step)));
  let value=0;
  for(const samples of channels)for(let j=start;j<end;j++)value+=samples[j];
  value/=Math.max(1,(end-start)*channels.length);
  v.setInt16(44+i*2,Math.round(Math.max(-1,Math.min(1,value))*32767),true);
 }
 return bytes;
}
function updateTrackAnalysisDisplay(d){
 const info=d.analysis,label=$("key-"+d.id),source=d.generated?"AI 生成":"本地导入";
 const confidence=Number(info?.beatConfidence)||0;
 const estimate=info?(confidence>.3?"已分析 BPM 与节奏":"BPM 估计 · 置信度较低"):d.analysisPending?"分析 BPM / Key / Pattern…":"基础节拍估计";
 $("meta-"+d.id).textContent=source+" · "+estimate;
 label.dataset.state=d.analysisPending?"analyzing":d.key?.name?"ready":"fallback";
 label.textContent=d.key?.name?"KEY "+d.key.name:d.analysisPending?"KEY 分析中":"KEY —";
 label.title=d.key?.name?"估计原始调性："+d.key.name+"（置信度 "+Math.round((d.key.confidence||0)*100)+"%）":"尚无可靠调性结果";
}
function applyTrackAnalysis(d,info,refreshPlan=true){
 const oldCue=d.cue;
 d.analysis=info;d.key=info.key||null;
 if(Number.isFinite(info.bpm)&&info.bpm>=30&&info.bpm<=300)d.bpm=info.bpm;
 if(Number.isFinite(info.beatOffset)&&info.beatOffset>=0)d.baseBeatOffset=info.beatOffset;
 rebuildBeatGrid(d);
 if(!d.manualCue){
  d.cue=Math.min(d.beatOffset,d.buffer.duration-.01);
  if(!d.playing&&Math.abs(d.offset-oldCue)<.06)d.offset=d.cue;
 }
 updateTrackAnalysisDisplay(d);
 // An analysis update changes the selected phrase, so an old prefetch must not survive it.
 if(refreshPlan&&!transition&&!pendingTransition){invalidateBridge();maybeBridge();}
}
function flushTrackAnalysis(){
 let updated=false;
 for(const d of Object.values(decks))if(d.deferredAnalysis){
  const info=d.deferredAnalysis;d.deferredAnalysis=null;applyTrackAnalysis(d,info,false);updated=true;
 }
 if(updated)invalidateBridge();
}
function analyzeTrackInBackground(d,buffer,hint){
 const serial=d.serial,controller=new AbortController();
 d.analysisAbort=controller;d.analysisPending=true;updateTrackAnalysisDisplay(d);
 d.analysisPromise=(async()=>{
  try{
   const wave=await analysisWave(buffer,controller.signal);
   const url=Number.isFinite(hint)&&hint>=30&&hint<=300?"/analyze?bpm_hint="+encodeURIComponent(hint):"/analyze";
   const result=await fetch(url,{method:"POST",headers:{"Content-Type":"audio/wav"},body:wave,signal:controller.signal});
   if(!result.ok)throw Error("音频分析失败");
   const info=await result.json();
   if(d.serial!==serial||controller.signal.aborted)return;
   if(!Array.isArray(info.bars)||!Number.isFinite(info.bpm))throw Error("无效的音频分析结果");
   d.analysisPending=false;
   // A scheduled mix must use the same tempo and cue as the AI context.
   if(transition||pendingTransition?.plan)d.deferredAnalysis=info;
   else applyTrackAnalysis(d,info);
  }catch(err){
   if(d.serial===serial&&!controller.signal.aborted){
    d.analysisPending=false;updateTrackAnalysisDisplay(d);
    console.warn("使用基础节拍分析",err);
   }
  }finally{
   if(d.serial===serial&&!controller.signal.aborted){d.analysisPending=false;if(!transition&&!pendingTransition)maybeBridge();}
  }
 })();
 return d.analysisPromise;
}
async function waitForTrackAnalysis(tracks,timeoutMs=4500){
 const pending=tracks.filter(d=>d.analysisPending&&d.analysisPromise);
 if(!pending.length)return;
 let timer;
 try{
  await Promise.race([Promise.allSettled(pending.map(d=>d.analysisPromise)),new Promise(resolve=>{timer=setTimeout(resolve,timeoutMs);})]);
 }finally{clearTimeout(timer);}
}
async function installTrack(d,array,name,target,generated){
 if(d.playing)throw Error("请先停止该 Deck，再更换音乐");
 if(pendingTransition)cancelTransition();
 const buffer=typeof array?.getChannelData==="function"?array:await context.decodeAudioData(array);
 if(d.playing)throw Error("请先停止该 Deck，再更换音乐");
 if(!buffer.duration||buffer.duration<.1)throw Error("无法解析音频");
 const info=analyze(buffer,Number.isFinite(target)&&target>=30&&target<=300?target:128);
 d.analysisAbort?.abort();d.analysis=null;d.deferredAnalysis=null;d.key=null;d.generated=generated;d.manualCue=false;d.setRetired=false;d.setItem=null;
 d.buffer=buffer;d.bpm=info.bpm;d.beatOffset=info.beatOffset;d.rate=1;d.cue=Math.min(info.beatOffset,buffer.duration-.01);d.offset=d.cue;d.loop=false;d.autoLoop=false;d.trackName=name;d.peaks=waveformPeaks(buffer);d.serial++;resetTempo(d);
 $("name-"+d.id).textContent=name;$("name-"+d.id).title=name;
 setStatus(d,"READY","音乐已准备就绪");invalidateBridge();
 analyzeTrackInBackground(d,buffer,generated?target:null);
}
async function generate(d,automatic=false){
 if(d.generating)return;
 if(d.playing){if(!automatic)notify("请使用另一 Deck 生成，或停止当前播放",true);return;}
 const prompt=$("prompt-"+d.id).value.trim(),bpm=Number($("target-"+d.id).value),duration=Number($("length-"+d.id).value);
 if(!prompt||!Number.isFinite(bpm)||bpm<30||bpm>300){notify("请输入 Prompt，并选择 30–300 BPM",true);return;}
 if(pendingTransition)cancelTransition();
 invalidateBridge();
 d.generating=true;setStatus(d,"GENERATING","正在后台生成音乐，请稍候…");$("generate-"+d.id).disabled=true;$("import-"+d.id).disabled=true;
 try{
  await audioReady();const r=await fetch("/generate",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...config,prompt,lyrics:$("lyrics-"+d.id).value,bpm,duration,deck:d.id,save:config.save_tracks===true})});
  if(!r.ok)throw Error((await r.json().catch(()=>({detail:r.statusText}))).detail||"生成失败");
  refreshSessionCache(r);
  const reported=Number(r.headers.get("X-Track-BPM"))||bpm;
  await installTrack(d,await r.arrayBuffer(),prompt.split(/[，,。\n]/)[0].slice(0,60)+" · "+d.id.toUpperCase(),reported,true);
  if(r.headers.get("X-Pulse-Cache-Status")!=="error")notify("Deck "+d.id.toUpperCase()+" 音乐已就绪");
  d.retryAfter=0;
  if(auto&&!active&&!transition){active=d.id;setCrossfade(d.id==="a"?0:100);play(d,context.currentTime,d.cue);maybeBridge();}
 }catch(err){
  setStatus(d,"ERROR","生成失败："+err.message);notify("生成失败："+err.message,true);d.retryAfter=Date.now()+15000;
 }finally{d.generating=false;$("generate-"+d.id).disabled=false;$("import-"+d.id).disabled=false;}
}
function curve(fn){return Float32Array.from({length:128},(_,i)=>fn(i/127));}
function holdParam(param){if(typeof param.cancelAndHoldAtTime==="function")param.cancelAndHoldAtTime(context.currentTime);else param.cancelScheduledValues(context.currentTime);}
function scheduleFade(node,values,start,duration){node.gain.cancelScheduledValues(start);node.gain.setValueCurveAtTime(values,start,Math.max(.01,duration));}
function bassSwap(outgoing,incoming,start,end){
 outgoing.cancelScheduledValues(start);incoming.cancelScheduledValues(start);
 outgoing.setValueAtTime(0,start);outgoing.linearRampToValueAtTime(-18,end);
 incoming.setValueAtTime(-18,start);incoming.linearRampToValueAtTime(0,end);
}
function remaining(d){return (d.buffer.duration-position(d))/d.rate;}
function fadeLength(d){return Number($("fade-bars").value)*4*beatDuration(d)/d.rate;}
function mixMode(){return $("mix-mode").value;}
function mixingDescription(mode=mixMode()){
 return {beat:"BPM 同步 · 对齐节拍 · 低频交接",sync:"BPM 同步 · 对齐节拍",fade:"保留原速 · 交叉淡化"}[mode];
}
function nextBeatDelay(d){
 const lookahead=.07,period=beatDuration(d),p=position(d)+lookahead*d.rate;
 return lookahead+((d.beatOffset-p)%period+period)%period/d.rate;
}
function transitionCue(d,mode=mixMode()){
 if(mode==="fade"||!d.quantize)return d.cue;
 return snapDeckBeat(d,d.cue);
}
function transitionLabel(label="⇄ 智能转场",disabled=false){
 const button=$("transition");button.textContent=label;button.disabled=disabled;
}
let bridgeInferenceSeconds=4.5;
let automaticSelection=null;
function automaticCueEnabled(){return $("auto-cue").checked;}
function plannerTrack(d){
 return {duration:d.buffer.duration,position:position(d),bpm:d.bpm,beatOffset:d.beatOffset,rate:d.rate,
  pitchRate:(d.sourceTempo||tempoRepresentation(d)).locked?1:d.rate,keyLock:d.keyLock,
  cue:transitionCue(d),manualCue:d.manualCue,analysis:d.analysisGrid||d.analysis,loop:sourceLoop(d)};
}
function selectMixPlan(out,incoming,manual,useAI,forceRaw=false){
 const mode=mixMode(),autoCue=automaticCueEnabled(),fadeBars=Number($("fade-bars").value);
 const left=plannerTrack(out),right=plannerTrack(incoming);
 if(forceRaw)right.keyLock=false;
 const cacheKey=JSON.stringify([out.id,out.serial,incoming.serial,out.rate,incoming.rate,incoming.cue,incoming.manualCue,left.pitchRate,right.keyLock,
  out.analysis?.bpm,incoming.analysis?.bpm,out.gridShift,incoming.gridShift,out.quantize,incoming.quantize,mode,autoCue,fadeBars,useAI,left.loop]);
 if(!manual&&automaticSelection?.key===cacheKey)return automaticSelection.plan;
 const plan=TransitionPlanner.select({out:left,incoming:right,manual,useAI,autoCue,mode,fadeBars,inferenceSeconds:bridgeInferenceSeconds});
 if(!manual)automaticSelection={key:cacheKey,plan};
 return plan;
}
function displayMatchPlan(out,incoming,plan){
 const label=$("match-status");if(!label)return;
 const type=plan.manualCue?"CUE":plan.analyzed?"自动选点":"基础节拍";
 const time=value=>formatTime(value)+"."+Math.floor((value%1)*10);
 const positions=out.id.toUpperCase()+" "+time(plan.anchor)+" → "+incoming.id.toUpperCase()+" "+time(plan.cue);
 const text=type+" "+positions+(plan.analyzed?" · 评分 "+Math.round(plan.match.score*100)+"/100":"");
 if(label.textContent!==text)label.textContent=text;
 label.title=positions+(plan.analyzed?"；节奏 "+Math.round(plan.match.rhythm*100)+"，调性 "+Math.round(plan.match.harmonic*100)+"，能量 "+Math.round(plan.match.energy*100)+"（启发式匹配分，满分 100）":"；依据节拍网格与实际 CUE");
}
function holdPattern(out,plan){
 if(!out.source||out.source.loop||plan.phraseEnd-plan.anchor<.3)return;
 const p=position(out);out.autoLoop=true;
 if(p>=plan.phraseEnd-.015){
  play(out,context.currentTime,plan.anchor);
 }
 setSourceLoop(out,out.source,plan.anchor,plan.phraseEnd);
 setStatus(out,"PLAYING","等待 AI 转场 · 保留当前乐句");
}
function plannedBeatDelay(out,plan){
 const p=position(out),lookahead=.075,lead=lookahead*out.rate;
 if(p+lead<=plan.anchor)return Math.max(lookahead,(plan.anchor-p)/out.rate);
 const loop=sourceLoop(out);
 if(loop){
  const length=loop.end-loop.start;
  if(length>.1&&plan.anchor>=loop.start-.002&&plan.anchor<loop.end){
   let wrap=loop.end-p+plan.anchor-loop.start;
   if(wrap<lead)wrap+=length;
   return Math.max(lookahead,wrap/out.rate);
  }
 }
 return nextBeatDelay(out);
}
function holdOutgoing(wait){
 if(!wait.out.playing||(!wait.useAI&&!wait.analysisWaiting&&!wait.tempoWaiting))return;
 if(wait.plan&&wait.patternHold)holdPattern(wait.out,wait.plan);
 else if(remaining(wait.out)<Math.max(4,beatDuration(wait.out)*9))ensureTailLoop(wait.out);
}
function sampleRms(buffer,start,seconds){
 const from=Math.max(0,Math.floor(start*buffer.sampleRate)),to=Math.min(buffer.length,Math.ceil((start+seconds)*buffer.sampleRate));
 const stride=Math.max(1,Math.floor((to-from)/24000));let sum=0,count=0,peak=0;
 for(let channel=0;channel<Math.min(2,buffer.numberOfChannels);channel++){
  const data=buffer.getChannelData(channel);
  for(let i=from;i<to;i+=stride){const value=data[i];sum+=value*value;peak=Math.max(peak,Math.abs(value));count++;}
 }
 return {rms:Math.sqrt(sum/Math.max(1,count)),peak};
}
function bridgeLevel(out,incoming,plan,cue,buffer,bridgeCue,bridgeSeconds){
 const outLevel=sampleRms(out.buffer,plan.anchor,plan.phraseEnd-plan.anchor).rms*out.volume.gain.value;
 const inLevel=sampleRms(incoming.buffer,cue,plan.rightSeconds).rms*incoming.volume.gain.value;
 const ai=sampleRms(buffer,bridgeCue,bridgeSeconds);
 const target=Math.sqrt((outLevel*outLevel+inLevel*inLevel)/2);
 if(ai.rms<.001||target<.001)return {gain:0,match:0};
 const gain=Math.min(1.8,.92/Math.max(.001,ai.peak),target/ai.rms);
 return {gain,match:Math.min(1,ai.rms*gain/target)};
}
function smoothStep(x){const p=Math.max(0,Math.min(1,x));return p*p*(3-2*p);}
function scheduleBassOwnership(out,incoming,start,duration){
 const handoff=x=>smoothStep((x-.3)/.4);
 const db=amplitude=>20*Math.log10(Math.max(.126,amplitude));
 out.mixLow.gain.cancelScheduledValues(start);incoming.mixLow.gain.cancelScheduledValues(start);
 out.mixLow.gain.setValueCurveAtTime(curve(x=>db(Math.cos(Math.PI/2*handoff(x)))),start,duration);
 incoming.mixLow.gain.setValueCurveAtTime(curve(x=>db(Math.sin(Math.PI/2*handoff(x)))),start,duration);
}
async function smartTransition(manual=true){
 if(transition||pendingTransition||!context)return;
 let out=active?decks[active]:null;if(!out?.playing)out=Object.values(decks).find(d=>d.playing);
 const incoming=out&&other(out);
 if(!out||!incoming.buffer||incoming.generating||(setSession.running&&!setSession.deckReady(incoming))){if(manual)notify("请先准备另一侧音乐并播放当前 Deck",true);return;}
 if([out,incoming].some(d=>d.tempoPending||d.tempoTarget!=null)){
  if(manual)notify("正在准备保调变速，请稍后转场");
  if(!manual&&remaining(out)<Math.max(4,beatDuration(out)*9))ensureTailLoop(out);
  return;
 }
 const mode=mixMode(),useAI=$("ai-bridge").checked;
 const patternHold=useAI&&config.mode!=="demo"&&config.mode!=="generic";
 const wait={out,incoming,manual,useAI,plan:null,patternHold,analysisWaiting:true};
 pendingTransition=wait;
 transitionLabel("分析 BPM / Key / Pattern…",true);
 $("match-status").textContent="正在寻找兼容的最近乐句…";
 try{await audioReady();}catch(err){if(pendingTransition===wait){cancelTransition();notify("无法启动音频："+err.message,true);}return;}
 holdOutgoing(wait);
 await waitForTrackAnalysis([out,incoming]);
 if(pendingTransition!==wait)return;
 if(!out.playing||incoming.generating){cancelTransition();return;}
 wait.analysisWaiting=false;
 let plan=selectMixPlan(out,incoming,manual,patternHold);
 wait.plan=plan;wait.tempoWaiting=true;
 transitionLabel("正在准备 Key Lock…",true);incoming.tempoPending=true;updateTimingStatus(incoming);holdOutgoing(wait);
 let incomingTempo;
 try{incomingTempo=await prepareDeckTempo(incoming,plan.incomingRate);}
 catch(error){if(pendingTransition===wait)incomingTempo=TempoEngine.raw(incoming.buffer,plan.incomingRate,error.message);}
 if(incoming.tempoTarget==null){incoming.tempoPending=false;updateTimingStatus(incoming);}
 if(pendingTransition!==wait||!out.playing||incoming.generating||!incomingTempo){if(pendingTransition===wait)cancelTransition();return;}
 wait.tempoWaiting=false;
 if(incomingTempo.fallback&&incoming.keyLock){plan=selectMixPlan(out,incoming,manual,patternHold,true);wait.plan=plan;}
 const cue=plan.cue;wait.key=bridgeKey(out,incoming,cue,plan);
 displayMatchPlan(out,incoming,plan);
 transitionLabel(useAI?"正在准备 AI 转场…":"正在对齐选定乐句…",true);
 let readyBridge=null;
 if(useAI){
  $("session-state").textContent="等待 AI 转场音乐";
  holdOutgoing(wait);
  readyBridge=await ensureBridge(out,incoming,cue,plan,manual,incomingTempo);
  if(pendingTransition!==wait)return;
 }
 if(!out.playing||incoming.generating||wait.key!==bridgeKey(out,incoming,cue,plan)){
  cancelTransition();return;
 }
 pendingTransition=null;
 applyPreparedTempo(incoming,plan.incomingRate,incomingTempo);
 // Keep the selected source phrase available if generation is delayed or
 // the current recording would otherwise end before the requested overlap.
 if(!out.source?.loop&&(position(out)+.075*out.rate>plan.anchor||
   out.buffer.duration-plan.anchor<plan.mixSeconds*out.rate+.05))holdPattern(out,plan);
 if(readyBridge&&wait.patternHold)holdPattern(out,plan);
 let delay=plannedBeatDelay(out,plan);
 const requested=plan.mixSeconds;
 if(!out.source.loop&&remaining(out)<delay+.12)delay=.02;
 const start=context.currentTime+delay,available=out.source.loop?requested:Math.max(.12,remaining(out)-delay-.04);
 const duration=Math.max(.12,Math.min(requested,available,(incoming.buffer.duration-cue)/incoming.rate*.8));
 // Keep the real outgoing recording flowing through the whole blend when
 // the planned boundary can be reached without another loop iteration.
 if(readyBridge&&out.autoLoop&&!out.loop){
  const at=position(out)+delay*out.rate;
  const loop=sourceLoop(out);if(loop&&at<loop.end-.025&&out.buffer.duration-at>duration*out.rate+.1)releaseAutoLoop(out);
 }
 transition={out,incoming,start,duration,end:start+duration,cue,plan,ai:false,aiFallback:useAI&&!readyBridge};
 const from=Number($("crossfade").value)/100,to=out.id==="a"?1:0;
 if(readyBridge&&duration>=.5&&readyBridge.buffer.duration>=2){
  const liveBeat=beatDuration(out)/out.rate;
  const sync=mode!=="fade",bridgeRate=sync?TransitionPlanner.tempoRate({bpm:out.bpm,rate:out.rate},{bpm:readyBridge.info.bpm,rate:1},mode):1;
  const bridgeCue=sync?readyBridge.info.beatOffset:0;
  const span=Math.min(duration,(readyBridge.buffer.duration-bridgeCue)/bridgeRate);
  const offset=sync?Math.floor((duration-span)/2/liveBeat)*liveBeat:(duration-span)/2;
  const level=bridgeLevel(out,incoming,plan,cue,readyBridge.buffer,bridgeCue,span*bridgeRate);
  const aiEnvelope=x=>{
   const phase=(x*duration-offset)/span;
   return phase>0&&phase<1?.68*Math.pow(Math.sin(Math.PI*phase),2):0;
  };
  const pairEnvelope=x=>Math.sqrt(Math.max(0,1-Math.pow(aiEnvelope(x)*level.match,2)));
  const cross=x=>from+(to-from)*smoothStep(x);
  const bridgeTempo=readyBridge.tempo&&Math.abs(readyBridge.tempo.rate-bridgeRate)<1e-6?readyBridge.tempo:TempoEngine.raw(readyBridge.buffer,bridgeRate);
  bridgeSource=context.createBufferSource();bridgeSource.buffer=bridgeTempo.buffer;bridgeSource.playbackRate.value=bridgeTempo.nativeRate;
  bridgeSource.connect(bridgeLow);bridgeSource.start(start+offset,bridgeCue*bridgeTempo.scale,span*bridgeRate*bridgeTempo.scale);
  scheduleFade(decks.a.fade,curve(x=>Math.cos(cross(x)*Math.PI/2)*pairEnvelope(x)),start,duration);
  scheduleFade(decks.b.fade,curve(x=>Math.sin(cross(x)*Math.PI/2)*pairEnvelope(x)),start,duration);
  scheduleFade(bridgeGain,curve(x=>aiEnvelope(x)*level.gain),start,duration);
  if(mode==="beat")scheduleBassOwnership(out,incoming,start,duration);
  bridgeLow.gain.cancelScheduledValues(start);
  bridgeLow.gain.setValueAtTime(mode==="beat"?-18:0,start);
  play(incoming,start,cue);transition.ai=true;
  $("bridge-status").textContent="AI 转场进行中 · "+mixingDescription(mode)+(bridgeTempo.fallback?" · AI 片段保调失败":"");
 }else{
  play(incoming,start,cue);
  scheduleFade(decks.a.fade,curve(x=>Math.cos((from+(to-from)*smoothStep(x))*Math.PI/2)),start,duration);
  scheduleFade(decks.b.fade,curve(x=>Math.sin((from+(to-from)*smoothStep(x))*Math.PI/2)),start,duration);
  if(mode==="beat"){
   const lowSwap=out.mixLow.gain,inLow=incoming.mixLow.gain;
   const swapAt=Math.min(duration*.8,Math.max(duration*.2,Math.round(duration*.5/(beatDuration(out)/out.rate))*(beatDuration(out)/out.rate)));
   bassSwap(lowSwap,inLow,start,start+swapAt);
  }
  if(useAI){transition.aiFallback=true;notify("AI 转场不可用，正在使用 "+mixingDescription(mode),true);}
  $("bridge-status").textContent=(useAI?"AI 转场不可用 · ":"")+mixingDescription(mode)+" · 混音中";
 }
 transitionLabel("⇄ 转场进行中",true);$("session-state").textContent=transition.ai?"AI 过渡进行中":"智能混音进行中";
}
function completeTransition(){
 const {out,incoming,aiFallback}=transition;stop(out,true);
 if(bridgeSource){try{bridgeSource.disconnect();}catch{}bridgeSource=null;bridgeGain.gain.value=0;holdParam(bridgeLow.gain);bridgeLow.gain.setValueAtTime(0,context.currentTime);}
 incoming.autoLoop=false;active=incoming.id;transition=null;invalidateBridge();flushTrackAnalysis();setCrossfade(active==="a"?0:100);transitionLabel();$("bridge-status").textContent=aiFallback?"AI 转场不可用 · 已完成备用混音":"转场完成";
 if(setSession.running){setSession.retire(out);if(auto)setSession.loadNext(out);}else if(auto)generate(out,true);
}
function cancelTransition(){
 if(pendingTransition){
  const {out}=pendingTransition;pendingTransition=null;releaseAutoLoop(out);flushTrackAnalysis();transitionLabel();
  $("bridge-status").textContent="已取消等待转场";return;
 }
 if(!transition)return;
 const {out,incoming}=transition;const v=Number($("crossfade").value);transition=null;releaseAutoLoop(out);
 if(bridgeSource){try{bridgeSource.stop();}catch{}bridgeSource.disconnect();bridgeSource=null;holdParam(bridgeGain.gain);bridgeGain.gain.setTargetAtTime(0,context.currentTime,.01);holdParam(bridgeLow.gain);bridgeLow.gain.setValueAtTime(0,context.currentTime);}
 if(incoming.started>context.currentTime)stop(incoming);active=v<50?"a":"b";flushTrackAnalysis();transitionLabel();setCrossfade(v);
}
function wavSnippet(buffer,start,seconds,playbackRate=1){
 // The model hears the same two-channel musical pattern and tempo that will
 // be played during the mix, without reducing the context to mono/22 kHz.
 const rate=Math.min(48000,Math.round(buffer.sampleRate));
 const frames=Math.max(1,Math.floor(Math.min(seconds,buffer.duration-start)/playbackRate*rate));
 const channels=2,frameBytes=channels*2,bytes=new Uint8Array(44+frames*frameBytes),v=new DataView(bytes.buffer);
 const ascii=(at,s)=>{for(let i=0;i<s.length;i++)bytes[at+i]=s.charCodeAt(i);};
 ascii(0,"RIFF");v.setUint32(4,36+frames*frameBytes,true);ascii(8,"WAVE");ascii(12,"fmt ");v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,channels,true);v.setUint32(24,rate,true);v.setUint32(28,rate*frameBytes,true);v.setUint16(32,frameBytes,true);v.setUint16(34,16,true);ascii(36,"data");v.setUint32(40,frames*frameBytes,true);
 const samples=[buffer.getChannelData(0),buffer.getChannelData(Math.min(1,buffer.numberOfChannels-1))],step=buffer.sampleRate*playbackRate/rate;
 for(let i=0;i<frames;i++){
  const at=Math.min(buffer.length-1,start*buffer.sampleRate+i*step),idx=Math.floor(at),next=Math.min(buffer.length-1,idx+1),fraction=at-idx;
  for(let c=0;c<channels;c++){
   const value=samples[c][idx]*(1-fraction)+samples[c][next]*fraction;
   v.setInt16(44+i*frameBytes+c*2,Math.round(Math.max(-1,Math.min(1,value))*32767),true);
  }
 }
 let str="";for(let i=0;i<bytes.length;i+=8192)str+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(str);
}
function tempoSnippet(representation,start,seconds){
 // Extract exactly the audio representation the live player will use,
 // including original pitch when a deck's Key Lock is active.
 return wavSnippet(representation.buffer,start*representation.scale,seconds*representation.scale,representation.nativeRate);
}
function invalidateBridge(){bridge=null;bridgeJob=null;automaticSelection=null;}
function bridgeKey(out,incoming,cue,plan){
 return JSON.stringify([out.id,out.serial,incoming.serial,Math.round(out.bpm*out.rate*100),Math.round(cue*1000),mixMode(),out.keyLock,incoming.keyLock,(out.sourceTempo||tempoRepresentation(out)).locked,out.gridShift,incoming.gridShift,plan&&[
  Math.round(plan.anchor*1000),Math.round(plan.phraseEnd*1000),Math.round(plan.rightSeconds*1000),Math.round(plan.incomingRate*1000),Math.round(plan.mixSeconds*1000),plan.modelSeconds
 ],config.mode,config.url,config.model]);
}
function ensureBridge(out,incoming,cue,plan,retry=false,incomingTempo=null){
 if(config.mode==="demo"||config.mode==="generic"){
  $("bridge-status").textContent="此后端不支持 AI 转场 · 将使用所选混音方式";return Promise.resolve(null);
 }
 const key=bridgeKey(out,incoming,cue,plan);
 if(bridge?.key===key)return Promise.resolve(bridge);
 if(bridgeJob?.key===key&&(!bridgeJob.failed||!retry))return bridgeJob.promise;
 const job={key,failed:false,promise:null};bridgeJob=job;
 $("bridge-status").textContent=pendingTransition?"正在生成 AI 转场 · 当前曲目继续播放":"后台准备 AI 转场音乐…";
 job.promise=(async()=>{
  try{
   const started=performance.now();
   const rightTempo=incomingTempo||await prepareDeckTempo(incoming,plan.incomingRate);
   if(bridgeJob!==job||key!==bridgeKey(out,incoming,cue,plan))return null;
   const left=tempoSnippet(out.sourceTempo||tempoRepresentation(out),plan.anchor,plan.phraseEnd-plan.anchor);
   const right=tempoSnippet(rightTempo,cue,plan.rightSeconds);
   const bpm=Math.round(out.bpm*out.rate);
   const r=await fetch("/transition",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...config,left,right,prompt:"Instrumental beat-matched club DJ blend from "+out.trackName+" to "+incoming.trackName+". The provided audio contains the exact upcoming outgoing and incoming musical phrases. Gradually morph their rhythmic patterns, percussion, textures and harmonic character over the entire transition. Use a supportive instrumental arrangement and a continuous groove with no abrupt drop, sudden ending or isolated vocals.",bpm,duration:plan.modelSeconds,from_deck:out.id,to_deck:incoming.id,save:config.save_transitions===true})});
   if(!r.ok)throw Error((await r.json().catch(()=>({detail:r.statusText}))).detail||"转场失败");
   refreshSessionCache(r);
   const buffer=await context.decodeAudioData(await r.arrayBuffer());
   if(bridgeJob!==job)return null;
   if(buffer.duration<2)throw Error("AI 转场片段过短");
   bridgeInferenceSeconds=.65*bridgeInferenceSeconds+.35*Math.max(1,(performance.now()-started)/1000);
   const info=analyze(buffer,bpm),rate=mixMode()!=="fade"?TransitionPlanner.tempoRate({bpm:out.bpm,rate:out.rate},{bpm:info.bpm,rate:1},mixMode()):1;
   let tempo=TempoEngine.raw(buffer,rate);
   if(out.keyLock||incoming.keyLock){
    try{tempo=await TempoEngine.prepare(context,buffer,rate);}catch(error){tempo=TempoEngine.raw(buffer,rate,error.message);}
   }
   if(bridgeJob!==job||key!==bridgeKey(out,incoming,cue,plan))return null;
   bridge={key,buffer,info,tempo};
   $("bridge-status").textContent="AI 过渡片段就绪 · "+buffer.duration.toFixed(1)+"s";
   return bridge;
  }catch(err){
   if(bridgeJob===job){job.failed=true;$("bridge-status").textContent="AI 转场失败 · 将使用所选混音方式";console.warn(err);}
   return null;
  }
 })();
 return job.promise;
}
function maybeBridge(){
 if(!auto||!$("ai-bridge").checked||transition||pendingTransition)return;
 const out=active?decks[active]:Object.values(decks).find(d=>d.playing);
 if(!out?.playing)return;
 const incoming=other(out);
 if(!incoming.buffer||incoming.status==="GENERATING"||incoming.status==="ERROR"||(setSession.running&&!setSession.deckReady(incoming)))return;
 if(out.analysisPending||incoming.analysisPending)return;
 const plan=selectMixPlan(out,incoming,false,config.mode!=="demo"&&config.mode!=="generic");
 displayMatchPlan(out,incoming,plan);ensureBridge(out,incoming,plan.cue,plan);
}
function autoTick(){
 setSession.tick();
 const guided=setSession.running;
 if(pendingTransition){holdOutgoing(pendingTransition);return;}
 if(!auto||!context||transition)return;
 let out=active?decks[active]:null;
 if(!out?.playing){
  out=Object.values(decks).find(d=>d.playing);
  if(!out){
   const ready=Object.values(decks).find(d=>d.buffer&&!d.generating&&d.status!=="ERROR"&&(!guided||setSession.deckReady(d))&&d.offset<d.buffer.duration-.1);
   if(ready){active=ready.id;setCrossfade(ready.id==="a"?0:100);play(ready,context.currentTime,ready.offset);maybeBridge();}
   else if(!decks.a.generating){if(guided)setSession.loadNext(decks.a);else if(Date.now()>(decks.a.retryAfter||0))generate(decks.a,true);}
   return;
  }active=out.id;
 }
 const next=other(out);
 const nextReady=next.buffer&&!next.generating&&next.status!=="ERROR"&&(!guided||setSession.deckReady(next));
 if(!nextReady&&!next.generating){if(guided)setSession.loadNext(next);else if(Date.now()>(next.retryAfter||0))generate(next,true);}
 if(nextReady)maybeBridge();
 const liveAI=$("ai-bridge").checked&&nextReady&&config.mode!=="demo"&&config.mode!=="generic";
 const plan=nextReady&&!out.analysisPending&&!next.analysisPending?selectMixPlan(out,next,false,liveAI):null;
 if(plan)displayMatchPlan(out,next,plan);
 const due=plan?position(out)>=plan.anchor-.6*out.rate:remaining(out)<=fadeLength(out)+.6;
 if(nextReady&&(out.autoLoop||due)){smartTransition(false);return;}
 if(!nextReady&&(guided||$("loop-fallback").checked)&&remaining(out)<Math.max(4,beatDuration(out)*9))ensureTailLoop(out);
}
function drawWave(canvas,d,mini=false){
 const width=canvas.clientWidth,height=canvas.clientHeight,dpr=Math.min(2,window.devicePixelRatio||1);
 if(!width||!height)return;
 if(canvas.width!==Math.round(width*dpr)||canvas.height!==Math.round(height*dpr)){canvas.width=Math.round(width*dpr);canvas.height=Math.round(height*dpr);}
 const c=canvas.getContext("2d");c.setTransform(dpr,0,0,dpr,0,0);c.clearRect(0,0,width,height);c.fillStyle="#101319";c.fillRect(0,0,width,height);
 c.strokeStyle="#29303a";c.lineWidth=.7;c.beginPath();c.moveTo(0,height/2);c.lineTo(width,height/2);c.stroke();
 if(!d.buffer){c.textAlign="center";c.font="11px Segoe UI";c.fillStyle="#657183";c.fillText(mini?"—":"暂无音频波形",width/2,height/2-7);return;}
 const pos=position(d)/d.buffer.duration*width,bar=mini?2:3;
 for(let x=0;x<width;x+=bar){
  const p=d.peaks[Math.min(d.peaks.length-1,Math.floor(x/width*d.peaks.length))],h=Math.max(1,p*(height-7));
  c.fillStyle=x<=pos?colors[d.id]:d.id==="a"?"#396b68":"#625788";c.fillRect(x,(height-h)/2,bar-1,h);
 }
 if(!mini){
  const analysis=d.analysisGrid||d.analysis,beat=beatDuration(d),bars=4*beat;
  const markers=analysis?.downbeats?.length?analysis.downbeats:Array.from({length:Math.ceil(d.buffer.duration/bars)},(_,i)=>d.beatOffset+i*bars);
  const drawMarkers=(list,style,weight)=>{c.strokeStyle=style;c.lineWidth=weight;c.beginPath();for(const t of list){if(t>=d.buffer.duration)break;if(t<0)continue;const x=t/d.buffer.duration*width;c.moveTo(x,0);c.lineTo(x,height);}c.stroke();};
  if(beat/d.buffer.duration*width>=4){const beats=analysis?.beats?.length?analysis.beats:Array.from({length:Math.ceil(d.buffer.duration/beat)},(_,i)=>d.beatOffset+i*beat);drawMarkers(beats,"#ffffff12",.7);}
  drawMarkers(markers,"#ffffff30",1);
  c.fillStyle=colors[d.id];c.fillRect(Math.max(0,d.cue/d.buffer.duration*width-1),0,2,10);
 }
 const loop=sourceLoop(d);if(loop){c.fillStyle="#ffffff17";c.fillRect(loop.start/d.buffer.duration*width,0,(loop.end-loop.start)/d.buffer.duration*width,height);}
 c.fillStyle="#eef1f4";c.fillRect(Math.max(0,pos-1),0,2,height);
}
function formatTime(seconds){const s=Math.floor(Math.max(0,seconds||0));return String(Math.floor(s/60)).padStart(2,"0")+":"+String(s%60).padStart(2,"0");}
function updateMeter(analyzer,els){
 let value=0;
 if(analyzer){const array=new Float32Array(analyzer.fftSize);analyzer.getFloatTimeDomainData(array);value=Math.sqrt(array.reduce((sum,v)=>sum+v*v,0)/array.length);}
 const n=Math.max(0,Math.min(12,Math.round((20*Math.log10(Math.max(.00001,value))+48)/4)));
 for(const el of els)Array.from(el.children).forEach((node,i)=>node.classList.toggle("live",i<n));
}
function render(){
 for(const d of Object.values(decks)){
  const p=position(d),dur=d.buffer?.duration||0;
  $("current-"+d.id).textContent=formatTime(p);$("duration-"+d.id).textContent=d.buffer?"−"+formatTime(dur-p):"00:00";
  $("bpm-"+d.id).innerHTML=(d.bpm?(d.bpm*d.rate).toFixed(1):"—")+"<small>BPM</small>";
  $("play-"+d.id).textContent=d.playing?"Ⅱ PAUSE":"▶ PLAY";$("loop-"+d.id).classList.toggle("active",d.loop||d.autoLoop);$("sync-"+d.id).classList.toggle("active",Math.abs(d.rate-1)>.001);
  $("disc-"+d.id).style.setProperty("--rotation",(p*100%360)+"deg");
  const tempo=((d.tempoTarget??d.rate)-1)*100;$("tempo-"+d.id).value=tempo;$("tempo-val-"+d.id).textContent=(tempo>0?"+":"")+tempo.toFixed(1)+"%";
  $("overview-"+d.id).textContent=d.buffer?formatTime(p)+" / "+formatTime(dur):d.status==="GENERATING"?"正在生成…":"等待加载";
  drawWave($("wave-"+d.id),d);drawWave($("overview-wave-"+d.id),d,true);updateMeter(d.channelAnalyser,[$("channel-meter-"+d.id)]);
 }
 updateMeter(analyser,[...$("meter").children]);if(context)$("audio-state").textContent=Math.round(context.sampleRate/1000)+" kHz / "+context.state.toUpperCase();
 if(transition){const t=transition,progress=Math.max(0,Math.min(1,(context.currentTime-t.start)/t.duration));$("crossfade").value=t.out.id==="a"?progress*100:100-progress*100;if(context.currentTime>=t.end)completeTransition();}
 else $("session-state").textContent=pendingTransition?(pendingTransition.useAI?"等待 AI 转场音乐":"正在准备混音"):auto?"AUTO DJ 运行中":"手动模式";
 requestAnimationFrame(render);
}
function setAuto(enabled){auto=enabled;$("auto-btn").classList.toggle("auto-on",auto);$("auto-btn").textContent=auto?"■ AUTO DJ":"▶ AUTO DJ";if(auto)audioReady().then(()=>{autoTick();maybeBridge();});else if(pendingTransition&&!pendingTransition.manual)cancelTransition();}
function saveMixOptions(){
 try{localStorage.setItem("pulse-mix-options",JSON.stringify({ai:$("ai-bridge").checked,mode:mixMode(),autoCue:automaticCueEnabled(),fadeBars:Number($("fade-bars").value)}));}catch{}
}
function restoreMixOptions(){
 try{
  const options=JSON.parse(localStorage.getItem("pulse-mix-options")||"{}");
  if(typeof options.ai==="boolean")$("ai-bridge").checked=options.ai;
  if(["beat","sync","fade"].includes(options.mode))$("mix-mode").value=options.mode;
  if(typeof options.autoCue==="boolean")$("auto-cue").checked=options.autoCue;
  if([4,8,16].includes(options.fadeBars))$("fade-bars").value=String(options.fadeBars);
 }catch{}
 $("bridge-status").textContent=$("ai-bridge").checked?"AI 转场已开启 · "+mixingDescription():mixingDescription();
}
function showSettings(){
 for(const k of ["mode","url","token","model"])$("backend-"+k).value=config[k]||"";
 $("save-tracks").checked=config.save_tracks===true;$("save-transitions").checked=config.save_transitions===true;
 settingsHelp();$("settings-result").textContent="";$("settings").showModal();audioRouting.showSettings();
}
function settingsHelp(){
 const mode=$("backend-mode").value,demo=mode==="demo";
 for(const id of ["url-label","token-label","model-label"])$(id).classList.toggle("hidden",demo||(id==="model-label"&&mode==="generic"));
 $("local-backend-panel").classList.toggle("hidden",mode!=="local");
 $("backend-help").textContent={
  local:"可以自动安装并启动本机 ACE-Step，也可以连接已运行的模型服务。音乐请求由本机处理。",
  ace:"输入远程 ACE-Step 兼容服务的基础地址及 API Key。",
  generic:"输入完整生成端点地址。POST JSON 请求，直接返回音频或 JSON audio_url。",
  demo:"实时程序合成器，适用于试听播放、混音和自动转场流程。"
 }[mode];
 if(mode==="local")refreshLocalBackend();
}
function renderLocalBackend(result){
 localBackendStatus=result;
 const status=$("local-backend-status"),start=$("start-local-backend"),stop=$("stop-local-backend");
 status.textContent=result.message||"本地模型未运行";
 status.dataset.state=result.state||"stopped";
 status.classList.toggle("error",result.state==="error");
 $("local-backend-logs").textContent=(result.logs||[]).join("\n");
 start.textContent=result.external?"使用独立服务":result.ready?"使用本机服务":result.installed?"启动本地模型":"安装并启动";
 start.disabled=localBackendAction||!!result.busy;
 stop.textContent=result.busy&&result.state!=="stopping"?"取消 / 停止":"停止";
 stop.disabled=localBackendAction||!!result.external||result.state==="stopping"||(!result.busy&&!result.ready);
}
async function refreshLocalBackend(){
 if(localBackendAction||$("backend-mode").value!=="local")return;
 const request=++localBackendRequest;
 try{
  const response=await fetch("/local-backend/status");
  const result=await response.json();
  if(!response.ok)throw Error(result.detail||"本地模型管理不可用");
  if(request===localBackendRequest)renderLocalBackend(result);
 }catch(err){
  if(request===localBackendRequest)renderLocalBackend({state:"error",message:err.message});
 }
}
async function requestLocalBackend(action){
 if(localBackendAction)return;
 if(action==="start"){
  $("backend-url").value=localBackendStatus?.url||"http://127.0.0.1:8001";
  if(localBackendStatus?.ready||localBackendStatus?.external){
   notify("已选择本机模型服务，请保存设置");
   return;
  }
 }
 localBackendAction=true;localBackendRequest++;
 $("start-local-backend").disabled=true;$("stop-local-backend").disabled=true;
 try{
  const response=await fetch("/local-backend/"+action,{method:"POST",headers:{"X-PulseWeave-Action":"local-backend"}});
  const result=await response.json();
  if(!response.ok)throw Error(result.detail||"本地模型操作失败");
  localBackendStatus=result;
 }catch(err){localBackendStatus={state:"error",message:err.message};}
 finally{localBackendAction=false;renderLocalBackend(localBackendStatus);}
}
$("start-local-backend").onclick=()=>requestLocalBackend("start");
$("stop-local-backend").onclick=()=>requestLocalBackend("stop");
setInterval(()=>{if($("settings").open&&$("backend-mode").value==="local")refreshLocalBackend();},2000);
function draftConfig(){
 const data={};for(const k of ["mode","url","token","model"])data[k]=$("backend-"+k).value.trim();
 data.save_tracks=$("save-tracks").checked;data.save_transitions=$("save-transitions").checked;
 if(data.mode!=="demo"){let url;try{url=new URL(data.url);}catch{throw Error("请输入完整的 HTTP/HTTPS 服务地址");}if(!["http:","https:"].includes(url.protocol))throw Error("仅支持 HTTP/HTTPS 服务地址");}
 return data;
}
function updateBackend(){
 const labels={local:"本地 ACE-Step",ace:"远程 ACE-Step",generic:"通用 API",demo:"演示合成器"};
 let configured=false;try{configured=!!localStorage.getItem("pulse-backend");}catch{}
 $("engine-status").innerHTML='<i class="dot"></i>'+(configured?labels[config.mode]:"请选择生成方式");
 $("settings-btn").textContent=configured?"⚙ 设置":"⚙ 选择模型 / API";
 $("settings-btn").classList.toggle("first-run",!configured);
}
$("backend-mode").onchange=settingsHelp;
$("settings-btn").onclick=showSettings;$("close-settings").onclick=()=>$("settings").close();
$("save-settings").onclick=()=>{
 try{
  const draft=draftConfig(),backendChanged=["mode","url","token","model"].some(k=>draft[k]!==config[k]);
  if(backendChanged&&pendingTransition)cancelTransition();
  config=draft;localStorage.setItem("pulse-backend",JSON.stringify({...config,token:""}));updateBackend();
  audioRouting.saveSettings();
  $("settings").close();notify("设置已保存");
  if(backendChanged){invalidateBridge();maybeBridge();}
 }
 catch(err){$("settings-result").textContent=err.message;$("settings-result").className="settings-result error";}
};
$("test-backend").onclick=async()=>{
 const button=$("test-backend"),status=$("settings-result");button.disabled=true;status.className="settings-result";status.textContent="正在测试连接…";
 try{
  const payload=draftConfig(),r=await fetch("/backend/check",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)}),result=await r.json();
  if(!r.ok||!result.ok)throw Error(result.message||result.detail||"连接失败");status.textContent=result.message||"连接成功";
 }catch(err){status.textContent=err.message;status.className="settings-result error";}finally{button.disabled=false;}
};
for(const id of ["a","b"])createDeck(id);createMixer();audioRouting.initializeControls(notify);updateBackend();restoreMixOptions();refreshSessionCache();setSession.init();
$("master").oninput=()=>{const v=Number($("master").value);$("master-value").textContent=v;if(context)master.gain.setTargetAtTime(v/100*.88,context.currentTime,.025);};
$("crossfade").oninput=()=>{if(transition||pendingTransition)cancelTransition();const v=Number($("crossfade").value);setCrossfade(v);const id=v<50?"a":"b";if(decks[id].playing)active=id;maybeBridge();};
$("transition").onclick=()=>smartTransition();$("auto-btn").onclick=()=>setAuto(!auto);
$("ai-bridge").onchange=()=>{
 saveMixOptions();
 if($("ai-bridge").checked){$("bridge-status").textContent="AI 转场已开启 · "+mixingDescription();maybeBridge();}
 else{if(pendingTransition)cancelTransition();invalidateBridge();$("bridge-status").textContent=mixingDescription();}
};
$("mix-mode").onchange=()=>{saveMixOptions();if(pendingTransition)cancelTransition();invalidateBridge();$("bridge-status").textContent=mixingDescription();maybeBridge();};
$("auto-cue").onchange=()=>{saveMixOptions();if(pendingTransition)cancelTransition();invalidateBridge();$("match-status").textContent=automaticCueEnabled()?"自动选点 · 等待两侧音轨":"使用 CUE 点 · 等待转场";maybeBridge();};
$("fade-bars").onchange=()=>{saveMixOptions();if(pendingTransition)cancelTransition();invalidateBridge();maybeBridge();};
document.addEventListener("keydown",e=>{
 if(["INPUT","TEXTAREA","SELECT","BUTTON"].includes(e.target.tagName)||$("settings").open)return;
 if(e.code==="Space"){e.preventDefault();const d=active?decks[active]:decks.a;d.playing?pause(d):startManual(d);}
 if(e.key.toLowerCase()==="t")smartTransition();
});
setInterval(autoTick,250);requestAnimationFrame(render);
