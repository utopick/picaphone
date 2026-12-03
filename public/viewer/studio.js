// Studio panel for the viewer: remote pro camera controls + recording.
// The phone only captures and sends; everything is driven from here.

const $ = (id) => document.getElementById(id);
const APPLIED_KEY = 'phonecam.applied';

// How each phone capability is presented. Units follow the Media Capture spec;
// exposureTime is in 100 µs units.
const SPEC = {
  exposureMode: { label: 'Exposure', group: 'Exposure' },
  exposureTime: { label: 'Shutter', group: 'Exposure', needs: { exposureMode: 'manual' }, log: true, fmt: fmtShutter },
  iso: { label: 'ISO', group: 'Exposure', needs: { exposureMode: 'manual' }, log: true },
  exposureCompensation: { label: 'Exposure comp.', group: 'Exposure', fmt: (v) => `${v > 0 ? '+' : ''}${(+v).toFixed(1)} EV` },
  whiteBalanceMode: { label: 'White balance', group: 'Color' },
  colorTemperature: { label: 'Temperature', group: 'Color', needs: { whiteBalanceMode: 'manual' }, fmt: (v) => `${Math.round(v)} K` },
  saturation: { label: 'Saturation', group: 'Color' },
  focusMode: { label: 'Focus', group: 'Focus & zoom' },
  focusDistance: { label: 'Focus distance', group: 'Focus & zoom', needs: { focusMode: 'manual' }, fmt: (v) => `${(+v).toFixed(2)}` },
  zoom: { label: 'Zoom', group: 'Focus & zoom', fmt: (v) => `${(+v).toFixed(1)}×` },
  brightness: { label: 'Brightness', group: 'Image' },
  contrast: { label: 'Contrast', group: 'Image' },
  sharpness: { label: 'Sharpness', group: 'Image' },
  torch: { label: 'Torch', group: 'Image' },
};

function formatLabel(m) {
  const [type, codec = ''] = m.replace('video/', '').split(';codecs=');
  const c = codec.startsWith('avc1') || codec === 'h264' ? 'H.264' : codec.toUpperCase() || 'default';
  return type === 'mp4' ? `MP4 · ${c} (sent when stopped)` : `WebM · ${c} (live)${c === 'H.264' ? ' – recommended' : ''}`;
}

function fmtShutter(v) {
  const s = v / 10000;
  return s >= 0.5 ? `${s.toFixed(1)} s` : `1/${Math.round(1 / s)} s`;
}

