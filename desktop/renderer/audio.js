// The sound mixer: a channel for every source that has sound (phones, stream links, videos), the computer's own
// inputs, a music player and a pad of sounds. The mix goes to the program recording (Mixer.stream) and, when the
// monitor is on, to a speaker or any output device, such as a virtual one a call app can use as its microphone.
// A plain script loaded before studio.js and app.js; it uses app.js's el() and toast() at call time.
window.Mixer = (() => {
  const KEY = 'picaphone.mixer';
  const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } })();
  const prefs = { levels: {}, inputs: [], music: [], pads: [], monitor: false, sink: '', ...saved };
  const keep = () => localStorage.setItem(KEY, JSON.stringify(prefs));

  const ctx = new AudioContext({ latencyHint: 'interactive' });
  const master = ctx.createGain();
  const out = ctx.createMediaStreamDestination();
  master.connect(out);
  const masterMeter = meter(master);
  // Nothing plays until something is wired in; a resumed context costs nothing while silent.
  const wake = () => ctx.state === 'suspended' && ctx.resume();
  document.addEventListener('pointerdown', wake);

  const channels = new Map(); // key → { key, name, gain, meter, input, stop? }
  const elementNodes = new WeakMap(); // an element can be wired into Web Audio only once
  let panel = null;

  function meter(node) {
    const a = ctx.createAnalyser();
    a.fftSize = 512;
    node.connect(a);
    const buf = new Float32Array(a.fftSize);
    return () => { a.getFloatTimeDomainData(buf); let p = 0; for (const v of buf) p = Math.max(p, Math.abs(v)); return p; };
  }

  function add(key, name, input, extra = {}) {
    remove(key);
    const gain = ctx.createGain();
    const lv = prefs.levels[key] || { v: 1, m: false };
    gain.gain.value = lv.m ? 0 : lv.v;
    input.connect(gain);
    gain.connect(master);
    channels.set(key, { key, name, gain, input, meter: meter(gain), ...extra });
    wake();
    render();
  }

  /** Route a <video> or <audio> element's sound through the mixer (and only through it). */
  function addElement(key, name, mediaEl) {
    let node = elementNodes.get(mediaEl);
    if (!node) { node = ctx.createMediaElementSource(mediaEl); elementNodes.set(mediaEl, node); }
    mediaEl.muted = false;
    add(key, name, node);
  }
  function addStream(key, name, stream, extra) {
    if (!stream.getAudioTracks().length) return;
    add(key, name, ctx.createMediaStreamSource(stream), extra);
  }
  function remove(key) {
    const c = channels.get(key);
    if (!c) return;
    channels.delete(key);
    c.input.disconnect(); c.gain.disconnect();
    c.stop?.();
    render();
  }
  function setLevel(key, v, m) {
    const c = channels.get(key);
    prefs.levels[key] = { v, m }; keep();
    if (c) c.gain.gain.setTargetAtTime(m ? 0 : v, ctx.currentTime, 0.02);
  }

  // ---------- the computer's own inputs (microphones, audio interfaces, virtual devices) ----------

  async function addInput(deviceId, label) {
    try {
      // Raw sound: podcast microphones sound better without the call-style processing.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      addStream('in:' + deviceId, label, stream, { stop: () => stream.getTracks().forEach((t) => t.stop()), removable: true });
      if (!prefs.inputs.some((i) => i.deviceId === deviceId)) { prefs.inputs.push({ deviceId, label }); keep(); }
    } catch (e) { toast(`Couldn't open ${label}: ${e.message}`, { error: true }); }
  }
  function removeInput(deviceId) {
    remove('in:' + deviceId);
    prefs.inputs = prefs.inputs.filter((i) => i.deviceId !== deviceId); keep();
  }
  // Inputs used last time come back, if they are still plugged in.
  navigator.mediaDevices.enumerateDevices().then((list) => {
    for (const i of prefs.inputs) if (list.some((d) => d.deviceId === i.deviceId)) addInput(i.deviceId, i.label);
  });

  // ---------- music: a playlist that plays through, and loops ----------

  const music = new Audio();
  let track = 0;
  music.onended = () => playTrack(track + 1);
  function playTrack(i) {
    if (!prefs.music.length) return;
    track = (i + prefs.music.length) % prefs.music.length;
    music.src = prefs.music[track].url;
    music.play().catch(() => {});
    render();
  }
  music.onplay = music.onpause = () => render();

  // ---------- sound pads: one click plays a sound from the start ----------

  const padEls = new Map(); // url → <audio>
  const padsBus = ctx.createGain();
  function playPad(p) {
    let a = padEls.get(p.url);
    if (!a) {
      a = new Audio(p.url);
      ctx.createMediaElementSource(a).connect(padsBus);
      padEls.set(p.url, a);
    }
    a.currentTime = 0;
    a.play().catch(() => {});
  }

  // Music and pads are channels like any other, so they have their own fader.
  setTimeout(() => { addElement('music', 'Music', music); add('pads', 'Sound pads', padsBus); });

  // ---------- monitor: hear the mix on a speaker, or send it to another output device ----------

  async function setMonitor(on, sink = prefs.sink) {
    prefs.monitor = on; prefs.sink = sink; keep();
    try { if (ctx.setSinkId) await ctx.setSinkId(sink || ''); } catch (e) { toast('That output is not available: ' + e.message, { error: true }); }
    try { master.disconnect(ctx.destination); } catch { /* wasn't connected */ }
    if (on) master.connect(ctx.destination);
    render();
  }
  setTimeout(() => setMonitor(prefs.monitor));

  // ---------- the panel ----------

  function strip(c) {
    const lv = prefs.levels[c.key] || { v: 1, m: false };
    const fader = el('input', { type: 'range', min: 0, max: 1.5, step: 0.01, value: lv.v, title: 'Level (double-click for 100%)' });
    const pct = el('output', { textContent: Math.round(lv.v * 100) + '%' });
    fader.oninput = () => { pct.textContent = Math.round(fader.value * 100) + '%'; setLevel(c.key, +fader.value, (prefs.levels[c.key] || {}).m); };
    fader.ondblclick = () => { fader.value = 1; fader.oninput(); };
    const mute = el('button', { textContent: 'Mute', onclick: () => { const m = !(prefs.levels[c.key] || {}).m; setLevel(c.key, +fader.value, m); mute.setAttribute('aria-pressed', String(m)); } });
    mute.setAttribute('aria-pressed', String(!!lv.m));
    const bar = el('i');
    bar.dataset.meter = c.key;
    return el('div', { className: 'chan' }, el('div', { className: 'chname', textContent: c.name, title: c.name }),
      el('div', { className: 'vu' }, bar), el('div', { className: 'chrow' }, fader, pct),
      el('div', { className: 'chrow' }, mute, c.removable ? el('button', { textContent: '×', title: 'Remove this input', onclick: () => removeInput(c.key.slice(3)) }) : null));
  }

  async function render() {
    if (!panel?.isConnected) return;
    const devices = await navigator.mediaDevices.enumerateDevices();
    const ins = devices.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && !channels.has('in:' + d.deviceId));
    const outs = devices.filter((d) => d.kind === 'audiooutput');
    const addIn = el('select', { title: 'Add a microphone or other input of this computer' },
      el('option', { value: '', textContent: ins.length ? '+ Add an input…' : 'No more inputs' }),
      ...ins.map((d) => el('option', { value: d.deviceId, textContent: d.label || 'Input' })));
    addIn.onchange = () => addIn.value && addInput(addIn.value, addIn.selectedOptions[0].textContent);
    const sink = el('select', { title: 'Where the monitor plays' },
      ...outs.map((d) => el('option', { value: d.deviceId === 'default' ? '' : d.deviceId, textContent: d.label || 'Output', selected: (d.deviceId === 'default' ? '' : d.deviceId) === prefs.sink })));
    sink.onchange = () => setMonitor(prefs.monitor, sink.value);
    const mon = el('button', { textContent: prefs.monitor ? 'Monitor on' : 'Monitor off', title: 'Play the mix on the output chosen next to it. Use headphones with microphones, or it will feed back.',
      onclick: () => setMonitor(!prefs.monitor) });
    mon.setAttribute('aria-pressed', String(prefs.monitor));
    const now = prefs.music[track];
    const musicBox = el('div', { className: 'mbox' },
      el('div', { className: 'chname', textContent: 'Music' }),
      el('div', { className: 'chrow' },
        el('button', { textContent: music.paused ? '▶' : '❚❚', title: 'Play or pause', disabled: !prefs.music.length, onclick: () => (music.paused ? (music.src ? music.play() : playTrack(track)) : music.pause()) }),
        el('button', { textContent: '⏭', title: 'Next', disabled: !prefs.music.length, onclick: () => playTrack(track + 1) }),
        el('button', { textContent: '+', title: 'Add music', onclick: async () => { prefs.music.push(...await pc.chooseFiles('audio')); keep(); render(); } }),
        el('button', { textContent: '×', title: 'Clear the playlist', disabled: !prefs.music.length, onclick: () => { music.pause(); music.removeAttribute('src'); prefs.music = []; keep(); render(); } })),
      el('div', { className: 'sub', textContent: now ? `${track + 1}/${prefs.music.length} · ${now.name}` : 'No music yet' }));
    const padsBox = el('div', { className: 'mbox pads' },
      el('div', { className: 'chname', textContent: 'Sound pads' }),
      el('div', { className: 'padgrid' }, ...prefs.pads.map((p) => {
        const b = el('button', { textContent: p.name.replace(/\.[^.]+$/, ''), title: 'Click to play, right-click to remove', onclick: () => playPad(p) });
        b.oncontextmenu = (e) => { e.preventDefault(); prefs.pads = prefs.pads.filter((x) => x !== p); keep(); render(); };
        return b;
      }), el('button', { textContent: '+', title: 'Add sounds', onclick: async () => { prefs.pads.push(...await pc.chooseFiles('audio')); keep(); render(); } })));
    const masterStrip = el('div', { className: 'chan master' }, el('div', { className: 'chname', textContent: 'Mix' }),
      el('div', { className: 'vu' }, el('i')), el('div', { className: 'chrow' }, mon), el('div', { className: 'chrow' }, sink));
    masterStrip.querySelector('i').dataset.meter = 'master';
    panel.replaceChildren(...[...channels.values()].map(strip), musicBox, padsBox,
      el('div', { className: 'mbox' }, el('div', { className: 'chname', textContent: 'Inputs' }), addIn,
        el('div', { className: 'sub', textContent: 'The mix goes into the program recording.' })), masterStrip);
  }

  // Meters, about 20 times a second while the panel shows.
  setInterval(() => {
    if (!panel?.isConnected) return;
    panel.querySelectorAll('[data-meter]').forEach((i) => {
      const k = i.dataset.meter, p = k === 'master' ? masterMeter() : channels.get(k)?.meter() || 0;
      i.style.width = Math.min(100, Math.round(p * 100)) + '%';
      i.classList.toggle('hot', p > 0.9);
    });
  }, 50);

  /** Show the mixer inside [container]. */
  function mount(container) { panel = container; render(); }

  return { addElement, addStream, remove, mount, stream: out.stream, has: (key) => channels.has(key) };
})();
