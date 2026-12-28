// Instrument definitions and a parametric voice. Works with AudioContext and OfflineAudioContext.
(function (root) {
  'use strict';

  const series = (n, fn) => Array.from({ length: n }, (_, i) => +fn(i + 1).toFixed(3));

  // An instrument definition: every field is editable in the UI.
  const PRESETS = {
    flute: {
      label: 'חליל', octave: 1, harmonics: [1, 0.35, 0.12, 0.05, 0.02, 0, 0, 0],
      attack: 0.06, decay: 0.25, sustain: 0.85, release: 0.14,
      vibDepth: 12, vibRate: 5, breath: 0.14, brightness: 6, detune: 0,
    },
    clarinet: {
      label: 'קלרינט', octave: 0, harmonics: [1, 0.03, 0.6, 0.03, 0.35, 0.02, 0.2, 0.02],
      attack: 0.04, decay: 0.2, sustain: 0.9, release: 0.1,
      vibDepth: 4, vibRate: 5, breath: 0.03, brightness: 5, detune: 0,
    },
    violin: {
      label: 'כינור', octave: 0, harmonics: series(12, (k) => 1 / k),
      attack: 0.09, decay: 0.3, sustain: 0.85, release: 0.18,
      vibDepth: 22, vibRate: 5.6, breath: 0.02, brightness: 7, detune: 0,
    },
    trumpet: {
      label: 'חצוצרה', octave: 0, harmonics: [1, 0.85, 0.7, 0.55, 0.4, 0.28, 0.18, 0.1],
      attack: 0.03, decay: 0.15, sustain: 0.8, release: 0.1,
      vibDepth: 6, vibRate: 5.5, breath: 0.02, brightness: 5, detune: 0,
    },
    sax: {
      label: 'סקסופון', octave: 0, harmonics: [1, 0.7, 0.45, 0.5, 0.3, 0.2, 0.12, 0.08],
      attack: 0.04, decay: 0.2, sustain: 0.85, release: 0.12,
      vibDepth: 10, vibRate: 5, breath: 0.06, brightness: 6, detune: 0,
    },
    piano: {
      label: 'פסנתר', octave: 0, harmonics: series(10, (k) => 1 / Math.pow(k, 1.4)),
      attack: 0.005, decay: 1.4, sustain: 0, release: 0.25,
      vibDepth: 0, vibRate: 5, breath: 0, brightness: 8, detune: 3,
    },
    synth: {
      label: 'סינתיסייזר', octave: 0, harmonics: series(16, (k) => 1 / k),
      attack: 0.01, decay: 0.3, sustain: 0.7, release: 0.2,
      vibDepth: 0, vibRate: 5, breath: 0, brightness: 4, detune: 14,
    },
    bass: {
      label: 'בס', octave: -1, harmonics: [1, 0.6, 0.3, 0.15, 0.08, 0, 0, 0],
      attack: 0.01, decay: 0.5, sustain: 0.6, release: 0.12,
      vibDepth: 0, vibRate: 5, breath: 0, brightness: 5, detune: 0,
    },
  };

  const clonePreset = (name) => JSON.parse(JSON.stringify(PRESETS[name] || PRESETS.flute));
  const midiToFreq = (m) => 440 * Math.pow(2, (m - 69) / 12);

  const waves = new WeakMap();
  function waveFor(ctx, harmonics) {
    let map = waves.get(ctx);
    if (!map) waves.set(ctx, (map = new Map()));
    const key = harmonics.join(',');
    let w = map.get(key);
    if (!w) {
      const real = new Float32Array(harmonics.length + 1);
      const imag = new Float32Array(harmonics.length + 1);
      harmonics.forEach((a, i) => (imag[i + 1] = a));
      if (!harmonics.some((a) => a > 0)) imag[1] = 1;
      w = ctx.createPeriodicWave(real, imag);
      map.set(key, w);
    }
    return w;
  }

  const noises = new WeakMap();
  function noiseFor(ctx) {
    let b = noises.get(ctx);
    if (!b) {
      b = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
      const d = b.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      noises.set(ctx, b);
    }
    return b;
  }

  // Schedules one note of `inst` on `dest`, starting at context time t0.
  function voice(ctx, dest, inst, midi, t0, dur, vel) {
    const f = midiToFreq(midi + 12 * (inst.octave || 0));
    if (!(f > 20 && f < 12000)) return;
    dur = Math.max(0.04, dur);
    const a = Math.min(inst.attack, dur * 0.6);
    const tEnd = t0 + dur;
    const rel = Math.max(0.02, inst.release);
    const tStop = tEnd + rel * 3 + 0.05;
    const peak = 0.22 * vel;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0, t0);
    env.gain.linearRampToValueAtTime(peak, t0 + a);
    env.gain.setTargetAtTime(peak * inst.sustain, t0 + a, Math.max(0.01, inst.decay / 3));
    env.gain.setTargetAtTime(0, tEnd, rel / 3);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = Math.min(18000, f * inst.brightness);
    filter.Q.value = 0.5;
    filter.connect(env).connect(dest);

    const wave = waveFor(ctx, inst.harmonics);
    const detunes = inst.detune > 0 ? [-inst.detune, inst.detune] : [0];
    const oscs = detunes.map((cents) => {
      const osc = ctx.createOscillator();
      osc.setPeriodicWave(wave);
      osc.frequency.value = f;
      osc.detune.value = cents;
      const g = ctx.createGain();
      g.gain.value = 1 / detunes.length;
      osc.connect(g).connect(filter);
      osc.start(t0);
      osc.stop(tStop);
      return osc;
    });

    if (inst.vibDepth > 0 && dur > 0.25) {
      const lfo = ctx.createOscillator();
      lfo.frequency.value = inst.vibRate;
      const depth = ctx.createGain();
      depth.gain.setValueAtTime(0, t0);
      depth.gain.setValueAtTime(0, t0 + 0.18);
      depth.gain.linearRampToValueAtTime(inst.vibDepth, t0 + 0.4);
      lfo.connect(depth);
      oscs.forEach((o) => depth.connect(o.detune));
      lfo.start(t0);
      lfo.stop(tStop);
    }

    if (inst.breath > 0) {
      const src = ctx.createBufferSource();
      src.buffer = noiseFor(ctx);
      src.loop = true;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = Math.min(9000, f * 2);
      bp.Q.value = 0.8;
      const g = ctx.createGain();
      // Extra air at the onset ("chiff"), then settle.
      g.gain.setValueAtTime(inst.breath * 2.5, t0);
      g.gain.setTargetAtTime(inst.breath, t0 + 0.02, 0.05);
      src.connect(bp).connect(g).connect(env);
      src.start(t0, Math.random());
      src.stop(tStop);
    }
  }

  function click(ctx, dest, t, accent) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = accent ? 1600 : 1000;
    g.gain.setValueAtTime(0.25, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
    o.connect(g).connect(dest);
    o.start(t);
    o.stop(t + 0.06);
  }

  root.Synth = { PRESETS, clonePreset, voice, click, midiToFreq };
})(typeof window !== 'undefined' ? window : globalThis);
