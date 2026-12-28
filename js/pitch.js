// Audio -> notes: YIN pitch tracking + note segmentation.
// Pure functions, usable in the browser (window.Pitch) and in Node (module.exports).
(function (root) {
  'use strict';

  function median(arr) {
    const s = Array.from(arr).sort((a, b) => a - b);
    return s[s.length >> 1];
  }

  // Low-pass (moving average) and decimate to roughly 16 kHz: plenty for f0 up to ~1.2 kHz.
  function decimate(samples, sr) {
    const d = Math.max(1, Math.round(sr / 16000));
    const n = Math.floor(samples.length / d);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let k = 0; k < d; k++) s += samples[i * d + k];
      out[i] = s / d;
    }
    return { x: out, sr: sr / d };
  }

  // Returns per-frame pitch (MIDI float, NaN when unvoiced) and RMS, one frame per `hop` seconds.
  function track(samples, sampleRate, opts) {
    const o = Object.assign({ fmin: 65, fmax: 1200, hop: 0.01, threshold: 0.15 }, opts);
    const { x, sr } = decimate(samples, sampleRate);
    const W = Math.floor(sr * 0.032);
    const hop = Math.max(1, Math.floor(sr * o.hop));
    const tauMin = Math.max(2, Math.floor(sr / o.fmax));
    const tauMax = Math.floor(sr / o.fmin);
    const nFrames = Math.max(0, Math.floor((x.length - W - tauMax) / hop));
    const midi = new Float32Array(nFrames).fill(NaN);
    const rms = new Float32Array(nFrames);
    const c = new Float32Array(tauMax + 2);

    for (let f = 0; f < nFrames; f++) {
      const i0 = f * hop;
      let e = 0;
      for (let j = 0; j < W; j++) e += x[i0 + j] * x[i0 + j];
      rms[f] = Math.sqrt(e / W);
      if (rms[f] < 0.003) continue;

      let cum = 0;
      c[0] = 1;
      for (let tau = 1; tau <= tauMax; tau++) {
        let d = 0;
        for (let j = 0; j < W; j++) {
          const v = x[i0 + j] - x[i0 + j + tau];
          d += v * v;
        }
        cum += d;
        c[tau] = cum > 0 ? (d * tau) / cum : 1;
      }
      let tau = -1;
      for (let t = tauMin; t < tauMax; t++) {
        if (c[t] < o.threshold) {
          while (t + 1 < tauMax && c[t + 1] < c[t]) t++;
          tau = t;
          break;
        }
      }
      if (tau < 0) {
        let best = tauMin;
        for (let t = tauMin; t < tauMax; t++) if (c[t] < c[best]) best = t;
        if (c[best] < 0.3) tau = best;
      }
      if (tau < 0) continue;
      // Parabolic interpolation around the minimum.
      let ti = tau;
      if (tau > 1 && tau < tauMax) {
        const a = c[tau - 1], b = c[tau], g = c[tau + 1];
        const den = a - 2 * b + g;
        if (den !== 0) ti = tau + (0.5 * (a - g)) / den;
      }
      midi[f] = 69 + 12 * Math.log2(sr / ti / 440);
    }
    return { midi, rms, hopSec: hop / sr, offsetSec: W / 2 / sr };
  }

  // Groups frames into notes: {t: start sec, d: duration sec, m: MIDI number, v: velocity 0..1}.
  function analyze(samples, sampleRate, opts) {
    const o = Object.assign({ minNote: 0.07, maxGap: 0.03, split: 0.7 }, opts);
    const { midi, rms, hopSec, offsetSec } = track(samples, sampleRate, o);
    const n = midi.length;
    if (!n) return [];

    const sortedRms = Array.from(rms).sort((a, b) => a - b);
    const peak = sortedRms[Math.floor(n * 0.98)] || 0;
    const gate = Math.max(0.004, peak * 0.1);

    // Median filter removes single-frame octave jumps.
    const sm = new Float32Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      if (rms[i] < gate || isNaN(midi[i])) continue;
      const win = [];
      for (let k = Math.max(0, i - 2); k <= Math.min(n - 1, i + 2); k++) {
        if (!isNaN(midi[k]) && rms[k] >= gate) win.push(midi[k]);
      }
      sm[i] = win.length >= 3 ? median(win) : midi[i];
    }

    const notes = [];
    const maxGapFrames = Math.round(o.maxGap / hopSec);
    let cur = null;
    const close = () => {
      if (!cur) return;
      const len = cur.last - cur.start + 1;
      if (len * hopSec >= o.minNote) {
        notes.push({
          t: Math.max(0, cur.start * hopSec + offsetSec - hopSec),
          d: len * hopSec,
          m: Math.round(median(cur.pitches)),
          v: Math.min(1, Math.max(0.3, Math.sqrt(cur.energy / len / (peak || 1)))),
        });
      }
      cur = null;
    };
    for (let i = 0; i < n; i++) {
      const p = sm[i];
      if (isNaN(p)) {
        if (cur && i - cur.last > maxGapFrames) close();
        continue;
      }
      if (cur && Math.abs(p - cur.sum / cur.pitches.length) > o.split) close();
      if (!cur) cur = { start: i, last: i, sum: 0, energy: 0, pitches: [] };
      cur.last = i;
      cur.sum += p;
      cur.energy += rms[i];
      cur.pitches.push(p);
    }
    close();

    // Merge same-pitch fragments and close tiny gaps for a legato line.
    const out = [];
    for (const nt of notes) {
      const prev = out[out.length - 1];
      if (prev) {
        const gap = nt.t - (prev.t + prev.d);
        if (gap < 0.06 && prev.m === nt.m) {
          prev.d = nt.t + nt.d - prev.t;
          prev.v = Math.max(prev.v, nt.v);
          continue;
        }
        if (gap < 0.06) prev.d = nt.t - prev.t;
      }
      out.push(nt);
    }
    return out;
  }

  const api = { analyze, track };
  root.Pitch = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
