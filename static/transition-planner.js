/* Local matching of beat-aligned song sections. All times are source seconds. */
const TransitionPlanner = (() => {
 const clamp=(value,min=0,max=1)=>Math.max(min,Math.min(max,value));
 const positiveMod=(value,mod)=>(value%mod+mod)%mod;
 const finite=(value,fallback=0)=>Number.isFinite(value)?value:fallback;
 const beat=track=>60/(track.bpm||128);
 const bar=track=>4*beat(track);
 const gridOrigin=track=>track.analysis?.downbeats?.[0]??track.beatOffset??0;
 const grid=(track,time,direction)=>{
  const start=gridOrigin(track),step=(time-start)/bar(track);
  return start+(direction==="up"?Math.ceil(step-1e-6):Math.floor(step+1e-6))*bar(track);
 };
 function barTimes(track,min,max){
  if(max<min)return [];
  const measured=(track.analysis?.bars||[]).map(item=>item.time).filter(time=>Number.isFinite(time));
  const times=measured.filter(time=>time>=min-.002&&time<=max+.002);
  // Full analysis may cover only a prefix of a very long imported recording.
  if(times.length)return times;
  const start=grid(track,min,"up"),length=bar(track),result=[];
  for(let time=start;time<=max+.002;time+=length)if(time>=0)result.push(time);
  return result;
 }
 function averageVectors(vectors,size){
  const mean=Array(size).fill(0);
  if(!vectors.length)return mean;
  for(const vector of vectors)for(let i=0;i<size;i++)mean[i]+=finite(vector[i])/vectors.length;
  return mean;
 }
 function cosine(a,b){
  let dot=0,left=0,right=0;
  for(let i=0;i<Math.min(a.length,b.length);i++){
   const x=finite(a[i]),y=finite(b[i]);dot+=x*y;left+=x*x;right+=y*y;
  }
  return left*right>1e-8?clamp(dot/Math.sqrt(left*right)):.5;
 }
 function semitoneShift(rate){return 12*Math.log2(rate||1);}
 function transposeChroma(vector,shift){
  return Array.from({length:12},(_,i)=>{
   const source=positiveMod(i-shift,12),j=Math.floor(source),part=source-j;
   return finite(vector[j])*(1-part)+finite(vector[(j+1)%12])*part;
  });
 }
 function keyAffinity(left,right,leftRate,rightRate){
  if(!left||!right||!Number.isFinite(left.tonic)||!Number.isFinite(right.tonic))return {value:.5,certainty:0};
  const certainty=clamp(Math.sqrt(finite(left.confidence)*finite(right.confidence)));
  const shift=semitoneShift(rightRate)-semitoneShift(leftRate),delta=positiveMod(right.tonic+Math.round(shift)-left.tonic,12);
  const sameMode=left.mode===right.mode;
  let affinity=.2;
  if(delta===0)affinity=sameMode?1:.66;
  else if(sameMode&&(delta===5||delta===7))affinity=.88;
  else if(!sameMode&&((left.mode==="major"&&delta===9)||(left.mode==="minor"&&delta===3)))affinity=.96;
  else if(sameMode&&(delta===2||delta===10))affinity=.46;
  const detune=Math.abs(shift-Math.round(shift));
  affinity*=1-.45*detune;
  return {value:.5+(affinity-.5)*certainty,certainty};
 }
 function summarize(track,start,seconds){
  const rows=(track.analysis?.bars||[]).filter(item=>item.time>=start-.075&&item.time<start+seconds-.015).slice(0,4);
  if(!rows.length)return null;
  const mean=field=>rows.reduce((sum,item)=>sum+finite(item[field],.5),0)/rows.length;
  const patterns=rows.map(item=>item.pattern||[]);
  return {patterns,pattern:averageVectors(patterns,16),chroma:averageVectors(rows.map(item=>item.chroma||[]),12),
   energy:mean("energy"),bass:mean("bass"),boundary:finite(rows[0].novelty??rows[0].boundary,.5),key:rows[0].key||track.analysis?.key};
 }
 function tempoRate(out,incoming,mode){
  if(mode==="fade")return incoming.rate||1;
  const direct=(out.bpm||128)*(out.rate||1)/(incoming.bpm||128);
  // Preserve the perceived beat when the two estimates differ by an octave.
  const rates=[direct,direct/2,direct*2].filter(value=>value>=.6&&value<=1.6);
  if(!rates.length)return clamp(direct,.6,1.6);
  return rates.sort((a,b)=>Math.abs(Math.log(a))-Math.abs(Math.log(b)))[0];
 }
 function pairAffinity(out, incoming, left,right,incomingRate){
  const leftKey=left?.key||out.analysis?.key,rightKey=right?.key||incoming.analysis?.key;
  // Tempo and pitch are independent when either deck uses Key Lock.
  const leftPitch=out.pitchRate??(out.keyLock?1:out.rate),rightPitch=incoming.keyLock?1:incomingRate;
  const harmonic=keyAffinity(leftKey,rightKey,leftPitch,rightPitch);
  const count=Math.min(left?.patterns?.length||0,right?.patterns?.length||0);
  const ordered=count?left.patterns.slice(0,count).reduce((sum,pattern,i)=>sum+cosine(pattern,right.patterns[i]),0)/count:.5;
  const rhythm=left&&right ? .55*cosine(left.pattern,right.pattern)+.45*ordered : .5;
  const chroma=left&&right?cosine(transposeChroma(left.chroma,semitoneShift(leftPitch)),transposeChroma(right.chroma,semitoneShift(rightPitch))):.5;
  const energy=left&&right?1-Math.abs(left.energy-right.energy):.5;
  const bass=left&&right?1-Math.abs(left.bass-right.bass):.5;
  const boundary=left&&right?(left.boundary+right.boundary)/2:.5;
  const ratio=(incoming.bpm||128)*incomingRate/((out.bpm||128)*out.rate);
  const beatMatch=Math.max(0,1-4*Math.min(Math.abs(Math.log2(ratio)),Math.abs(Math.log2(ratio*2)),Math.abs(Math.log2(ratio/2))));
  const tempo=clamp(beatMatch*(1-.4*Math.abs(Math.log2(incomingRate))));
  const score=.29*rhythm+.27*harmonic.value+.13*chroma+.12*energy+.07*bass+.06*boundary+.06*tempo;
  return {score:clamp(score),rhythm,harmonic:harmonic.value,keyConfidence:harmonic.certainty,energy,tempo};
 }
 function graceAnchor(track,desired,maxAnchor){
  const first=Math.max(0,gridOrigin(track));
  const latest=Math.max(first,grid(track,maxAnchor,"down"));
  const next=Math.max(first,grid(track,desired,"up"));
  return clamp(next,Math.max(0,Math.min(first,latest)),Math.max(0,latest));
 }
 function select({out,incoming,manual,useAI,autoCue,mode,fadeBars,inferenceSeconds}){
  const outRate=out.rate||1,liveBar=bar(out)/outRate,requested=fadeBars*liveBar;
  const incomingRate=tempoRate(out,incoming,mode),incomingBar=bar(incoming);
  const outDuration=out.duration,inDuration=incoming.duration,current=out.position||0;
  const first=Math.max(0,gridOrigin(out)),maxPhraseBars=Math.max(1,Math.min(4,Math.floor(14*outRate/bar(out))));
  const phraseSpan=Math.min(Math.max(.1,outDuration-first),maxPhraseBars*bar(out));
  const latest=Math.max(0,outDuration-Math.min(phraseSpan,Math.max(1,bar(out))));
  const fullMixLatest=outDuration-requested*outRate-.1;
  const lead=manual&&useAI?clamp(inferenceSeconds+.35,1.5,12):.16;
  const nominal=Math.max(first,fullMixLatest);
  const lateAuto=!manual&&current>nominal+.6*outRate;
  const desired=manual||lateAuto?current+lead*outRate:nominal;
  const limit=Math.max(first,Math.min(latest,fullMixLatest>=desired?fullMixLatest:latest));
  let anchors;
  if(out.loop)anchors=[out.loop.start];
  else if(manual||lateAuto){
   const low=Math.min(limit,desired),high=Math.min(limit,desired+Math.min(8*outRate,4*bar(out)));
   anchors=barTimes(out,low,high);
  }else{
   // A fixed end-of-track window keeps an asynchronous prefetched bridge stable.
   const low=Math.max(first,desired-3*bar(out));
   anchors=barTimes(out,low,Math.min(latest,desired+.015));
  }
  if(!anchors.length)anchors=[graceAnchor(out,desired,limit)];
  // Never skip into the body of the next song merely to improve a similarity score.
  const fixedCue=clamp(incoming.cue||0,0,Math.max(0,inDuration-.01));
  const cueFloor=Math.max(0,gridOrigin(incoming));
  const desiredCue=autoCue&&!incoming.manualCue?cueFloor:fixedCue;
  const remainingCueLimit=Math.max(desiredCue,inDuration-requested*incomingRate*1.25);
  const cueMax=Math.max(desiredCue,Math.min(inDuration*.18,desiredCue+4*incomingBar,desiredCue+12,remainingCueLimit));
  let cues=autoCue&&!incoming.manualCue?barTimes(incoming,desiredCue,cueMax):[fixedCue];
  if(!cues.length)cues=[fixedCue];
  const hasAnalysis=!!(out.analysis?.bars?.length&&incoming.analysis?.bars?.length);
  let best=null;
  for(const anchor of anchors){
   const left=summarize(out,anchor,phraseSpan);
   for(const cue of cues){
    const right=summarize(incoming,cue,Math.min(4*incomingBar,14*incomingRate));
    const match=pairAffinity(out,incoming,left,right,incomingRate);
    // Penalize delay from the closest valid candidate and the amount skipped
    // at the next track; a long wait needs a substantial matching improvement.
    const distance=manual||lateAuto?Math.abs(anchor-desired)/Math.max(bar(out),8*outRate):Math.abs(anchor-desired)/Math.max(bar(out),3*bar(out));
    const skip=Math.max(0,cue-desiredCue)/Math.max(incomingBar,cueMax-desiredCue,1);
    const score=hasAnalysis&&autoCue?match.score-.14*distance-.11*skip:-distance-.3*skip;
    if(!best||score>best.score+1e-9)best={anchor,cue,score,match,analyzed:hasAnalysis&&!!left&&!!right&&autoCue};
   }
  }
  const anchor=clamp(best.anchor,0,Math.max(0,outDuration-.1));
  const phraseEnd=out.loop?out.loop.end:Math.min(outDuration,anchor+phraseSpan);
  const cue=clamp(best.cue,0,Math.max(0,inDuration-.05));
  const rightSeconds=Math.min(inDuration-cue,Math.max(incomingBar,Math.min(4*incomingBar,14*incomingRate)));
  return {anchor,phraseEnd,cue,rightSeconds,incomingRate,mixSeconds:requested,
   modelSeconds:clamp(Math.round(requested*100)/100,4,30),
   analyzed:best.analyzed,manualCue:!!incoming.manualCue||!autoCue,match:best.match};
 }
 return {select,keyAffinity,pairAffinity,tempoRate,grid,barTimes};
})();
if(typeof module!=="undefined")module.exports=TransitionPlanner;
