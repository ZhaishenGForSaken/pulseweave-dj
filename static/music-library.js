/* Persistent music library and local master-output capture. */
(() => {
 "use strict";
 const get=id=>document.getElementById(id);
 const make=(tag,text,cls)=>{
  const element=document.createElement(tag);if(text!==undefined)element.textContent=text;
  if(cls)element.className=cls;return element;
 };
 const writes={"X-Pulse-Library":"1"};
 const jsonHeaders={...writes,"Content-Type":"application/json"};
 async function api(path,options={}){
  const response=await fetch(path,options);
  if(!response.ok){let message="操作失败 ("+response.status+")";try{const item=await response.json();if(typeof item.detail==="string")message=item.detail;}catch{}throw Error(message);}
  return response.json();
 }
 function clock(seconds){
  if(!Number.isFinite(seconds)||seconds<0)return "—";
  const s=Math.floor(seconds),m=Math.floor(s/60),h=Math.floor(m/60);
  return h?String(h)+":"+String(m%60).padStart(2,"0")+":"+String(s%60).padStart(2,"0"):String(m).padStart(2,"0")+":"+String(s%60).padStart(2,"0");
 }
 function audioUrl(id,download=false){return "/library/audio/"+encodeURIComponent(id)+(download?"?download=1":"");}
 function currentDecks(){return typeof decks==="undefined"?{}:decks;}
 const sourceNames={generated:"AI 生成",transition:"AI 转场",imported:"导入音乐",recording:"完整混音"};
 const button=(label,action,title)=>{
  const b=make("button",label);b.type="button";if(title)b.title=title;b.onclick=action;return b;
 };

 class MusicLibrary {
  constructor(){this.items=[];this.preview=null;this.previewId=null;this.previewMaster=false;this.loading=false;this.analysisIds=new Set();}
  init(){
   const panel=get("library-panel");if(!panel||this.panel)return;
   this.panel=panel;panel.classList.add("pw-library");
   const heading=make("div",undefined,"pw-lib-heading"),title=make("h2","音乐库"),count=make("span","0 首","pw-lib-count");
   heading.append(title,count);this.count=count;
   const tools=make("div",undefined,"pw-lib-tools");
   this.search=document.createElement("input");this.search.type="search";this.search.placeholder="搜索名称 / BPM / 调性 / 风格…";this.search.setAttribute("aria-label","搜索音乐库");this.search.oninput=()=>this.render();
   this.filter=document.createElement("select");this.filter.setAttribute("aria-label","音频类别");
   for(const [value,label] of [["all","全部"],["generated","AI 生成"],["transition","AI 转场"],["imported","导入音乐"],["recording","完整混音"]]){const opt=make("option",label);opt.value=value;this.filter.append(opt);}
   this.filter.onchange=()=>this.render();
   this.favorites=false;this.favoriteFilter=button("☆ 收藏",()=>{this.favorites=!this.favorites;this.favoriteFilter.classList.toggle("active",this.favorites);this.render();});
   const input=document.createElement("input");input.type="file";input.accept="audio/*,.wav,.mp3,.flac,.ogg,.m4a,.webm,.aiff,.opus,.aac";input.multiple=true;input.hidden=true;
   input.onchange=()=>{const files=[...input.files];input.value="";void this.importFiles(files);};
   tools.append(this.search,this.filter,this.favoriteFilter,button("＋ 导入音乐",()=>input.click()),button("↻ 刷新",()=>void this.refresh(true)),input);
   this.message=make("div","生成并保存的音乐与录制混音将自动出现。导入的文件会复制到本地曲库。","pw-lib-status");
   this.list=make("div",undefined,"pw-lib-list");this.list.setAttribute("role","list");
   const footer=make("div","预听时优先使用独立耳机输出；现场播放期间没有独立耳机时禁止主输出预听。","pw-lib-note");
   panel.append(heading,tools,this.message,this.list,footer);
   void this.refresh();
   setInterval(()=>{if(this.panel.getClientRects().length&&!this.loading)void this.refresh();this.stopUnsafePreview();},5000);
   setInterval(()=>this.stopUnsafePreview(),350);
  }
  status(message,error=false){if(this.message){this.message.textContent=message;this.message.classList.toggle("error",error);}}
  async refresh(force=false){
   if(this.loading&&!force)return this.items;
   this.loading=true;
   try{
    const data=await api("/library");this.items=Array.isArray(data.items)?data.items:[];this.libraryPath=data.library_path;this.recordingsPath=data.recordings_path;
    this.render();return this.items;
   }catch(err){this.status("无法读取曲库："+err.message,true);return this.items;}
   finally{this.loading=false;}
  }
  render(){
   if(!this.list)return;
   const search=this.search.value.trim().toLowerCase(),kind=this.filter.value;
   const items=this.items.filter(item=>(kind==="all"||item.source===kind)&&(!this.favorites||item.favorite)&&(!search||[item.title,item.genre,item.key,item.bpm,sourceNames[item.source]].join(" ").toLowerCase().includes(search)));
   this.count.textContent=items.length+" / "+this.items.length;
   const fragment=document.createDocumentFragment();
   if(!items.length)fragment.append(make("div","暂无符合条件的音乐。使用上方导入，或开启生成音乐的自动保存。","pw-lib-empty"));
   for(const item of items)fragment.append(this.row(item));
   this.list.replaceChildren(fragment);
  }
  row(item){
   const row=make("div",undefined,"pw-lib-row");row.setAttribute("role","listitem");row.dataset.itemId=item.id;
   const body=make("div",undefined,"pw-lib-item-info"),name=make("strong",item.title,"pw-lib-item-name");name.title=item.title;
   const bits=[sourceNames[item.source]||item.source,item.bpm?item.bpm.toFixed(1)+" BPM":"BPM —",item.key||"Key —",clock(item.duration),item.genre||"风格 —"];
   if(item.created_at){const date=new Date(item.created_at);if(!Number.isNaN(date.getTime()))bits.push(date.toLocaleDateString());}
   if(item.incomplete)bits.push("恢复的片段");
   body.append(name,make("div",bits.join(" · "),"pw-lib-meta"));
   const controls=make("div",undefined,"pw-lib-actions");
   const fav=button(item.favorite?"★":"☆",()=>void this.edit(item.id,{favorite:!item.favorite}),"收藏 / 取消收藏");fav.classList.toggle("active",item.favorite);
   const preview=button(this.previewId===item.id?"停止":"预听",()=>void this.togglePreview(item),"使用独立耳机或空闲主输出预听");
   const loadA=button("A",()=>void this.load(item.id,"a"),"载入 Deck A（仅限空闲 Deck）"),loadB=button("B",()=>void this.load(item.id,"b"),"载入 Deck B（仅限空闲 Deck）");
   const analyzing=this.analysisIds.has(item.id),analyse=button(analyzing?"分析中":"分析",()=>void this.analyzeItem(item), "读取音频并分析 BPM 与调性");analyse.disabled=analyzing;
   const edit=button("编辑",()=>this.editInfo(item),"编辑歌曲名称及风格");
   const download=make("a","导出","pw-lib-link");download.href=audioUrl(item.id,true);download.download="";download.title="另存本地音频文件";
   const remove=button("移除",()=>void this.remove(item),"从曲库移除");
   controls.append(fav,preview,loadA,loadB,analyse,edit,download,remove);
   row.append(body,controls);return row;
  }
  async edit(id,changes){
   try{await api("/library/item/"+encodeURIComponent(id),{method:"PATCH",headers:jsonHeaders,body:JSON.stringify(changes)});await this.refresh(true);}
   catch(err){this.status(err.message,true);}
  }
  editInfo(item){
   const title=window.prompt("音乐名称",item.title);if(title===null)return;
   const genre=window.prompt("音乐风格（可留空）",item.genre||"");if(genre===null)return;
   void this.edit(item.id,{title,genre});
  }
  async importFiles(files){
   if(!files.length)return;
   this.status("正在复制 "+files.length+" 个音频到本地音乐库…");
   let completed=0;const errors=[];
   for(const file of files){
    try{
     if(file.size>256*1024*1024)throw Error("音频文件超过 256 MB");
     const params=new URLSearchParams({filename:file.name});
     const item=await api("/library/import?"+params,{method:"POST",headers:{...writes,"Content-Type":"application/octet-stream"},body:file});
     completed++;await this.refresh(true);
     // Analyze after the audio copy is safely saved; an unsupported decoder never loses the file.
     try{await this.analyzeItem(item,file);}catch{}
    }catch(err){errors.push(file.name+"："+err.message);}
   }
   this.status("已导入 "+completed+" 首音乐"+(errors.length?"。失败："+errors.join("；"):""),!!errors.length);
  }
  async load(id,deckId){
   const item=this.items.find(row=>row.id===id);if(!item)throw Error("未找到音乐");
   const deck=currentDecks()[deckId];
   if(!deck||deck.playing||deck.generating){this.status("请先停止或等待 Deck "+deckId.toUpperCase()+" 生成完成。",true);return false;}
   try{
    await audioReady();const response=await fetch(audioUrl(id));if(!response.ok)throw Error("无法读取音频文件");
    const array=await response.arrayBuffer();
    if(deck.playing||deck.generating)throw Error("Deck 当前正忙，请稍后重试");
    await installTrack(deck,array,item.title,item.bpm,item.source==="generated"||item.source==="transition");
    const serial=deck.serial;
    this.status("“"+item.title+"” 已载入 Deck "+deckId.toUpperCase());
    void Promise.resolve(deck.analysisPromise).then(async()=>{
     if(deck.serial!==serial)return;
     const analysis=deck.analysis;
     const changes={duration:deck.buffer?.duration??item.duration,bpm:analysis?.bpm??deck.bpm,key:analysis?.key?.name??item.key};
     await this.edit(id,changes);
    }).catch(()=>{});
    return true;
   }catch(err){this.status("载入失败："+err.message,true);return false;}
  }
  async analyzeItem(item,file){
   if(this.analysisIds.has(item.id))return;
   this.analysisIds.add(item.id);this.render();
   try{
    await audioReady();
    let raw;if(file)raw=await file.arrayBuffer();else{const response=await fetch(audioUrl(item.id));if(!response.ok)throw Error("无法读取音频");raw=await response.arrayBuffer();}
    const buffer=await context.decodeAudioData(raw);
    const wave=await analysisWave(buffer);
    const info=await api("/analyze",{method:"POST",headers:{"Content-Type":"audio/wav"},body:wave});
    await this.edit(item.id,{duration:buffer.duration,bpm:Number.isFinite(info.bpm)?info.bpm:undefined,key:info.key?.name||""});
   }catch(err){this.status("音频分析失败："+err.message,true);}
   finally{this.analysisIds.delete(item.id);this.render();}
  }
  async togglePreview(item){
   if(this.previewId===item.id){this.stopPreview();return;}
   this.stopPreview();
   try{
    await audioReady();
    const headphone=audioRouting.cueActual!=="none"&&!audioRouting.sameOutput(audioRouting.masterActual,audioRouting.cueActual)&&!audioRouting.uncertainOutput(audioRouting.masterActual,audioRouting.cueActual);
    const playing=Object.values(currentDecks()).some(d=>d.playing);
    if(!headphone&&(playing||window.mixRecording?.active))throw Error("现场播放或录制期间请先配置独立耳机输出。");
    const output=headphone?audioRouting.cueActual:audioRouting.masterActual;
    const audio=new Audio(audioUrl(item.id));this.preview=audio;this.previewId=item.id;this.previewMaster=!headphone;
    audio.volume=headphone?Math.min(.6,audioRouting.preferences.volume/100):.3;
    audio.onended=()=>{if(this.preview===audio)this.stopPreview();};audio.onerror=()=>{if(this.preview===audio){this.stopPreview();this.status("该音频无法预听。",true);}};
    if(typeof audio.setSinkId==="function")await audio.setSinkId(audioRouting.sinkId(output));
    else if(output!=="default")throw Error("无法选定预听输出设备。");
    if(this.preview!==audio)return;
    // The transport may have started during asynchronous output selection.
    this.stopUnsafePreview();if(this.preview!==audio)return;
    await audio.play();if(this.preview!==audio){audio.pause();return;}
    this.status("预听："+item.title+" · "+(headphone?"耳机":"空闲主输出"));this.render();
   }catch(err){this.stopPreview();this.status(err.message,true);}
  }
  stopPreview(){
   if(this.preview){this.preview.onended=null;this.preview.onerror=null;this.preview.pause();this.preview.removeAttribute("src");this.preview.load();}
   this.preview=null;this.previewId=null;this.previewMaster=false;this.render();
  }
  stopMasterPreview(){if(this.previewMaster)this.stopPreview();}
  stopUnsafePreview(){
   if(!this.preview)return;
   if(this.previewMaster){if(Object.values(currentDecks()).some(deck=>deck.playing)||window.mixRecording?.active)this.stopPreview();}
   else if(!audioRouting||audioRouting.cueActual==="none"||audioRouting.sameOutput(audioRouting.masterActual,audioRouting.cueActual)||audioRouting.uncertainOutput(audioRouting.masterActual,audioRouting.cueActual)||typeof this.preview.sinkId==="string"&&this.preview.sinkId!==audioRouting.sinkId(audioRouting.cueActual))this.stopPreview();
  }
  async remove(item){
   const text=item.source==="generated"||item.source==="transition"?"从曲库隐藏这首音频？已保存的原始生成文件会保留。":"从曲库移除此音频及其管理副本？导入时的原始文件会保留。";
   if(!window.confirm(text))return;
   if(this.previewId===item.id)this.stopPreview();
   try{const result=await api("/library/item/"+encodeURIComponent(item.id),{method:"DELETE",headers:writes});
    this.status(result.file_removed===false?"已从曲库隐藏，原音频文件保留。":"已移除");await this.refresh(true);
   }catch(err){this.status(err.message,true);}
  }
 }

 class MasterRecording {
  constructor(){
   this.active=false;this.state="idle";this.recorder=null;this.session=null;this.source=null;this.context=null;this.finished=null;
  }
  init(){
   const panel=get("recording-panel");if(!panel||this.panel)return;
   this.panel=panel;panel.classList.add("pw-record");
   const title=make("div",undefined,"pw-record-head");title.append(make("h2","完整混音录制"));
   this.indicator=make("span","● 待机","pw-record-indicator");title.append(this.indicator);
   this.time=make("strong","00:00","pw-record-time");
   this.name=document.createElement("input");this.name.type="text";this.name.placeholder="录制名称（可选）";this.name.maxLength=120;this.name.setAttribute("aria-label","录制名称");
   this.startButton=button("● 开始录制",()=>this.start(this.name.value).catch(err=>this.status(err.message,true)));
   this.stopButton=button("■ 停止并保存",()=>this.stop().catch(err=>this.status(err.message,true)));this.stopButton.disabled=true;
   const actions=make("div",undefined,"pw-record-actions");actions.append(this.time,this.startButton,this.stopButton);
   this.message=make("div","录制实际 Master 音频，含 EQ、交叉推子与 AI 桥接；不含独立耳机预听。","pw-record-note");
   this.result=make("div",undefined,"pw-record-result");
   panel.append(title,this.name,actions,this.message,this.result);
  }
  attach(context,source){this.context=context;this.source=source;}
  status(message,error=false){if(this.message){this.message.textContent=message;this.message.classList.toggle("error",error);}}
  update(){
   if(!this.panel)return;
   this.indicator.textContent={idle:"● 待机",starting:"● 准备中",recording:"● REC",stopping:"● 正在保存"}[this.state]||this.state;
   this.indicator.classList.toggle("recording",this.active);
   this.startButton.disabled=this.state!=="idle";this.stopButton.disabled=this.state!=="recording";
   if(this.active&&this.started!==undefined)this.time.textContent=clock((performance.now()-this.started)/1000);
  }
  async start(title){
   if(this.state!=="idle")throw Error("已有录制进行中");
   this.state="starting";this.update();this.result?.replaceChildren();window.musicLibrary?.stopMasterPreview();
   try{
    await audioReady();
    if(!this.context||!this.source||typeof MediaRecorder==="undefined")throw Error("当前音频引擎不支持录制");
    const formats=["audio/webm;codecs=opus","audio/webm","audio/ogg;codecs=opus","audio/mp4"];
    const mimeType=formats.find(type=>MediaRecorder.isTypeSupported(type));
    if(!mimeType)throw Error("当前 Windows 音频组件没有可用的录制编码器");
    this.destination=this.context.createMediaStreamDestination();this.source.connect(this.destination);
    const recorder=new MediaRecorder(this.destination.stream,{mimeType,audioBitsPerSecond:192000});this.recorder=recorder;
    const name=title?.trim()||"Live mix "+new Date().toLocaleString();
    this.session=await api("/library/recordings/start",{method:"POST",headers:jsonHeaders,body:JSON.stringify({title:name,mime_type:recorder.mimeType||mimeType})});
    this.started=performance.now();this.pendingBytes=0;this.nextIndex=0;this.uploadChain=Promise.resolve();this.uploadError=null;this.finalizing=false;
    this.finished=new Promise((resolve,reject)=>{this.resolveFinished=resolve;this.rejectFinished=reject;});
    this.finished.catch(()=>{}); // A recorder error before Stop is clicked must not create an unhandled rejection.
    recorder.ondataavailable=event=>this.acceptChunk(event.data);
    recorder.onerror=event=>{this.uploadError=Error(event.error?.message||"录制编码错误");this.requestStop();};
    recorder.onstop=()=>void this.finalize();
    recorder.start(2000);this.active=true;this.state="recording";this.timer=setInterval(()=>this.update(),250);this.update();this.status("正在录制 Master 音频 · 本地分块保存，请在退出前停止录制。");
    return this.session;
   }catch(err){
    if(this.session)await api("/library/recordings/"+this.session.id,{method:"DELETE",headers:writes}).catch(()=>{});
    this.cleanup();throw err;
   }
  }
  acceptChunk(blob){
   if(!blob?.size||this.uploadError||!this.session)return;
   const id=this.session.id,index=this.nextIndex++;
   this.pendingBytes+=blob.size;
   if(this.pendingBytes>32*1024*1024){
    this.uploadError=Error("本地录制存储写入速度过慢，已保留此前音频");this.requestStop();return;
   }
   this.uploadChain=this.uploadChain.then(async()=>{
    if(this.uploadError)return;
    let error;
    for(let attempt=0;attempt<3;attempt++){
     try{await api("/library/recordings/"+id+"/chunk?index="+index,{method:"PUT",headers:{...writes,"Content-Type":"application/octet-stream"},body:blob});return;}
     catch(err){error=err;if(attempt<2)await new Promise(resolve=>setTimeout(resolve,250*(attempt+1)));}
    }
    throw error;
   }).catch(err=>{this.uploadError=err;this.status("录制写入错误，正在保存已记录音频："+err.message,true);this.requestStop();}).finally(()=>{this.pendingBytes-=blob.size;});
  }
  requestStop(){
   if(this.state==="recording"||this.active){this.state="stopping";this.update();}
   if(this.recorder&&this.recorder.state!=="inactive"){this.recorder.stop();}
   else if(this.session&&!this.finalizing)void this.finalize();
  }
  async stop(){
   if(!this.finished||!this.active)throw Error("当前没有录制任务");
   const finished=this.finished;this.requestStop();return finished;
  }
  async finalize(){
   if(this.finalizing||!this.session)return;
   this.finalizing=true;this.state="stopping";this.update();
   const id=this.session.id, duration=Math.max(0,(performance.now()-this.started)/1000);
   await this.uploadChain;
   try{
    const row=await api("/library/recordings/"+id+"/finish",{method:"POST",headers:jsonHeaders,body:JSON.stringify({duration,incomplete:!!this.uploadError})});
    this.status(this.uploadError?"已保留此前成功录制的音频片段。":"混音已保存到本地音乐库。",!!this.uploadError);
    if(this.result){const link=make("a","导出 "+row.title,"pw-lib-link");link.href=audioUrl(row.id,true);link.download="";this.result.replaceChildren(link);}
    const resolve=this.resolveFinished;this.cleanup();void window.musicLibrary?.refresh(true);resolve?.(row);
   }catch(err){
    // A nonempty partial file is journaled by the server and recovered on shutdown/restart.
    if(this.nextIndex===0)await api("/library/recordings/"+id,{method:"DELETE",headers:writes}).catch(()=>{});
    this.status("无法完成录制保存："+err.message+"。已写入的音频将在程序关闭或重新启动后恢复。",true);
    const reject=this.rejectFinished;this.cleanup();reject?.(err);
   }
  }
  cleanup(){
   clearInterval(this.timer);this.timer=null;
   if(this.destination){try{this.source?.disconnect(this.destination);}catch{}for(const track of this.destination.stream.getTracks())track.stop();}
   this.destination=null;this.recorder=null;this.session=null;this.active=false;this.state="idle";this.finished=null;
   this.update();
  }
 }

 function styles(){
  const style=make("style");
  style.textContent=`
   .pw-library,.pw-record{display:grid;gap:10px;min-width:0;color:var(--text,#e8edf2)}
   .pw-library h2,.pw-record h2{font-size:15px;margin:0;color:var(--text,#e8edf2)}
   .pw-lib-heading,.pw-record-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
   .pw-lib-count,.pw-lib-meta,.pw-lib-note,.pw-record-note{font-size:11px;color:var(--muted,#a4adbc);line-height:1.45}
   .pw-lib-tools{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
   .pw-lib-tools input{min-width:145px;flex:1}
   .pw-library :is(input,select),.pw-record input{border:1px solid var(--line,#303746);border-radius:5px;background:#10151c;color:var(--text,#e8edf2);padding:7px;font-size:11px}
   .pw-library button,.pw-record button,.pw-lib-link{border:1px solid var(--line,#303746);border-radius:5px;padding:6px 8px;font-size:11px;background:#232a35;color:var(--text,#e8edf2);cursor:pointer;text-decoration:none;white-space:nowrap}
   .pw-library button:hover,.pw-record button:hover,.pw-lib-link:hover{border-color:#68d9ce;color:#68d9ce}
   .pw-library button.active{background:#18443f;color:#7ceddc;border-color:#387c71}
   .pw-library button:disabled,.pw-record button:disabled{opacity:.45;cursor:default}
   .pw-lib-status,.pw-record-note{font-size:11px;overflow-wrap:anywhere}
   .pw-lib-status.error,.pw-record-note.error{color:#ffbd70}
   .pw-lib-list{display:grid;gap:6px;max-height:420px;overflow:auto;padding-right:2px}
   .pw-lib-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border:1px solid var(--line,#303746);border-radius:7px;background:#151a22;min-width:0}
   .pw-lib-item-info{min-width:0;flex:1}.pw-lib-item-name{font-size:12px;overflow:hidden;text-overflow:ellipsis;display:block;white-space:nowrap}
   .pw-lib-actions{display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end}
   .pw-lib-actions button{padding:4px 6px;font-size:10px}
   .pw-lib-actions a{padding:4px 6px;font-size:10px}
   .pw-lib-empty{font-size:12px;text-align:center;padding:24px;color:var(--muted,#a4adbc)}
   .pw-record-actions{display:flex;gap:7px;align-items:center;flex-wrap:wrap}
   .pw-record-time{font-size:21px;font-variant-numeric:tabular-nums;letter-spacing:1px;color:#e8edf2;margin-right:auto}
   .pw-record-indicator{font-size:10px;color:#a4adbc}.pw-record-indicator.recording{color:#f87171}
   .pw-record-result{display:flex;gap:5px;flex-wrap:wrap}
   @media(max-width:850px){.pw-lib-row{align-items:flex-start;flex-direction:column}.pw-lib-actions{justify-content:flex-start}}
  `;
  document.head.append(style);
 }

 window.musicLibrary=new MusicLibrary();
 window.mixRecording=new MasterRecording();
 const boot=()=>{styles();musicLibrary.init();mixRecording.init();};
 if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",boot,{once:true});else boot();
})();
