// The camera control panel, shared by the phone's own control page (android/app/src/main/assets/control.html,
// served by the phone) and the desktop app (desktop/renderer). A plain script, not a module, so it also runs from
// file:// pages. It defines window.PicaphoneControls.mount(root, api), where api has:
//   state() and set(changes), each resolving to { caps, cfg }
//   status(), resolving to { health, reading }
//   snapshot(), resolving to an image URL of what the camera is sending
// mount() returns { destroy() } to stop its timers.
(function () {
  const CSS = `
  .pcc { --line: #8884; --accent: #4f8cff; }
  .pcc section { border: 1px solid var(--line); border-radius: 10px; padding: 10px 14px 6px; margin: 0 0 14px; }
  .pcc h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .05em; opacity: .7; margin: 0 0 6px; }
  .pcc .row { display: grid; grid-template-columns: 150px 1fr 90px; align-items: center; gap: 10px; min-height: 36px; }
  .pcc .row label { font-weight: 500; }
  .pcc .row output { text-align: right; font-variant-numeric: tabular-nums; opacity: .8; }
  .pcc input[type=range] { width: 100%; accent-color: var(--accent); }
  .pcc select, .pcc button { font: inherit; padding: 4px 8px; }
  .pcc .buttons { display: flex; gap: 6px; flex-wrap: wrap; }
  .pcc .buttons button[aria-pressed=true] { background: var(--accent); color: #fff; border-color: var(--accent); }
  .pcc .err { color: #d33; min-height: 1.4em; }
  .pcc .hint { opacity: .7; }
  .pcc .status { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 0 0 12px; font-variant-numeric: tabular-nums; }
  .pcc .status span { opacity: .85; }
  .pcc .status .warn { color: #e8a000; opacity: 1; }
  .pcc .preview { position: relative; background: #000; border-radius: 8px; overflow: hidden; aspect-ratio: 16 / 9; cursor: crosshair; }
  .pcc .preview img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .pcc .preview .mark { position: absolute; width: 44px; height: 44px; margin: -22px; border: 2px solid #ffd400; border-radius: 6px; pointer-events: none; }
  .pcc .reading { font-size: 13px; opacity: .75; margin: 6px 0; font-variant-numeric: tabular-nums; min-height: 1.3em; }`;

  const el = (tag, props = {}, ...kids) => {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...kids);
    return e;
  };
  const opts = (list) => (list || []).map((v) => [v, v[0].toUpperCase() + v.slice(1)]);
  const shutterText = (ns) => ns >= 1e9 ? (ns / 1e9).toFixed(1) + ' s' : '1/' + Math.round(1e9 / ns) + ' s';
  const fmtTime = (s) => [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, '0')).join(':');

  /** The health line: battery, heat, Wi-Fi and stream, with warnings marked. Also used by the desktop sidebar. */
  function healthItems(h) {
    const b = h.battery || {}, w = h.wifi || {}, st = h.stream || {};
    return [
      [`Battery ${b.percent}%${b.charging ? ' charging' : ''}${b.currentMa ? ` (${b.currentMa > 0 ? '+' : ''}${b.currentMa} mA)` : ''}`, b.percent < 20 && !b.charging],
      [`${b.temperature} °C`, b.temperature >= 42],
      [`Heat: ${h.thermal}`, !['none', 'light', undefined].includes(h.thermal)],
      [`Wi-Fi ${w.rssi} dBm, ${w.linkMbps} Mbps`, w.signal <= 1],
      [`${st.fps} fps, ${(st.kbps / 1000).toFixed(1)} Mbps`, false],
      [`${st.viewers} watching`, false],
      [`On for ${fmtTime(st.seconds || 0)}`, false],
    ];
  }

  function readingText(r) {
    return [
      r.iso && 'ISO ' + r.iso, r.shutter && shutterText(r.shutter),
      r.focus !== undefined && 'focus ' + (r.focus === 0 ? '∞' : (1 / r.focus).toFixed(2) + ' m'),
      r.aperture && 'f/' + r.aperture.toFixed(1), r.focal && r.focal.toFixed(1) + ' mm', r.zoom && r.zoom.toFixed(2) + '×',
      r.af && 'AF ' + r.af, r.ae && 'AE ' + r.ae, r.awb && 'AWB ' + r.awb,
    ].filter(Boolean).join(' · ');
  }

  function mount(root, api) {
    if (!document.getElementById('pcc-style')) document.head.append(el('style', { id: 'pcc-style', textContent: CSS }));
    let caps = {}, cfg = {}, alive = true, previewOn = true;
    const err = el('div', { className: 'err' });
    const status = el('div', { className: 'status' });
    const ui = el('div', { textContent: 'Loading…' });
    root.replaceChildren(el('div', { className: 'pcc' }, err, status, ui));

    // Send changes, at most one request in flight; the latest value wins.
    let pending = {}, busy = false;
    async function send(changes) {
      Object.assign(pending, changes);
      if (busy) return;
      busy = true;
      while (Object.keys(pending).length && alive) {
        const sent = pending; pending = {};
        try {
          let s = await api.set(sent);
          // The answer to a lens change still describes the old lens; ask again once the new one is open.
          if ('camera' in sent) { await new Promise((r) => setTimeout(r, 1500)); s = await api.state(); }
          caps = s.caps; cfg = s.cfg; err.textContent = '';
          // These change which controls are shown.
          if (['camera', 'reset', 'exposure', 'focusMode', 'awb', 'tonemap', 'scene'].some((k) => k in sent)) render();
        } catch (e) { err.textContent = 'Could not reach the phone: ' + e.message; }
      }
      busy = false;
    }

    function section(title, ...rows) {
      const s = el('section', {}, el('h2', { textContent: title }), ...rows.filter(Boolean));
      return s.children.length > 1 ? s : null;
    }
    const row = (label, control, out) => el('div', { className: 'row' }, el('label', { textContent: label }), control, out || el('span'));

    // A slider. `toUi`/`fromUi` convert between the stored value and the slider position (e.g. log scale).
    function slider(label, key, min, max, step, def, fmt = (v) => v, toUi = (v) => v, fromUi = (v) => v) {
      const value = key in cfg ? cfg[key] : def;
      const out = el('output', { textContent: fmt(value) });
      const input = el('input', { type: 'range', min: toUi(min), max: toUi(max), step, value: toUi(value) });
      input.oninput = () => { const v = fromUi(+input.value); out.textContent = fmt(v); send({ [key]: v }); };
      input.ondblclick = () => { input.value = toUi(def); out.textContent = fmt(def); send({ [key]: null }); };
      return row(label, input, out);
    }

    function select(label, key, options, def) {
      if (!options || options.length < 2) return null;
      const s = el('select', {}, ...options.map(([v, t]) => el('option', { value: v, textContent: t })));
      s.value = key in cfg ? cfg[key] : def;
      s.onchange = () => send({ [key]: s.value === String(def) ? null : s.value });
      return row(label, s);
    }

    function toggle(label, key, def = false) {
      const c = el('input', { type: 'checkbox', checked: key in cfg ? cfg[key] : def });
      c.onchange = () => send({ [key]: c.checked });
      return row(label, el('div', {}, c));
    }

    function choices(label, key, values, def, fmt = (v) => v) {
      const box = el('div', { className: 'buttons' });
      const cur = key in cfg ? cfg[key] : def;
      for (const v of values) {
        const b = el('button', { textContent: fmt(v) });
        b.setAttribute('aria-pressed', String(v === cur));
        b.onclick = () => { send({ [key]: v }); box.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); };
        box.append(b);
      }
      return row(label, box);
    }

    // A live snapshot of what is being sent. Clicking it picks where to focus and meter exposure.
    function previewSection() {
      const img = el('img', { alt: 'Camera snapshot' });
      const mark = el('div', { className: 'mark' });
      const box = el('div', { className: 'preview' }, img, mark);
      const place = () => {
        mark.style.display = 'pointX' in cfg ? '' : 'none';
        mark.style.left = (cfg.pointX * 100) + '%'; mark.style.top = (cfg.pointY * 100) + '%';
      };
      place();
      box.onclick = (e) => {
        if (!caps.point) return;
        const r = img.getBoundingClientRect();
        const x = +((e.clientX - r.left) / r.width).toFixed(3), y = +((e.clientY - r.top) / r.height).toFixed(3);
        cfg.pointX = x; cfg.pointY = y; place();
        send({ pointX: x, pointY: y, ...(cfg.focusMode === 'auto' ? { focusNow: true } : {}) });
      };
      let last = null;
      const load = async () => {
        if (!alive || !img.isConnected) return; // re-rendered; the new preview runs its own loop
        if (!previewOn || document.hidden) return setTimeout(load, 1000);
        try {
          const url = await api.snapshot();
          img.onload = img.onerror = () => { if (last && last !== url && last.startsWith('blob:')) URL.revokeObjectURL(last); last = url; setTimeout(load, 400); };
          img.src = url;
        } catch { setTimeout(load, 2000); }
      };
      setTimeout(load, 0);
      const live = el('input', { type: 'checkbox', checked: previewOn, onchange: (e) => { previewOn = e.target.checked; } });
      const clear = el('button', { textContent: 'Clear point', onclick: () => { delete cfg.pointX; place(); send({ pointX: null, pointY: null }); } });
      return section('Preview', box, el('div', { className: 'reading' }),
        row('Live preview', el('div', {}, live)), caps.point ? row('Focus and exposure point', clear) : null);
    }

    function render() {
      ui.innerHTML = '';
      const c = caps;
      const fps = cfg.fps || 30;
      // Settings saved for another lens may ask for manual modes this one lacks.
      const manualExp = cfg.exposure === 'manual' && !!c.iso && !!c.shutter;
      const manualFocus = cfg.focusMode === 'manual' && c.focus.includes('manual');

      ui.append(...[
        previewSection(),
        section('Camera',
          select('Lens', 'camera', c.cameras.map((x) => [x.id, x.label]), c.camera),
          c.zoom && c.zoom.max > c.zoom.min ? slider('Zoom', 'zoom', c.zoom.min, c.zoom.max, 0.05, 1, (v) => (+v).toFixed(2) + '×') : null,
          choices('Rotate', 'rotation', [0, 90, 180, 270], 0, (v) => v + '°'),
          toggle('Mirror', 'mirror'),
          c.torch ? toggle('Torch', 'torch') : null,
          c.scene && c.scene.length > 1 ? select('Scene', 'scene', opts(c.scene), 'off') : null,
          c.bokeh ? toggle('Background blur', 'bokeh') : null,
          c.apertures && c.apertures.length ? select('Aperture', 'aperture', [['', 'Automatic'], ...c.apertures.map((a) => [a, 'f/' + a])], '') : null,
          c.filters && c.filters.length ? select('ND filter', 'filter', [['', 'Automatic'], ...c.filters.map((a) => [a, a + ' EV'])], '') : null,
          c.focals && c.focals.length ? select('Focal length', 'focal', [['', 'Automatic'], ...c.focals.map((a) => [a, a + ' mm'])], '') : null,
        ),
        c.framing ? section('Framing (applied on the phone\'s GPU)',
          ...Object.entries(c.framing).map(([k, p]) => slider({ frameZoom: 'Crop zoom', panX: 'Pan left/right', panY: 'Pan up/down' }[k] || k,
            k, p.min, p.max, 0.01, p.default, (v) => k === 'frameZoom' ? (+v).toFixed(2) + '×' : (+v).toFixed(2))),
        ) : null,
        section('Focus',
          select('Mode', 'focusMode', [['continuous', 'Automatic'], ...c.focus.filter((m) => m !== 'continuous')
            .map((m) => [m, { auto: 'Once (click the preview)', macro: 'Macro', manual: 'Manual' }[m] || m])], 'continuous'),
          cfg.focusMode === 'auto' ? row('Focus', el('button', { textContent: 'Focus now', onclick: () => send({ focusNow: true }) })) : null,
          manualFocus ? slider('Distance', 'focus', 0, c.focusMax, 0.01, 0,
            (d) => (+d === 0 ? '∞' : (100 / d < 100 ? Math.round(100 / d) + ' cm' : (1 / d).toFixed(1) + ' m'))) : null,
        ),
        section('Exposure',
          c.iso ? select('Mode', 'exposure', [['auto', 'Automatic'], ['manual', 'Manual']], 'auto') : null,
          !manualExp && c.ev ? slider('Brightness (EV)', 'ev', c.ev.min, c.ev.max, 1, 0, (v) => (v * c.ev.step >= 0 ? '+' : '') + (v * c.ev.step).toFixed(1)) : null,
          !manualExp && c.aeLock ? toggle('Lock exposure', 'aeLock') : null,
          manualExp ? slider('ISO', 'iso', c.iso.min, c.iso.max, 0.01, 400, (v) => Math.round(v),
            Math.log, (v) => Math.round(Math.exp(v))) : null,
          manualExp ? slider('Shutter', 'shutter', c.shutter.min, Math.min(c.shutter.max, 1e9 / fps), 0.01, Math.round(1e9 / fps / 2),
            shutterText, Math.log, (v) => Math.round(Math.exp(v))) : null,
          select('Anti-flicker', 'antibanding', opts(c.antibanding), 'auto'),
        ),
        section('Colour',
          select('White balance', 'awb', [...opts(c.awb), ...(c.wbManual ? [['manual', 'Manual (Kelvin)']] : [])], 'auto'),
          cfg.awb === 'manual' ? slider('Temperature', 'kelvin', 2000, 10000, 50, 5500, (v) => v + ' K') : null,
          cfg.awb === 'manual' ? slider('Tint', 'wbTint', -1, 1, 0.01, 0, (v) => (+v).toFixed(2)) : null,
          c.awbLock ? toggle('Lock white balance', 'awbLock') : null,
          select('Effect', 'effect', opts(c.effect), 'none'),
        ),
        section('Picture (applied on the phone\'s GPU)',
          ...Object.entries(c.picture).map(([k, p]) => slider(k[0].toUpperCase() + k.slice(1), k, p.min, p.max, 0.01, p.default, (v) => (+v).toFixed(2))),
        ),
        section('Processing',
          c.stabilization ? toggle('Video stabilization', 'stabilization') : null,
          c.ois ? toggle('Optical stabilization', 'ois', true) : null,
          select('Noise reduction', 'noise', opts(c.noise), 'fast'),
          select('Edge sharpening', 'edge', opts(c.edge), 'fast'),
          select('Hot pixels', 'hotPixel', opts(c.hotPixel), 'fast'),
          select('Lens shading', 'shading', opts(c.shading), 'fast'),
          select('Colour fringing', 'aberration', opts(c.aberration), 'fast'),
          c.distortion ? select('Lens distortion', 'distortion', opts(c.distortion), 'fast') : null,
        ),
        section('Tone curve',
          select('Curve', 'tonemap', opts(c.tonemap), 'fast'),
          cfg.tonemap === 'gamma' ? slider('Gamma', 'tonemapGamma', 1, 5, 0.05, 2.2, (v) => (+v).toFixed(2)) : null,
          cfg.tonemap === 'preset curve' ? select('Preset', 'tonemapPreset', [['srgb', 'sRGB'], ['rec709', 'Rec. 709']], 'srgb') : null,
        ),
        section('Stream',
          c.fps.length > 1 ? choices('Frame rate', 'fps', c.fps, 30, (v) => v + ' fps') : null,
          slider('Bitrate', 'bitrate', 2, 30, 1, 8, (v) => v + ' Mbps'),
        ),
      ].filter(Boolean));

      const reset = el('button', { textContent: 'Reset everything except lens and rotation' });
      reset.onclick = () => send({ reset: true });
      ui.append(el('p', { className: 'hint', textContent: 'Double-click a slider to put it back to its default.' }), reset);
    }

    async function pollStatus() {
      if (!alive) return;
      try {
        const { health, reading } = await api.status();
        status.replaceChildren(...healthItems(health).map(([t, warn]) => el('span', { textContent: t, className: warn ? 'warn' : '' })));
        const rd = ui.querySelector('.reading');
        if (rd) rd.textContent = readingText(reading);
      } catch { /* set/state report connection trouble */ }
      setTimeout(pollStatus, 2000);
    }

    api.state().then((s) => { caps = s.caps; cfg = s.cfg; render(); pollStatus(); })
      .catch((e) => { ui.textContent = 'Could not load the camera settings: ' + e.message; });

    return { destroy() { alive = false; } };
  }

  window.PicaphoneControls = { mount, healthItems };
})();
