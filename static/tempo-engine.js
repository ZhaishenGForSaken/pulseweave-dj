/* Waveform-similarity overlap/add (WSOLA). AudioBuffer timestamps remain source
 * seconds in the DJ transport; a stretched buffer runs at playbackRate=1. */
const TempoEngine = (() => {
 const unity=rate=>Math.abs(rate-1)<1e-6;
 const script=typeof document!=="undefined"?document.currentScript?.src:null;
 const modulo=(n,d)=>((n%d)+d)%d;

 function snapBeat(position,offset,period,duration,direction="nearest"){
  if(!Number.isFinite(period)||period<=0)return Math.max(0,Math.min(position,duration));
  const index=(position-offset)/period;
  const round=direction==="up"?Math.ceil:direction==="down"?Math.floor:Math.round;
  const first=Math.ceil((0-offset)/period-1e-9),last=Math.floor((duration-offset)/period+1e-9);
  if(last<first)return Math.max(0,Math.min(position,duration));
  return Math.max(0,Math.min(duration,offset+Math.max(first,Math.min(last,round(index)))*period));
 }

 function alignBeat(position,offset,period,reference,referenceOffset,referencePeriod){
  if(!(period>0&&referencePeriod>0))return position;
  const phase=modulo((reference-referenceOffset)/referencePeriod,1);
  return offset+(Math.round((position-offset)/period-phase)+phase)*period;
 }

 function stretchChannels(channels,sampleRate,rate){
  if(!Array.isArray(channels)||!channels.length||!channels[0].length||channels.some(c=>c.length!==channels[0].length))throw Error("Invalid audio channels");
  if(!Number.isFinite(sampleRate)||sampleRate<=0||!Number.isFinite(rate)||rate<.6||rate>1.6)throw Error("Unsupported tempo rate");
  if(unity(rate))return channels.map(c=>new Float32Array(c));
  const length=channels[0].length,outLength=Math.max(1,Math.round(length/rate));
  if(length<64)throw Error("Audio too short for Key Lock");
  const frame=Math.min(length,Math.max(64,Math.round(sampleRate*.046/2)*2));
  const hop=Math.floor(frame/2),overlap=frame-hop;
  const search=Math.max(4,Math.round(sampleRate*.012));
  const out=channels.map(()=>new Float32Array(outLength));
  const correlationStride=Math.max(2,Math.round(sampleRate/6000));
  const candidateStride=Math.max(2,Math.round(sampleRate/6000));
  const blend=new Float32Array(overlap);
  for(let i=0;i<overlap;i++)blend[i]=.5-.5*Math.cos(Math.PI*(i+1)/(overlap+1));
  for(let c=0;c<out.length;c++)out[c].set(channels[c].subarray(0,Math.min(frame,outLength)));
  // Match a single lag for every channel to preserve the stereo image.
  const referenceChannel=0;
  const source=channels[referenceChannel],reference=out[referenceChannel];
  for(let destination=hop;destination<outLength;destination+=hop){
   const count=Math.min(frame,outLength-destination),shared=Math.min(overlap,count);
   const target=Math.max(0,Math.min(length-count,Math.round(destination*rate)));
   const lo=Math.max(0,target-search),hi=Math.min(length-count,target+search);
   let confidenceEnergy=0;
   for(let i=0;i<shared;i+=correlationStride)confidenceEnergy+=reference[destination+i]**2;
   let best=target,bestScore=-Infinity;
   if(confidenceEnergy>1e-9){
    const score=candidate=>{
     let dot=0,energy=0;
     for(let i=0;i<shared;i+=correlationStride){const value=source[candidate+i];dot+=reference[destination+i]*value;energy+=value*value;}
     return dot/Math.sqrt(Math.max(1e-14,confidenceEnergy*energy))-.018*Math.abs(candidate-target)/search;
    };
    const inspect=candidate=>{const value=score(candidate);if(value>bestScore){best=candidate;bestScore=value;}};
    inspect(target);
    for(let candidate=lo;candidate<=hi;candidate+=candidateStride)inspect(candidate);
    const coarse=best;
    for(let candidate=Math.max(lo,coarse-candidateStride);candidate<=Math.min(hi,coarse+candidateStride);candidate++)inspect(candidate);
   }
   for(let c=0;c<channels.length;c++){
    const input=channels[c],output=out[c];
    for(let i=0;i<shared;i++)output[destination+i]=output[destination+i]*(1-blend[i])+input[best+i]*blend[i];
    for(let i=shared;i<count;i++)output[destination+i]=input[best+i];
   }
  }
  return out;
 }

 function raw(buffer,rate,reason=""){
  return {buffer,original:buffer,rate,nativeRate:rate,scale:1,locked:unity(rate),fallback:!!reason,reason};
 }

 async function prepare(context,buffer,rate,signal){
  if(signal?.aborted)throw new DOMException("Tempo preparation cancelled","AbortError");
  if(unity(rate))return raw(buffer,rate);
  // A complete output is pre-rendered off the UI thread. Keep memory bounded
  // for unusually long imports rather than risking the playing deck.
  if(buffer.length*buffer.numberOfChannels*4*(1+1/rate)>384*1024*1024)throw Error("音轨过长，保调处理超出内存预算");
  if(typeof Worker!=="function"||!script)throw Error("当前运行环境不支持保调工作线程");
  const channels=Array.from({length:buffer.numberOfChannels},(_,c)=>buffer.getChannelData(c).slice());
  const result=await new Promise((resolve,reject)=>{
   const worker=new Worker(script);
   let done=false,timer;
   const finish=(error,value)=>{
    if(done)return;done=true;clearTimeout(timer);worker.terminate();signal?.removeEventListener("abort",cancel);
    error?reject(error):resolve(value);
   };
   const cancel=()=>finish(new DOMException("Tempo preparation cancelled","AbortError"));
   signal?.addEventListener("abort",cancel,{once:true});
   worker.onmessage=event=>event.data.error?finish(Error(event.data.error)):finish(null,event.data.channels);
   worker.onerror=event=>finish(Error(event.message||"保调工作线程故障"));
   timer=setTimeout(()=>finish(Error("保调准备超时")),30000);
   if(signal?.aborted){cancel();return;}
   try{worker.postMessage({channels,sampleRate:buffer.sampleRate,rate},channels.map(c=>c.buffer));}catch(error){finish(error);}
  });
  if(signal?.aborted)throw new DOMException("Tempo preparation cancelled","AbortError");
  const stretched=context.createBuffer(result.length,result[0].length,buffer.sampleRate);
  for(let c=0;c<result.length;c++)stretched.copyToChannel(result[c],c);
  return {buffer:stretched,original:buffer,rate,nativeRate:1,scale:1/rate,locked:true,fallback:false,reason:""};
 }

 return {stretchChannels,raw,prepare,unity,snapBeat,alignBeat};
})();

if(typeof WorkerGlobalScope!=="undefined"&&self instanceof WorkerGlobalScope){
 self.onmessage=event=>{
  try{
   const {channels,sampleRate,rate}=event.data;
   const stretched=TempoEngine.stretchChannels(channels,sampleRate,rate);
   self.postMessage({channels:stretched},stretched.map(c=>c.buffer));
  }catch(error){self.postMessage({error:error.message});}
 };
}
if(typeof module!=="undefined")module.exports=TempoEngine;