export function createStudio({ send, video, onStatus }) {
  let info = {};
  let applied = JSON.parse(localStorage.getItem(APPLIED_KEY) || '{}');
  let reapplied = false;
  let rendered = '';
  const pendingSet = {};
  let setTimer = null;

  // ---------- pro controls ----------
  function queueSet(c) {
    Object.assign(pendingSet, c);
    Object.assign(applied, c);
    localStorage.setItem(APPLIED_KEY, JSON.stringify(applied));
    clearTimeout(setTimer);
    setTimer = setTimeout(() => {
      send({ type: 'set', constraints: { ...pendingSet } });
      for (const k of Object.keys(pendingSet)) delete pendingSet[k];
    }, 80);
  }

  function render() {
    const caps = info.caps || {};
    // Rebuild only when the set of controls (i.e. the lens) changes, so sliders don't jump while dragging.
    const sig = JSON.stringify([info.deviceId, caps]);
    if (sig === rendered) return syncValues();
    rendered = sig;

    const lens = $('lens');
    lens.innerHTML = '';
    for (const d of info.devices || []) {
      const o = document.createElement('option');
      o.value = d.deviceId; o.textContent = d.label;
      lens.append(o);
    }
    lens.value = info.deviceId || '';
    lens.disabled = (info.devices || []).length < 2;

    const box = $('proControls');
    box.innerHTML = '';
    const groups = {};
    for (const [key, spec] of Object.entries(SPEC)) {
      const cap = caps[key];
      if (cap === undefined) continue;
      let g = groups[spec.group];
      if (!g) {
        g = groups[spec.group] = document.createElement('fieldset');
        g.innerHTML = `<legend>${spec.group}</legend>`;
        box.append(g);
      }
      g.append(makeControl(key, spec, cap));
    }
    if (!Object.keys(groups).length) {
      box.innerHTML = '<p class="hint">This phone\'s browser exposes no manual image controls for this lens.</p>';
    }
    syncValues();
  }

  function makeControl(key, spec, cap) {
    const row = document.createElement('label');
    row.className = 'ctl';
    row.dataset.key = key;
    const name = document.createElement('span');
    name.textContent = spec.label;
    row.append(name);

    if (Array.isArray(cap) && typeof cap[0] === 'string') {
      const sel = document.createElement('select');
      for (const v of cap) sel.append(new Option(v, v));
      sel.onchange = () => queueSet({ [key]: sel.value });
      row.append(sel);
    } else if (cap === true || (Array.isArray(cap) && typeof cap[0] === 'boolean')) {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.onchange = () => queueSet({ [key]: cb.checked });
      row.append(cb);
    } else if (cap && typeof cap === 'object' && 'max' in cap) {
      const { min, max } = cap;
      const step = cap.step || (max - min) / 100;
      const useLog = spec.log && min > 0 && max / min > 50;
      const range = document.createElement('input');
      range.type = 'range';
      const out = document.createElement('output');
      if (useLog) { range.min = 0; range.max = 1000; range.step = 1; } else { range.min = min; range.max = max; range.step = step; }
      const toVal = (r) => {
        if (!useLog) return +r;
        const v = min * Math.pow(max / min, r / 1000);
        return Math.min(max, Math.max(min, Math.round(v / step) * step));
      };
      range._fromVal = (v) => (useLog ? (1000 * Math.log(v / min)) / Math.log(max / min) : v);
      range.oninput = () => {
        const v = toVal(range.value);
        out.textContent = spec.fmt ? spec.fmt(v) : +v.toFixed(2);
        queueSet({ ...(spec.needs || {}), [key]: v });
        // Reflect the implied mode switch (e.g. exposure → manual) immediately.
        for (const [nk, nv] of Object.entries(spec.needs || {})) {
          const sel = document.querySelector(`.ctl[data-key="${nk}"] select`);
          if (sel) sel.value = nv;
        }
      };
      row.append(range, out);
    }
    return row;
  }

  function syncValues() {
    const s = info.settings || {};
    for (const row of document.querySelectorAll('#proControls .ctl')) {
      const key = row.dataset.key;
      const spec = SPEC[key];
      const v = s[key];
      if (v === undefined) continue;
      const sel = row.querySelector('select');
      const cb = row.querySelector('input[type=checkbox]');
      const range = row.querySelector('input[type=range]');
      if (sel && document.activeElement !== sel) sel.value = v;
      if (cb) cb.checked = !!v;
      if (range && document.activeElement !== range) {
        range.value = range._fromVal(v);
        row.querySelector('output').textContent = spec.fmt ? spec.fmt(v) : +(+v).toFixed(2);
      }
    }
  }

  function resetAuto() {
    const caps = info.caps || {};
    const c = {};
    for (const m of ['exposureMode', 'whiteBalanceMode', 'focusMode']) {
      if (Array.isArray(caps[m]) && caps[m].includes('continuous')) c[m] = 'continuous';
    }
    if (caps.exposureCompensation) c.exposureCompensation = 0;
    if (caps.zoom) c.zoom = Math.max(caps.zoom.min, Math.min(1, caps.zoom.max));
    applied = {};
    localStorage.removeItem(APPLIED_KEY);
    send({ type: 'set', constraints: c });
  }

  // Click the video to focus/meter there (pointsOfInterest, normalized 0..1).
  video.addEventListener('click', (e) => {
    if (!video.videoWidth || !info.caps) return;
    const r = video.getBoundingClientRect();
    const scale = Math.min(r.width / video.videoWidth, r.height / video.videoHeight);
    const w = video.videoWidth * scale, h = video.videoHeight * scale;
    let x = (e.clientX - r.left - (r.width - w) / 2) / w;
    const y = (e.clientY - r.top - (r.height - h) / 2) / h;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    if (video.style.transform.includes('scaleX(-1)')) x = 1 - x;
    const c = { pointsOfInterest: [{ x, y }] };
    const fm = info.caps.focusMode;
    if (Array.isArray(fm) && fm.includes('single-shot')) c.focusMode = 'single-shot';
    send({ type: 'set', constraints: c });
    showFocusRing(e.clientX - r.left, e.clientY - r.top);
  });

  function showFocusRing(x, y) {
    const ring = $('focusRing');
    ring.style.left = `${x}px`; ring.style.top = `${y}px`;
    ring.hidden = false;
    ring.classList.remove('pulse'); void ring.offsetWidth; ring.classList.add('pulse');
    clearTimeout(ring._t); ring._t = setTimeout(() => (ring.hidden = true), 900);
  }

  $('lens').onchange = () => send({ type: 'device', deviceId: $('lens').value });
  $('resetAuto').onclick = resetAuto;
  $('settingsBtn').onclick = () => {
    const open = $('studio').hidden;
    $('studio').hidden = !open;
    $('settingsBtn').setAttribute('aria-pressed', String(open));
  };

  // ---------- recording ----------
  let rec = null; // { mode, writable?, chunks?, bytes, started, name, timer, recorder? }

  const extFor = (mime) => (mime.startsWith('video/mp4') ? 'mp4' : 'webm');
  const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

  function fillFormats() {
    const sel = $('recFormat');
    const mimes = info.recMimes || [];
    const key = mimes.join();
    if (sel.dataset.key === key) return;
    sel.dataset.key = key;
    sel.innerHTML = '';
    for (const m of mimes) sel.append(new Option(formatLabel(m), m));
  }

  async function openSink(name, mime) {
    // Chrome/Edge desktop: stream straight to disk, so long recordings don't fill RAM.
    if (window.showSaveFilePicker) {
      const handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: 'Video', accept: { [mime.split(';')[0]]: [`.${extFor(mime)}`] } }],
      });
      return { writable: await handle.createWritable() };
    }
    return { chunks: [] };
  }

  function writeChunk(data) {
    rec.bytes += data.byteLength ?? data.size;
    if (rec.writable) rec.writeChain = rec.writeChain.then(() => rec.writable.write(data));
    else rec.chunks.push(data);
  }

  async function finish() {
    const r = rec;
    rec = null;
    clearInterval(r.timer);
    if (r.writable) { await r.writeChain; await r.writable.close(); }
    else {
      const blob = new Blob(r.chunks, { type: r.mime });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = r.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    $('recBtn').textContent = '● Record';
    $('recBtn').classList.remove('recording');
    $('recInfo').textContent = `Saved ${r.name} (${(r.bytes / 1e6).toFixed(1)} MB)`;
    onStatus?.('Live', 'ok');
  }

  function tick() {
    if (!rec) return;
    const s = Math.floor((Date.now() - rec.started) / 1000);
    const t = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    const mbps = s > 0 ? (rec.bytes * 8) / 1e6 / s : 0;
    $('recInfo').textContent = `● ${t} · ${(rec.bytes / 1e6).toFixed(1)} MB · ${mbps.toFixed(1)} Mbps`;
  }

  async function startRecording() {
    const mode = $('recSource').value;
    if (mode === 'phone') {
      const mime = $('recFormat').value || (info.recMimes || [])[0];
      if (!mime) return onStatus?.('Phone cannot record video', 'err');
      const name = `picaphone-${stamp()}.${extFor(mime)}`;
      let sink;
      try { sink = await openSink(name, mime); } catch { return; } // picker cancelled
      rec = { mode, mime, name, bytes: 0, started: Date.now(), writeChain: Promise.resolve(), ...sink, awaitingBegin: true };
      send({ type: 'rec-start', mime, bitrate: Number($('recBitrate').value) * 1e6 });
    } else {
      const stream = video.srcObject;
      if (!stream) return;
      const mime = ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
      const name = `picaphone-stream-${stamp()}.${extFor(mime)}`;
      let sink;
      try { sink = await openSink(name, mime); } catch { return; }
      rec = { mode, mime, name, bytes: 0, started: Date.now(), writeChain: Promise.resolve(), ...sink };
      rec.recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 20e6 });
      rec.recorder.ondataavailable = (e) => e.data.size && rec && writeChunk(e.data);
      rec.recorder.onstop = () => rec && finish();
      rec.recorder.start(1000);
    }
    rec.timer = setInterval(tick, 500);
    $('recBtn').textContent = '■ Stop';
    $('recBtn').classList.add('recording');
    onStatus?.('● Recording', 'err');
  }

  function stopRecording() {
    if (!rec) return;
    if (rec.mode === 'phone') { send({ type: 'rec-stop' }); $('recInfo').textContent = 'Finishing…'; }
    else rec.recorder.stop();
  }

  $('recBtn').onclick = () => (rec ? stopRecording() : startRecording());
  $('recSource').onchange = () => {
    const phone = $('recSource').value === 'phone';
    $('recBitrate').disabled = $('recFormat').disabled = !phone;
  };

  // Raw data connection opened by the phone for a recording.
  function onFileConnection(c) {
    c.on('data', (d) => {
      if (typeof d === 'string') {
        const m = JSON.parse(d);
        if (m.type === 'begin' && rec?.mode === 'phone') rec.awaitingBegin = false;
        if (m.type === 'end' && rec?.mode === 'phone') finish();
        return;
      }
      if (rec?.mode === 'phone') writeChunk(d);
    });
  }

  // ---------- events from viewer.js ----------
  return {
    onInfo(msg) {
      info = msg;
      render();
      fillFormats();
      $('settingsBtn').disabled = false;
      $('recBtn').disabled = false;
      // After a (re)connection, put back the settings chosen earlier.
      if (!reapplied && Object.keys(applied).length) {
        reapplied = true;
        send({ type: 'set', constraints: applied });
      }
    },
    onError(msg) {
      $('studioError').textContent = msg.message;
      clearTimeout($('studioError')._t);
      $('studioError')._t = setTimeout(() => ($('studioError').textContent = ''), 6000);
      if (rec?.mode === 'phone' && /record/i.test(msg.message)) { clearInterval(rec.timer); rec = null; $('recBtn').textContent = '● Record'; $('recBtn').classList.remove('recording'); }
    },
    onFileConnection,
    onCameraGone() {
      reapplied = false;
      $('recBtn').disabled = true;
      rendered = '';
      if (rec?.mode === 'phone') { $('recInfo').textContent = 'Camera disconnected – saving what arrived'; finish(); }
      else if (rec) rec.recorder.stop();
    },
  };
}
