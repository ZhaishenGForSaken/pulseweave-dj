const assert = require("node:assert/strict");
const planner = require("./static/transition-planner.js");

const key = (tonic, mode = "major", confidence = 1) => ({
 tonic, mode, confidence, name: tonic + " " + mode
});
const fourOnFloor = [1,0,0,0,.8,0,0,0,1,0,0,0,.7,0,0,0];
const offBeat = [0,1,0,0,0,.8,0,0,0,1,0,0,0,.7,0,0];

function exampleTrack(bpm, position = 0) {
 const bar = 240 / bpm;
 const chroma = Array(12).fill(0);
 chroma[0] = 1; chroma[4] = .7; chroma[7] = .6;
 return {
  duration: 40, position, bpm, beatOffset: 0, rate: 1,
  cue: 0, manualCue: false,
  analysis: {
   downbeats: [0], key: key(0),
   bars: Array.from({length: Math.floor(40 / bar)}, (_, i) => ({
    time: i * bar, end: (i + 1) * bar,
    pattern: fourOnFloor, chroma, key: key(0),
    energy: .7, bass: .5, novelty: .5
   }))
  }
 };
}

const outgoing = exampleTrack(128, 3);
const incoming = exampleTrack(128);
incoming.analysis.bars[0].pattern = offBeat;
incoming.analysis.bars[1].pattern = offBeat;
const options = {
 out: outgoing, incoming, manual: true, useAI: false,
 autoCue: true, mode: "beat", fadeBars: 8, inferenceSeconds: 4.5
};

const chosen = planner.select(options);
assert(chosen.analyzed && chosen.cue > 0 && chosen.cue <= 7.2);
assert(chosen.match.rhythm > .8);
assert(chosen.anchor >= 3.1 && chosen.anchor < 12);
assert.equal(chosen.mixSeconds, 15);

const manual = planner.select({
 ...options, incoming: {...incoming, cue: 5.625, manualCue: true}
});
assert.equal(manual.cue, 5.625);
assert(manual.manualCue);

const automatic = planner.select({...options, manual: false, useAI: true});
assert(automatic.anchor >= 19 && automatic.anchor < 25.1);
const lateAutomatic = planner.select({
 ...options, out: {...outgoing, position: 30}, manual: false
});
assert(lateAutomatic.anchor >= 30);

const transposed = planner.keyAffinity(key(1), key(0), 1, Math.pow(2, 1 / 12));
assert(transposed.value > .99);
assert(planner.keyAffinity(key(0), key(9, "minor"), 1, 1).value > .9);

const fallback = planner.select({
 ...options, out: {...outgoing, analysis: null}, incoming: {...incoming, analysis: null}
});
assert(!fallback.analyzed && Number.isFinite(fallback.anchor) && fallback.anchor >= 3.1);

const loop = planner.select({
 ...options, out: {...outgoing, loop: {start: 10, end: 17.5}}, useAI: true
});
assert.equal(loop.anchor, 10);
assert.equal(loop.phraseEnd, 17.5);

console.log("Transition planner tests passed.");
