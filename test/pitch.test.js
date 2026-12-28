// node test/pitch.test.js
const assert = require('assert');
const Pitch = require('../js/pitch.js');

const sr = 48000;
function melody(spec, gap = 0.08) {
  const out = [];
  let phase = 0;
  for (const [midi, dur] of spec) {
    const f = 440 * 2 ** ((midi - 69) / 12);
    const n = Math.floor(dur * sr);
    for (let i = 0; i < n; i++) {
      const vib = 1 + 0.004 * Math.sin((2 * Math.PI * 5 * i) / sr);
      phase += (2 * Math.PI * f * vib) / sr;
      const env = Math.min(1, i / 1500, (n - i) / 1500);
      // voice-like: a few harmonics plus a little noise
      out.push(env * 0.3 * (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.25 * Math.sin(3 * phase)) + (Math.random() - 0.5) * 0.01);
    }
    for (let i = 0; i < gap * sr; i++) out.push((Math.random() - 0.5) * 0.004);
  }
  return Float32Array.from(out);
}

const spec = [[48, 0.4], [52, 0.3], [55, 0.5], [60, 0.25], [57, 0.6], [72, 0.3]];
const t0 = Date.now();
const notes = Pitch.analyze(melody(spec), sr);
console.log(notes, Date.now() - t0 + 'ms');
assert.deepStrictEqual(notes.map((n) => n.m), spec.map((s) => s[0]));
let t = 0;
spec.forEach(([, dur], i) => {
  assert(Math.abs(notes[i].t - t) < 0.05, 'onset ' + i);
  assert(Math.abs(notes[i].d - dur) < 0.07, 'duration ' + i);
  t += dur + 0.08;
});
assert.deepStrictEqual(Pitch.analyze(new Float32Array(sr), sr), [], 'silence gives no notes');
console.log('ok');
module.exports = { melody, sr };
