// Zimzum (זמזום) DAW: tracks, transport, microphone recording -> notes -> instrument sound.
(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  let HEAD_W = 250;
  const LANE_H = 92, RULER_H = 24, STORE = 'evening-shift-daw';
  const COLORS = ['#5ec2b7', '#f0a35e', '#8fa8ff', '#e57fb0', '#b6d36a', '#c79bf2'];

  // ---------- state ----------
  const state = {
    bpm: 100, tracks: [], selected: null, selNote: null,
    pos: 0, pps: 80, metro: false,
  };
  const clips = new Map();   // track id -> [{t, buffer, feat, real: Map}] recordings (session only)
  const nodes = new Map();   // track id -> {gain, pan}
  let ctx = null, master = null;
  let session = null;        // playback session
  let rec = null;            // recording session
  let uid = 1;

  function newTrack(preset) {
    const id = uid++;
    return {
      id, name: 'רצועה ' + id, preset, inst: Synth.clonePreset(preset),
      vol: 0.8, pan: 0, mute: false, solo: false, original: false, real: false, notes: [],
      color: COLORS[(id - 1) % COLORS.length],
    };
  }
  const track = (id) => state.tracks.find((t) => t.id === id);
  const selTrack = () => track(state.selected);
  const projectEnd = () => {
    let end = 0;
    for (const t of state.tracks) {
      for (const n of t.notes) end = Math.max(end, n.t + n.d);
      for (const c of clips.get(t.id) || []) end = Math.max(end, c.t + c.buffer.duration);
    }
    return end;
  };
  const viewLen = () => Math.min(Math.max(60, projectEnd() + 30, state.pos + 20), 15000 / state.pps);

  let saveTimer = 0;
  function saveNow() {
    clearTimeout(saveTimer);
    try {
      localStorage.setItem(STORE, JSON.stringify({ bpm: state.bpm, tracks: state.tracks, uid }));
    } catch (e) { /* storage unavailable */ }
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 300);
  }
  function load() {
    try {
      const p = JSON.parse(localStorage.getItem(STORE));
      if (p && Array.isArray(p.tracks) && p.tracks.length) {
        state.bpm = p.bpm || 100;
        state.tracks = p.tracks;
        uid = p.uid || Math.max(...p.tracks.map((t) => t.id)) + 1;
      }
    } catch (e) { /* ignore corrupt storage */ }
    if (!state.tracks.length) state.tracks.push(newTrack('flute'));
    state.selected = state.tracks[0].id;
  }

  function status(msg, err) {
    const el = $('#status');
    el.textContent = msg;
    el.classList.toggle('err', !!err);
  }

  // ---------- audio graph ----------
  function buildChain(ac, dest, t) {
    const gain = ac.createGain();
    const pan = ac.createStereoPanner();
    pan.pan.value = t.pan;
    gain.connect(pan).connect(dest);
    return { gain, pan };
  }
  function effectiveGain(t) {
    const anySolo = state.tracks.some((x) => x.solo);
    return t.mute || (anySolo && !t.solo) ? 0 : t.vol;
  }
  function ensureAudio() {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      const comp = ctx.createDynamicsCompressor();
      master = ctx.createGain();
      master.connect(comp).connect(ctx.destination);
    }
    if (ctx.state === 'suspended') ctx.resume();
    for (const t of state.tracks) if (!nodes.has(t.id)) nodes.set(t.id, buildChain(ctx, master, t));
    updateGains();
    return ctx;
  }
  function updateGains() {
    if (!ctx) return;
    for (const t of state.tracks) {
      const n = nodes.get(t.id);
      if (!n) continue;
      n.gain.gain.setTargetAtTime(effectiveGain(t), ctx.currentTime, 0.02);
      n.pan.pan.setTargetAtTime(t.pan, ctx.currentTime, 0.02);
    }
  }

  // ---------- realistic (Magenta DDSP) mode ----------
  const usesReal = (t) => !!t.real && Realistic.has(t.preset);
  const realKey = (t) => t.preset + ':' + (t.inst.octave || 0);

  // What a track plays: synth notes plus audio buffers (original and/or AI-converted recordings).
  // Notes covered by a converted recording are replaced by it.
  function sources(t) {
    const buffers = [], covered = [];
    for (const c of clips.get(t.id) || []) {
      if (t.original) buffers.push({ t: c.t, buffer: c.buffer });
      const real = usesReal(t) && c.real.get(realKey(t));
      if (real) { buffers.push({ t: c.t, buffer: real }); covered.push(c); }
    }
    const notes = covered.length
      ? t.notes.filter((n) => !covered.some((c) => n.t >= c.t - 0.05 && n.t < c.t + c.buffer.duration))
      : t.notes;
    return { notes, buffers };
  }

  let convQueue = Promise.resolve();
  function convertTrack(t) {
    if (!usesReal(t)) return;
    convQueue = convQueue.then(async () => {
      for (const c of clips.get(t.id) || []) {
        const key = realKey(t);
        if (!usesReal(t) || c.real.has(key)) continue;
        try {
          status('ממיר ל' + t.inst.label + ' ריאליסטי… (בפעם הראשונה מורידים את המודל, זה לוקח זמן)');
          if (!c.feat) c.feat = await Realistic.features(c.buffer);
          const y = await Realistic.synthesize(c.feat, t.preset, t.inst.octave);
          // The model renders at the device rate; recover it from the length.
          const est = y.length / c.buffer.duration;
          const sr = [44100, 48000, ctx.sampleRate].sort((a, b) => Math.abs(a - est) - Math.abs(b - est))[0];
          const buffer = ctx.createBuffer(1, y.length, sr);
          buffer.getChannelData(0).set(y);
          c.real.set(key, buffer);
          status('ההמרה ל' + t.inst.label + ' ריאליסטי מוכנה. לחץ ▶ לשמיעה.');
          renderLanes();
        } catch (e) {
          status('ההמרה הריאליסטית נכשלה: ' + e.message + ' — מנגן בסינתזה רגילה.', true);
          return;
        }
      }
    });
    return convQueue;
  }

  // ---------- transport ----------
  const playing = () => !!session;
  const currentPos = () => (session ? session.from + (ctx.currentTime - session.t0) : state.pos);

  function play() {
    if (session) return;
    ensureAudio();
    const bus = ctx.createGain();   // everything of this session; lets us cut cleanly on stop
    bus.connect(master);
    session = { t0: ctx.currentTime + 0.08, from: state.pos, next: state.pos, buses: new Map(), bus, first: true };
    session.timer = setInterval(tick, 40);
    tick();
    $('#btn-play').classList.add('on');
    requestAnimationFrame(frame);
  }

  function sessionBus(t) {
    let b = session.buses.get(t.id);
    if (!b) {
      b = ctx.createGain();
      b.connect(nodes.get(t.id).gain);
      session.buses.set(t.id, b);
    }
    return b;
  }

  function tick() {
    if (!session) return;
    const s = session;
    const horizon = currentPos() + 0.25;
    const when = (p) => s.t0 + (p - s.from);
    for (const t of state.tracks) {
      const src = sources(t);
      for (const n of src.notes) {
        if (n.t >= s.next && n.t < horizon) Synth.voice(ctx, sessionBus(t), t.inst, n.m, when(n.t), n.d, n.v);
      }
      for (const c of src.buffers) {
        const starts = c.t >= s.next && c.t < horizon;
        const running = s.first && c.t < s.from && c.t + c.buffer.duration > s.from;
        if (!starts && !running) continue;
        const src = ctx.createBufferSource();
        src.buffer = c.buffer;
        src.connect(sessionBus(t));
        if (starts) src.start(when(c.t));
        else src.start(s.t0, s.from - c.t);
      }
    }
    if (state.metro) {
      const beat = 60 / state.bpm;
      for (let k = Math.ceil(s.next / beat - 1e-6); k * beat < horizon; k++) {
        Synth.click(ctx, s.bus, when(k * beat), k % 4 === 0);
      }
    }
    s.first = false;
    s.next = horizon;
    if (!rec && currentPos() > projectEnd() + 0.6) stop();
  }

  function stop() {
    if (!session) return;
    const s = session;
    state.pos = Math.max(0, currentPos());
    clearInterval(s.timer);
    const all = [s.bus, ...s.buses.values()];
    all.forEach((b) => b.gain.setTargetAtTime(0, ctx.currentTime, 0.01));
    setTimeout(() => all.forEach((b) => b.disconnect()), 150);
    session = null;
    $('#btn-play').classList.remove('on');
    if (rec) finishRecording(s.t0);
    updatePlayhead();
  }

  function frame() {
    if (!session) return;
    updatePlayhead(true);
    requestAnimationFrame(frame);
  }

  function setPos(p) {
    const was = playing() && !rec;
    if (rec) return;
    if (was) stop();
    state.pos = Math.max(0, p);
    updatePlayhead();
    if (was) play();
  }

  function updatePlayhead(follow) {
    const p = Math.max(0, currentPos());
    const x = HEAD_W + p * state.pps;
    $('#playhead').style.left = x + 'px';
    const m = Math.floor(p / 60), sec = p - m * 60;
    $('#time').textContent = String(m).padStart(2, '0') + ':' + sec.toFixed(1).padStart(4, '0');
    if (follow) {
      const sc = $('#scroller');
      if (x > sc.scrollLeft + sc.clientWidth - 40) sc.scrollLeft = x - HEAD_W - 40;
      if (p > viewLen() - 5) renderLanes();
    }
  }

  // ---------- recording ----------
  const WORKLET = `
    class Rec extends AudioWorkletProcessor {
      process(inputs) {
        const c = inputs[0][0];
        if (c) this.port.postMessage({ t: currentTime, data: c.slice() });
        return true;
      }
    }
    registerProcessor('rec', Rec);`;
  let workletReady = null;

  // Where the page may not use the microphone (some embedded views and apps),
  // the record button opens the device's own recorder / file picker instead.
  let micBlocked = false;

  async function record() {
    if (rec) return stop();
    if (micBlocked) return $('#capture').click();
    const t = selTrack();
    if (!t) return status('בחר רצועה להקלטה', true);
    if (playing()) stop();
    try {
      ensureAudio();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('הדפדפן לא מאפשר גישה למיקרופון (נדרש https או localhost)');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      // Raw PCM capture: AudioWorklet where it can load, otherwise ScriptProcessor
      // (a page opened straight from a file cannot load worklet modules).
      if (!workletReady) {
        const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
        workletReady = ctx.audioWorklet ? ctx.audioWorklet.addModule(url).then(() => true, () => false) : Promise.resolve(false);
      }
      const useWorklet = await workletReady;
      const src = ctx.createMediaStreamSource(stream);
      const onBlock = (time, data) => {
        if (!rec) return;
        if (rec.firstT === null) rec.firstT = time;
        rec.chunks.push(data);
        let peak = 0;
        for (const v of data) peak = Math.max(peak, Math.abs(v));
        $('#meter-fill').style.width = Math.min(100, peak * 140) + '%';
      };
      let node;
      if (useWorklet) {
        node = new AudioWorkletNode(ctx, 'rec');
        node.port.onmessage = (e) => onBlock(e.data.t, e.data.data);
      } else {
        node = ctx.createScriptProcessor(4096, 1, 1);
        node.onaudioprocess = (e) => onBlock(e.playbackTime - 4096 / ctx.sampleRate, e.inputBuffer.getChannelData(0).slice());
      }
      const sink = ctx.createGain();
      sink.gain.value = 0;
      src.connect(node).connect(sink).connect(ctx.destination);
      rec = { trackId: t.id, stream, src, node, sink, chunks: [], firstT: null, startPos: state.pos };
      $('#btn-rec').classList.add('on');
      status('מקליט לרצועה "' + t.name + '" (' + t.inst.label + ')… לחץ ⏺ או רווח לסיום');
      play();
    } catch (e) {
      rec = null;
      if (/NotAllowed|NotFound|Security/.test(e.name) || !navigator.mediaDevices) {
        micBlocked = true;
        status('אין גישה למיקרופון כאן. לחץ ⏺ שוב כדי להקליט במקליט של המכשיר או לבחור קובץ. (אם אישרת עכשיו גישה, הדף ייטען מחדש וההקלטה תעבוד.)', true);
      } else status('לא ניתן להקליט: ' + e.message, true);
    }
  }

  function finishRecording(sessionStartT) {
    const r = rec;
    rec = null;
    $('#btn-rec').classList.remove('on');
    $('#meter-fill').style.width = '0';
    if (r.node.port) r.node.port.onmessage = null; else r.node.onaudioprocess = null;
    r.src.disconnect(); r.node.disconnect(); r.sink.disconnect();
    r.stream.getTracks().forEach((tr) => tr.stop());
    const total = r.chunks.reduce((a, c) => a + c.length, 0);
    if (!total) return status('לא התקבל אודיו מהמיקרופון', true);
    const samples = new Float32Array(total);
    let off = 0;
    for (const c of r.chunks) { samples.set(c, off); off += c.length; }
    // Align to the timeline: when the first block arrived, minus the round-trip latency.
    const latency = (ctx.baseLatency || 0) + (ctx.outputLatency || 0);
    const startPos = r.startPos + (r.firstT - sessionStartT) - latency;
    state.pos = r.startPos;
    addAudio(r.trackId, samples, ctx.sampleRate, Math.max(0, startPos));
  }

  // Converts audio into notes on the track and keeps the original as a clip.
  function addAudio(trackId, samples, sr, at) {
    const t = track(trackId);
    if (!t) return;
    status('מנתח את ההקלטה…');
    setTimeout(() => {
      const found = Pitch.analyze(samples, sr);
      for (const n of found) t.notes.push({ t: +(n.t + at).toFixed(3), d: +n.d.toFixed(3), m: n.m, v: +n.v.toFixed(2) });
      t.notes.sort((a, b) => a.t - b.t);
      const buffer = ctx.createBuffer(1, samples.length, sr);
      buffer.getChannelData(0).set(samples);
      if (!clips.has(t.id)) clips.set(t.id, []);
      clips.get(t.id).push({ t: at, buffer, feat: null, real: new Map() });
      save();
      renderLanes();
      updatePlayhead();
      status(found.length
        ? 'זוהו ' + found.length + ' תווים → ' + t.inst.label + '. לחץ ▶ לשמיעה.'
        : 'לא זוהו תווים. נסה לשיר/לזמזם חזק וברור יותר, קרוב למיקרופון.', !found.length);
      if (found.length) convertTrack(t);
    }, 30);
  }

  async function importFile(file) {
    const t = selTrack();
    if (!t || !file) return;
    try {
      ensureAudio();
      const buf = await ctx.decodeAudioData(await file.arrayBuffer());
      addAudio(t.id, buf.getChannelData(0).slice(), buf.sampleRate, state.pos);
    } catch (e) {
      status('לא ניתן לקרוא את הקובץ: ' + e.message, true);
    }
  }

  // ---------- export ----------
  async function exportWav() {
    const end = projectEnd();
    if (!end) return status('אין מה לייצא עדיין', true);
    status('מייצא…');
    const sr = 44100;
    const off = new OfflineAudioContext(2, Math.ceil((end + 2) * sr), sr);
    const comp = off.createDynamicsCompressor();
    comp.connect(off.destination);
    for (const t of state.tracks) {
      const g = effectiveGain(t);
      if (!g) continue;
      const chain = buildChain(off, comp, t);
      chain.gain.gain.value = g;
      const srcs = sources(t);
      for (const n of srcs.notes) Synth.voice(off, chain.gain, t.inst, n.m, n.t + 0.05, n.d, n.v);
      for (const c of srcs.buffers) {
        const src = off.createBufferSource();
        src.buffer = c.buffer;
        src.connect(chain.gain);
        src.start(c.t + 0.05);
      }
    }
    const buf = await off.startRendering();
    const blob = wavBlob(buf);
    if (hostDownloads) { await saveViaHost(buf, end); return blob; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'zimzum.wav';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    status('הקובץ zimzum.wav יוצא (' + end.toFixed(1) + ' שניות)');
    return blob;
  }

  // Hosted pages (a Claude artifact) cannot start downloads themselves: the host saves the file,
  // and it accepts mp3 rather than wav.
  let hostDownloads = null, lame = null;
  function loadLame() {
    if (!lame) {
      lame = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/lamejs@1.2.1/lame.min.js';
        s.onload = () => (window.lamejs ? resolve() : reject(new Error('lamejs')));
        s.onerror = () => { lame = null; s.remove(); reject(new Error('טעינת מקודד ה-MP3 נכשלה')); };
        document.head.append(s);
      });
    }
    return lame;
  }
  async function saveViaHost(buf, end) {
    try {
      await loadLame();
      const enc = new window.lamejs.Mp3Encoder(2, buf.sampleRate, 160);
      const toInt = (f) => { const o = new Int16Array(f.length); for (let i = 0; i < f.length; i++) o[i] = Math.max(-1, Math.min(1, f[i])) * 32767; return o; };
      const L = toInt(buf.getChannelData(0)), R = toInt(buf.getChannelData(1));
      const parts = [];
      for (let i = 0; i < L.length; i += 1152) {
        const d = enc.encodeBuffer(L.subarray(i, i + 1152), R.subarray(i, i + 1152));
        if (d.length) parts.push(new Uint8Array(d));
      }
      const tail = enc.flush();
      if (tail.length) parts.push(new Uint8Array(tail));
      await hostDownloads.save({ filename: 'zimzum.mp3', data: new Blob(parts) });
      status('הקובץ zimzum.mp3 נשמר (' + end.toFixed(1) + ' שניות)');
    } catch (e) {
      status(e.code === 'declined' ? 'השמירה בוטלה' : 'לא ניתן לשמור את הקובץ כאן: ' + (e.message || e.code), true);
    }
  }

  function wavBlob(buf) {
    const ch = buf.numberOfChannels, n = buf.length;
    const view = new DataView(new ArrayBuffer(44 + n * ch * 2));
    const str = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); view.setUint32(4, 36 + n * ch * 2, true); str(8, 'WAVEfmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, ch, true);
    view.setUint32(24, buf.sampleRate, true); view.setUint32(28, buf.sampleRate * ch * 2, true);
    view.setUint16(32, ch * 2, true); view.setUint16(34, 16, true);
    str(36, 'data'); view.setUint32(40, n * ch * 2, true);
    const data = [];
    for (let c = 0; c < ch; c++) data.push(buf.getChannelData(c));
    let o = 44;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < ch; c++) {
        const v = Math.max(-1, Math.min(1, data[c][i]));
        view.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true);
        o += 2;
      }
    }
    return new Blob([view], { type: 'audio/wav' });
  }

  // ---------- rendering ----------
  function el(tag, props, ...kids) {
    const e = Object.assign(document.createElement(tag), props || {});
    kids.forEach((k) => e.append(k));
    return e;
  }

  function sizeCanvas(cv, w, h) {
    const dpr = Math.min(window.devicePixelRatio || 1, 32000 / w);
    cv.style.width = w + 'px';
    cv.style.height = h + 'px';
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return g;
  }

  function renderTracks() {
    const box = $('#tracks');
    box.textContent = '';
    for (const t of state.tracks) {
      const name = el('input', { className: 'name', type: 'text', value: t.name });
      name.oninput = () => { t.name = name.value; save(); renderInspector(); };

      const inst = el('select', { title: 'כלי' });
      for (const [key, p] of Object.entries(Synth.PRESETS)) inst.append(el('option', { value: key, textContent: p.label }));
      inst.value = t.preset;
      inst.onchange = () => {
        t.preset = inst.value;
        t.inst = Synth.clonePreset(t.preset);
        save(); state.selected = t.id; renderTracks(); renderInspector(); preview(t); convertTrack(t);
      };

      const vol = el('input', { className: 'vol', type: 'range', min: 0, max: 1, step: 0.01, value: t.vol, title: 'עוצמה' });
      vol.oninput = () => { t.vol = +vol.value; updateGains(); save(); };
      const toggle = (cls, text, key, title) => {
        const b = el('button', { className: cls + (t[key] ? ' on' : ''), textContent: text, title });
        b.onclick = () => { t[key] = !t[key]; b.classList.toggle('on', t[key]); updateGains(); save(); };
        return b;
      };
      const real = el('button', {
        className: 'real' + (usesReal(t) ? ' on' : ''), textContent: 'AI', disabled: !Realistic.has(t.preset),
        title: Realistic.has(t.preset)
          ? 'צליל ריאליסטי: ההקלטה עצמה מומרת לכלי בעזרת Magenta DDSP'
          : 'אין מודל ריאליסטי לכלי הזה (יש לחליל, כינור, חצוצרה וסקסופון)',
      });
      real.onclick = () => {
        t.real = !t.real;
        real.classList.toggle('on', t.real);
        save(); renderLanes(); renderInspector();
        if (t.real) {
          ensureAudio();
          if ((clips.get(t.id) || []).length) convertTrack(t);
          else status('מצב AI פעיל: ההקלטה הבאה ברצועה תומר לצליל ריאליסטי של ' + t.inst.label + '.');
        }
      };
      const clear = el('button', { textContent: 'נקה', title: 'מחק את כל התווים וההקלטות ברצועה' });
      clear.onclick = () => { t.notes = []; clips.delete(t.id); state.selNote = null; save(); renderLanes(); renderInspector(); };
      const del = el('button', { textContent: '✕', title: 'מחק רצועה' });
      del.onclick = () => removeTrack(t.id);

      const head = el('div', { className: 'head', dir: 'rtl' },
        el('div', { className: 'line' }, name, del),
        el('div', { className: 'line' }, inst, real, toggle('mute', 'M', 'mute', 'השתק'), toggle('solo', 'S', 'solo', 'סולו')),
        el('div', { className: 'line' }, vol, toggle('orig', 'מקור', 'original', 'השמע גם את ההקלטה המקורית'), clear));
      head.style.borderLeftColor = t.color;
      head.addEventListener('pointerdown', () => select(t.id));

      const lane = el('canvas', { className: 'lane' });
      lane.dataset.id = t.id;
      bindLane(lane, t);
      const row = el('div', { className: 'row' + (t.id === state.selected ? ' selected' : '') }, head, lane);
      row.dataset.id = t.id;
      box.append(row);
    }
    renderLanes();
  }

  function pitchRange(t) {
    let lo = 57, hi = 72;
    if (t.notes.length) {
      lo = Math.min(...t.notes.map((n) => n.m)) - 3;
      hi = Math.max(...t.notes.map((n) => n.m)) + 3;
      while (hi - lo < 14) { hi++; lo--; }
    }
    return { lo, hi, rowH: LANE_H / (hi - lo + 1) };
  }

  function renderLanes() {
    HEAD_W = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--head-w')) || 250;
    const len = viewLen(), w = Math.ceil(len * state.pps), beat = 60 / state.bpm;
    $('#content').style.width = HEAD_W + w + 'px';

    const rg = sizeCanvas($('#ruler'), w, RULER_H);
    rg.fillStyle = '#9097a6';
    rg.font = '11px system-ui';
    rg.strokeStyle = '#4a5061';
    rg.beginPath();
    const step = state.pps >= 60 ? 1 : state.pps >= 35 ? 2 : 5;
    for (let s = 0; s <= len; s += step) {
      const x = s * state.pps + 0.5;
      rg.moveTo(x, s % 5 === 0 ? 8 : 16); rg.lineTo(x, RULER_H);
      if (s % 5 === 0 || state.pps > 110) rg.fillText(s + 's', x + 3, 11);
    }
    rg.stroke();

    for (const cv of document.querySelectorAll('canvas.lane')) {
      const t = track(+cv.dataset.id);
      const g = sizeCanvas(cv, w, LANE_H);
      const r = pitchRange(t);
      cv._range = r;
      // beat grid
      for (let k = 0; k * beat <= len; k++) {
        g.fillStyle = k % 4 === 0 ? '#343a48' : '#22262f';
        g.fillRect(Math.round(k * beat * state.pps), 0, 1, LANE_H);
      }
      // original-audio extents
      g.fillStyle = 'rgba(255,255,255,0.04)';
      for (const c of clips.get(t.id) || []) {
        g.fillStyle = 'rgba(255,255,255,0.04)';
        g.fillRect(c.t * state.pps, 0, c.buffer.duration * state.pps, LANE_H);
        if (usesReal(t) && c.real.has(realKey(t))) {   // converted by the AI model
          g.fillStyle = t.color;
          g.fillRect(c.t * state.pps, 0, c.buffer.duration * state.pps, 3);
        }
      }
      // notes
      for (const n of t.notes) {
        const x = n.t * state.pps, y = (r.hi - n.m) * r.rowH;
        g.globalAlpha = 0.45 + 0.55 * n.v;
        g.fillStyle = n === state.selNote ? '#ffffff' : t.color;
        g.fillRect(x, y + 0.5, Math.max(2, n.d * state.pps - 1), Math.max(2, r.rowH - 1));
      }
      g.globalAlpha = 1;
    }
    updatePlayhead();
  }

  // ---------- lane editing ----------
  function bindLane(cv, t) {
    const at = (e) => {
      const b = cv.getBoundingClientRect();
      const r = cv._range || pitchRange(t);
      return { time: (e.clientX - b.left) / state.pps, m: r.hi - Math.floor((e.clientY - b.top) / r.rowH) };
    };
    const hit = (p) => t.notes.find((n) => p.m === n.m && p.time >= n.t && p.time <= n.t + Math.max(n.d, 4 / state.pps));

    const setNote = (n) => { state.selNote = n || null; renderLanes(); renderInspector(); };
    let pointer = 'mouse';

    cv.addEventListener('pointerdown', (e) => {
      pointer = e.pointerType;
      if (pointer !== 'mouse') return;   // touch: taps are handled on click so the timeline can scroll
      select(t.id);
      const p = at(e), n = hit(p);
      setNote(n);
      if (!n) return setPos(p.time);
      preview(t, n.m);
      const start = { time: p.time, t: n.t, m: n.m, range: cv._range, top: cv.getBoundingClientRect().top };
      const move = (ev) => {
        const b = cv.getBoundingClientRect();
        n.t = Math.max(0, start.t + (ev.clientX - b.left) / state.pps - start.time);
        const m = start.range.hi - Math.floor((ev.clientY - start.top) / start.range.rowH);
        if (m !== n.m && m > 20 && m < 110) { n.m = m; preview(t, m); }
        renderLanes();
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        t.notes.sort((x, y) => x.t - y.t);
        save();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });

    cv.addEventListener('click', (e) => {
      if (pointer === 'mouse') return;
      select(t.id);
      const p = at(e);
      // fingers are imprecise: accept the neighbouring pitch rows too
      const n = hit(p) || hit({ time: p.time, m: p.m + 1 }) || hit({ time: p.time, m: p.m - 1 });
      setNote(n);
      if (n) preview(t, n.m);
      else setPos(p.time);
    });

    cv.addEventListener('dblclick', (e) => {
      if (pointer !== 'mouse') return;
      const p = at(e);
      if (hit(p)) return;
      addNote(t, p.time, p.m);
    });
  }

  function addNote(t, time, m) {
    const n = { t: +time.toFixed(3), d: 30 / state.bpm, m, v: 0.8 };
    t.notes.push(n);
    t.notes.sort((a, b) => a.t - b.t);
    state.selNote = n;
    preview(t, n.m);
    save(); renderLanes(); renderInspector();
  }

  function preview(t, midi) {
    ensureAudio();
    Synth.voice(ctx, nodes.get(t.id).gain, t.inst, midi || 67, ctx.currentTime + 0.02, 0.45, 0.8);
  }

  function quantize(t, div) {
    const grid = (60 / state.bpm) * (4 / div);
    for (const n of t.notes) {
      n.t = +(Math.round(n.t / grid) * grid).toFixed(3);
      n.d = +Math.max(grid, Math.round(n.d / grid) * grid).toFixed(3);
    }
    t.notes.sort((a, b) => a.t - b.t);
    save(); renderLanes();
  }

  // ---------- tracks ----------
  function select(id) {
    if (state.selected === id) return;
    state.selected = id;
    state.selNote = null;
    document.querySelectorAll('#tracks .row').forEach((r) => r.classList.toggle('selected', +r.dataset.id === id));
    renderInspector();
  }
  function addTrack() {
    const order = Object.keys(Synth.PRESETS);
    const t = newTrack(order[state.tracks.length % order.length]);
    state.tracks.push(t);
    state.selected = t.id;
    if (ctx) ensureAudio();
    save(); renderTracks(); renderInspector();
  }
  function removeTrack(id) {
    if (rec && rec.trackId === id) stop();
    state.tracks = state.tracks.filter((t) => t.id !== id);
    clips.delete(id);
    const n = nodes.get(id);
    if (n) { n.pan.disconnect(); nodes.delete(id); }
    if (!state.tracks.length) state.tracks.push(newTrack('flute'));
    if (!selTrack()) state.selected = state.tracks[0].id;
    if (ctx) ensureAudio();
    save(); renderTracks(); renderInspector();
  }

  // ---------- inspector: the instrument definition ----------
  const PARAMS = [
    ['octave', 'הזזת אוקטבה', -2, 2, 1],
    ['attack', 'התקפה (שניות)', 0.003, 0.4, 0.001],
    ['decay', 'דעיכה (שניות)', 0.05, 2, 0.01],
    ['sustain', 'החזקה', 0, 1, 0.01],
    ['release', 'שחרור (שניות)', 0.02, 1.5, 0.01],
    ['vibDepth', 'ויברטו — עומק (סנט)', 0, 60, 1],
    ['vibRate', 'ויברטו — מהירות (Hz)', 2, 9, 0.1],
    ['breath', 'נשיפה / אוויר', 0, 0.5, 0.01],
    ['brightness', 'בהירות', 1, 16, 0.1],
    ['detune', 'עיבוי (סנט)', 0, 30, 1],
  ];

  function renderInspector() {
    const box = $('#inspector');
    box.textContent = '';
    const t = selTrack();
    if (!t) return;
    box.append(el('h2', { textContent: 'הגדרת הכלי — ' + t.name }));

    // note tools (work with touch as well as mouse)
    const tools = el('div', { className: 'actions notes' });
    const btn = (text, title, fn) => { const b = el('button', { textContent: text, title }); b.onclick = fn; tools.append(b); };
    const n = t.notes.includes(state.selNote) ? state.selNote : null;
    btn('+ תו', 'הוסף תו במיקום הסמן', () => {
      const r = pitchRange(t);
      addNote(t, state.pos, n ? n.m : Math.round((r.lo + r.hi) / 2));
    });
    if (n) {
      const edit = (fn, sound) => () => { fn(); t.notes.sort((a, b) => a.t - b.t); save(); renderLanes(); if (sound) preview(t, n.m); };
      const stepT = 15 / state.bpm;
      btn('▲', 'חצי טון למעלה', edit(() => { n.m = Math.min(108, n.m + 1); }, true));
      btn('▼', 'חצי טון למטה', edit(() => { n.m = Math.max(21, n.m - 1); }, true));
      btn('◀', 'מוקדם יותר', edit(() => { n.t = Math.max(0, +(n.t - stepT).toFixed(3)); }));
      btn('▶', 'מאוחר יותר', edit(() => { n.t = +(n.t + stepT).toFixed(3); }));
      btn('קצר', 'קצר את התו', edit(() => { n.d = Math.max(0.05, +(n.d - stepT).toFixed(3)); }));
      btn('ארוך', 'הארך את התו', edit(() => { n.d = +(n.d + stepT).toFixed(3); }));
      btn('מחק', 'מחק תו', () => { t.notes = t.notes.filter((x) => x !== n); state.selNote = null; save(); renderLanes(); renderInspector(); });
    }
    box.append(tools);
    if (usesReal(t)) {
      box.append(el('p', {
        className: 'hint',
        textContent: 'מצב AI: ההקלטות ברצועה מומרות ל' + t.inst.label + ' ריאליסטי. רק "הזזת אוקטבה" משפיעה על הצליל הזה; שאר ההגדרות ועריכת התווים חלות על הסינתזה הרגילה.',
      }));
    }

    for (const [key, label, min, max, step] of PARAMS) {
      const out = el('output', { textContent: t.inst[key] });
      const input = el('input', { type: 'range', min, max, step, value: t.inst[key] });
      input.oninput = () => { t.inst[key] = +input.value; out.textContent = input.value; save(); };
      input.onchange = () => { preview(t); if (key === 'octave') { renderLanes(); convertTrack(t); } };
      box.append(el('div', { className: 'param' }, el('span', { textContent: label }), out, input));
    }

    box.append(el('h3', { textContent: 'הרמוניות (גוון הצליל)' }));
    const harm = el('div', { className: 'harm' });
    for (let i = 0; i < 8; i++) {
      const input = el('input', { type: 'range', min: 0, max: 1, step: 0.01, value: t.inst.harmonics[i] || 0, title: 'הרמוניה ' + (i + 1) });
      input.oninput = () => {
        while (t.inst.harmonics.length <= i) t.inst.harmonics.push(0);
        t.inst.harmonics[i] = +input.value;
        save();
      };
      input.onchange = () => preview(t);
      harm.append(input);
    }
    box.append(harm);

    const actions = el('div', { className: 'actions' });
    const test = el('button', { textContent: '♪ השמע דוגמה' });
    test.onclick = () => preview(t);
    const reset = el('button', { textContent: 'אפס לכלי המקורי' });
    reset.onclick = () => { t.inst = Synth.clonePreset(t.preset); save(); renderInspector(); renderLanes(); preview(t); convertTrack(t); };
    actions.append(test, reset);
    box.append(actions);

    box.append(el('h3', { textContent: 'יישור תווים לקצב' }));
    const q = el('div', { className: 'actions' });
    for (const div of [4, 8, 16]) {
      const b = el('button', { textContent: '1/' + div });
      b.onclick = () => quantize(t, div);
      q.append(b);
    }
    box.append(q);
    box.append(el('p', {
      className: 'hint',
      textContent: 'לחיצה על תו בוחרת אותו · בעכבר: גרירה מזיזה ומשנה גובה, לחיצה כפולה מוסיפה תו, Delete מוחק · החלפת כלי משנה את הצליל של כל מה שהוקלט ברצועה.',
    }));
  }

  // ---------- wiring ----------
  function init() {
    load();
    $('#bpm').value = state.bpm;
    renderTracks();
    renderInspector();

    $('#btn-play').onclick = () => (playing() ? stop() : play());
    $('#btn-stop').onclick = stop;
    $('#btn-rewind').onclick = () => { setPos(0); $('#scroller').scrollLeft = 0; };
    $('#btn-rec').onclick = record;
    $('#btn-add').onclick = addTrack;
    $('#btn-export').onclick = exportWav;
    $('#file').onchange = (e) => { importFile(e.target.files[0]); e.target.value = ''; };
    $('#capture').onchange = (e) => { importFile(e.target.files[0]); e.target.value = ''; };
    if (window.claude && window.claude.use) {
      window.claude.use('downloads').then((d) => {
        hostDownloads = d;
        if (d) $('#btn-export').textContent = 'ייצוא MP3';
      }, () => {});
    }
    $('#bpm').onchange = (e) => {
      state.bpm = Math.min(240, Math.max(40, +e.target.value || 100));
      e.target.value = state.bpm;
      save(); renderLanes();
    };
    $('#metro').onchange = (e) => { state.metro = e.target.checked; };
    $('#zoom').oninput = (e) => { state.pps = +e.target.value; renderLanes(); };
    $('#ruler').addEventListener('click', (e) => {
      setPos((e.clientX - e.target.getBoundingClientRect().left) / state.pps);
    });

    window.addEventListener('keydown', (e) => {
      if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) && e.target.type !== 'range') return;
      if (e.code === 'Space') { e.preventDefault(); playing() ? stop() : play(); }
      else if (e.code === 'KeyR') record();
      else if (e.code === 'Home') setPos(0);
      else if ((e.code === 'Delete' || e.code === 'Backspace') && state.selNote) {
        const t = selTrack();
        if (t) t.notes = t.notes.filter((n) => n !== state.selNote);
        state.selNote = null;
        save(); renderLanes(); renderInspector();
      }
    });
    window.addEventListener('resize', renderLanes);
    window.addEventListener('pagehide', saveNow);
  }

  window.DAW = { state, clips, play, stop, record, addAudio, exportWav, ensureAudio, convertTrack };
  init();
})();
