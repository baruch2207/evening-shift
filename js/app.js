// Evening Shift DAW: tracks, transport, microphone recording -> notes -> instrument sound.
(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const HEAD_W = 250, LANE_H = 92, RULER_H = 24, STORE = 'evening-shift-daw';
  const COLORS = ['#5ec2b7', '#f0a35e', '#8fa8ff', '#e57fb0', '#b6d36a', '#c79bf2'];

  // ---------- state ----------
  const state = {
    bpm: 100, tracks: [], selected: null, selNote: null,
    pos: 0, pps: 80, metro: false,
  };
  const clips = new Map();   // track id -> [{t, buffer}] original recordings (session only)
  const nodes = new Map();   // track id -> {gain, pan}
  let ctx = null, master = null;
  let session = null;        // playback session
  let rec = null;            // recording session
  let uid = 1;

  function newTrack(preset) {
    const id = uid++;
    return {
      id, name: 'רצועה ' + id, preset, inst: Synth.clonePreset(preset),
      vol: 0.8, pan: 0, mute: false, solo: false, original: false, notes: [],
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
      for (const n of t.notes) {
        if (n.t >= s.next && n.t < horizon) Synth.voice(ctx, sessionBus(t), t.inst, n.m, when(n.t), n.d, n.v);
      }
      if (!t.original) continue;
      for (const c of clips.get(t.id) || []) {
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

  async function record() {
    if (rec) return stop();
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
      if (!workletReady) {
        const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
        workletReady = ctx.audioWorklet.addModule(url);
      }
      await workletReady;
      const src = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, 'rec');
      const sink = ctx.createGain();
      sink.gain.value = 0;
      src.connect(node).connect(sink).connect(ctx.destination);
      rec = { trackId: t.id, stream, src, node, sink, chunks: [], firstT: null, startPos: state.pos };
      node.port.onmessage = (e) => {
        if (!rec) return;
        if (rec.firstT === null) rec.firstT = e.data.t;
        rec.chunks.push(e.data.data);
        let peak = 0;
        for (const v of e.data.data) peak = Math.max(peak, Math.abs(v));
        $('#meter-fill').style.width = Math.min(100, peak * 140) + '%';
      };
      $('#btn-rec').classList.add('on');
      status('מקליט לרצועה "' + t.name + '" (' + t.inst.label + ')… לחץ ⏺ או רווח לסיום');
      play();
    } catch (e) {
      rec = null;
      status('לא ניתן להקליט: ' + e.message, true);
    }
  }

  function finishRecording(sessionStartT) {
    const r = rec;
    rec = null;
    $('#btn-rec').classList.remove('on');
    $('#meter-fill').style.width = '0';
    r.node.port.onmessage = null;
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
      clips.get(t.id).push({ t: at, buffer });
      save();
      renderLanes();
      updatePlayhead();
      status(found.length
        ? 'זוהו ' + found.length + ' תווים → ' + t.inst.label + '. לחץ ▶ לשמיעה.'
        : 'לא זוהו תווים. נסה לשיר/לזמזם חזק וברור יותר, קרוב למיקרופון.', !found.length);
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
      for (const n of t.notes) Synth.voice(off, chain.gain, t.inst, n.m, n.t + 0.05, n.d, n.v);
      if (t.original) {
        for (const c of clips.get(t.id) || []) {
          const src = off.createBufferSource();
          src.buffer = c.buffer;
          src.connect(chain.gain);
          src.start(c.t + 0.05);
        }
      }
    }
    const buf = await off.startRendering();
    const blob = wavBlob(buf);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'evening-shift.wav';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    status('הקובץ evening-shift.wav יוצא (' + end.toFixed(1) + ' שניות)');
    return blob;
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
        save(); select(t.id); renderInspector(); preview(t);
      };

      const vol = el('input', { className: 'vol', type: 'range', min: 0, max: 1, step: 0.01, value: t.vol, title: 'עוצמה' });
      vol.oninput = () => { t.vol = +vol.value; updateGains(); save(); };
      const toggle = (cls, text, key, title) => {
        const b = el('button', { className: cls + (t[key] ? ' on' : ''), textContent: text, title });
        b.onclick = () => { t[key] = !t[key]; b.classList.toggle('on', t[key]); updateGains(); save(); };
        return b;
      };
      const clear = el('button', { textContent: 'נקה', title: 'מחק את כל התווים וההקלטות ברצועה' });
      clear.onclick = () => { t.notes = []; clips.delete(t.id); state.selNote = null; save(); renderLanes(); };
      const del = el('button', { textContent: '✕', title: 'מחק רצועה' });
      del.onclick = () => removeTrack(t.id);

      const head = el('div', { className: 'head', dir: 'rtl' },
        el('div', { className: 'line' }, name, del),
        el('div', { className: 'line' }, inst, toggle('mute', 'M', 'mute', 'השתק'), toggle('solo', 'S', 'solo', 'סולו')),
        el('div', { className: 'line' }, vol, toggle('orig', 'מקור', 'original', 'השמע גם את ההקלטה המקורית'), clear));
      head.style.borderLeftColor = t.color;
      head.addEventListener('mousedown', () => select(t.id));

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
      for (const c of clips.get(t.id) || []) g.fillRect(c.t * state.pps, 0, c.buffer.duration * state.pps, LANE_H);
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

    cv.addEventListener('mousedown', (e) => {
      select(t.id);
      const p = at(e), n = hit(p);
      state.selNote = n || null;
      if (!n) { setPos(p.time); renderLanes(); return; }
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
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        t.notes.sort((a, b) => a.t - b.t);
        save();
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
      renderLanes();
    });

    cv.addEventListener('dblclick', (e) => {
      const p = at(e);
      if (hit(p)) return;
      const n = { t: +p.time.toFixed(3), d: 30 / state.bpm, m: p.m, v: 0.8 };
      t.notes.push(n);
      t.notes.sort((a, b) => a.t - b.t);
      state.selNote = n;
      preview(t, n.m);
      save(); renderLanes();
    });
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

    for (const [key, label, min, max, step] of PARAMS) {
      const out = el('output', { textContent: t.inst[key] });
      const input = el('input', { type: 'range', min, max, step, value: t.inst[key] });
      input.oninput = () => { t.inst[key] = +input.value; out.textContent = input.value; save(); };
      input.onchange = () => preview(t);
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
    reset.onclick = () => { t.inst = Synth.clonePreset(t.preset); save(); renderInspector(); preview(t); };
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
      textContent: 'גרור תו כדי להזיז או לשנות גובה · לחיצה כפולה מוסיפה תו · Delete מוחק תו נבחר · החלפת כלי משנה את הצליל של כל מה שהוקלט ברצועה.',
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
    $('#bpm').onchange = (e) => {
      state.bpm = Math.min(240, Math.max(40, +e.target.value || 100));
      e.target.value = state.bpm;
      save(); renderLanes();
    };
    $('#metro').onchange = (e) => { state.metro = e.target.checked; };
    $('#zoom').oninput = (e) => { state.pps = +e.target.value; renderLanes(); };
    $('#ruler').addEventListener('mousedown', (e) => {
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
        save(); renderLanes();
      }
    });
    window.addEventListener('resize', renderLanes);
    window.addEventListener('pagehide', saveNow);
  }

  window.DAW = { state, play, stop, record, addAudio, exportWav, ensureAudio };
  init();
})();
