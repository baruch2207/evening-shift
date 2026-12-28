// Realistic timbre transfer with Magenta DDSP: the recording itself is re-synthesised as an instrument.
// The library and models are large, so they are only downloaded the first time this mode is used.
(function (root) {
  'use strict';
  const LIB = 'https://cdn.jsdelivr.net/npm/@magenta/music@1.23.1/dist/magentamusic.js';
  const CHECKPOINTS = 'https://storage.googleapis.com/magentadata/js/checkpoints/ddsp/';
  // instrument preset -> trained DDSP model
  const MODELS = { flute: 'flute', violin: 'violin', trumpet: 'trumpet', sax: 'tenor_saxophone' };

  let lib = null, spice = null;
  const models = new Map();

  function loadLib() {
    if (!lib) {
      lib = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = LIB;
        s.onload = () => (root.mm && root.mm.DDSP ? resolve() : reject(new Error('Magenta לא נטענה כראוי')));
        s.onerror = () => { lib = null; s.remove(); reject(new Error('טעינת Magenta נכשלה (נדרש חיבור לאינטרנט)')); };
        document.head.append(s);
      });
    }
    return lib;
  }

  // Pitch and loudness curves of a recording (SPICE model).
  async function features(audioBuffer) {
    await loadLib();
    if (!spice) {
      const s = new root.mm.SPICE();
      await s.initialize();
      spice = s;
    }
    return spice.getAudioFeatures(audioBuffer);
  }

  // Renders the features with the instrument model; returns mono samples normalised to a safe peak.
  async function synthesize(feat, preset, octave) {
    await loadLib();
    const name = MODELS[preset];
    if (!name) throw new Error('אין מודל ריאליסטי לכלי הזה');
    let model = models.get(name);
    if (!model) {
      model = new root.mm.DDSP(CHECKPOINTS + name);
      await model.initialize();
      models.set(name, model);
    }
    const k = Math.pow(2, octave || 0);
    const shifted = Object.assign({}, feat, { f0_hz: Array.from(feat.f0_hz, (v) => v * k) });
    const y = await model.synthesize(shifted);
    let peak = 0;
    for (let i = 0; i < y.length; i++) peak = Math.max(peak, Math.abs(y[i]));
    const gain = peak > 0 ? Math.min(4, 0.5 / peak) : 1;
    for (let i = 0; i < y.length; i++) y[i] *= gain;
    return y;
  }

  root.Realistic = { MODELS, has: (preset) => preset in MODELS, features, synthesize };
})(window);
