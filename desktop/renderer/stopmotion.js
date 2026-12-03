// Stop motion: shoot frames from any studio camera with the last frame laid faintly over the live picture
// (onion skin), play them back, and export them as a video into the recordings folder. Each project is a folder
// of numbered JPEGs under Pictures/Picaphone/Stop motion, kept by main.js.
// A plain script loaded before app.js; it uses app.js's el(), toast() and view at call time.
window.StopMotion = (() => {
  const KEY = 'picaphone.stopmotion';
  const prefs = { project: 'My film', source: '', fps: 12, onion: 0.35, ...(() => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } })() };
  const keep = () => localStorage.setItem(KEY, JSON.stringify(prefs));

  let root = null, frames = [], selected = -1, playing = null, onionImg = null;

  const loadImg = (url) => new Promise((r) => { const i = new Image(); i.onload = () => r(i); i.onerror = () => r(null); i.src = url; });

  async function loadFrames() {
    frames = await pc.stop.frames(prefs.project);
    selected = -1;
    onionImg = frames.length ? await loadImg(frames[frames.length - 1].url) : null;
  }

  // The frame is taken the moment you press; encoding and saving can take a second, so saves queue up behind each other.
  let saving = Promise.resolve();
  function shoot() {
    const v = Studio.video(prefs.source);
    if (!v?.videoWidth) return toast('That camera has no picture yet', { error: true });
    const c = Object.assign(document.createElement('canvas'), { width: v.videoWidth, height: v.videoHeight });
    c.getContext('2d').drawImage(v, 0, 0);
    const project = prefs.project;
    flash();
    saving = saving.then(async () => {
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
      const f = await pc.stop.add(project, await blob.arrayBuffer());
      if (project !== prefs.project) return;
      frames.push(f);
      onionImg = c; // the frame just shot, without waiting for the file to load
      renderStrip();
    }).catch((e) => toast('Could not save the frame: ' + e.message, { error: true }));
  }
  function flash() {
    const st = root?.querySelector('canvas.stage');
    if (st) st.animate([{ opacity: 0.3 }, { opacity: 1 }], 200);
  }

  function fit(ctx, img, w, h, alpha = 1) {
    const iw = img.videoWidth || img.naturalWidth || img.width, ih = img.videoHeight || img.naturalHeight || img.height;
    if (!iw) return;
    const k = Math.min(w / iw, h / ih);
    ctx.globalAlpha = alpha;
    ctx.drawImage(img, (w - iw * k) / 2, (h - ih * k) / 2, iw * k, ih * k);
    ctx.globalAlpha = 1;
  }

  // The view: the selected frame, or the playback, or the live camera with the onion skin over it.
  let shown = null; // an <img> being shown instead of the live picture
  setInterval(() => {
    const c = root?.isConnected && root.querySelector('canvas.stage');
    if (!c) return;
    const r = c.getBoundingClientRect();
    const w = Math.round(r.width * devicePixelRatio), h = Math.round(r.height * devicePixelRatio);
    if (!w || !h) return;
    if (c.width !== w || c.height !== h) Object.assign(c, { width: w, height: h });
    const g = c.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
    if (shown) return fit(g, shown, w, h);
    const v = Studio.video(prefs.source);
    if (v) fit(g, v, w, h);
    if (onionImg && prefs.onion > 0) fit(g, onionImg, w, h, prefs.onion);
  }, 1000 / 30);

  function play() {
    if (playing) { clearInterval(playing); playing = null; shown = null; return render(); }
    if (!frames.length) return;
    let i = 0;
    const imgs = frames.map((f) => { const im = new Image(); im.src = f.url; return im; });
    playing = setInterval(() => { shown = imgs[i]; markStrip(i); i = (i + 1) % imgs.length; }, 1000 / prefs.fps);
    render();
  }

  async function select(i) {
    if (playing) play();
    selected = selected === i ? -1 : i;
    shown = selected >= 0 ? await loadImg(frames[selected].url) : null;
    renderStrip();
  }

  async function removeSelected() {
    if (selected < 0) return;
    await pc.stop.remove(prefs.project, frames[selected].name);
    shown = null;
    await loadFrames();
    renderStrip();
  }

  function markStrip(i) {
    root?.querySelectorAll('.frames img').forEach((im, j) => im.classList.toggle('sel', j === i));
  }

  function renderStrip() {
    const strip = root?.querySelector('.frames');
    if (!strip) return;
    strip.replaceChildren(...frames.map((f, i) => {
      const im = el('img', { src: f.url, title: `Frame ${i + 1}`, className: i === selected ? 'sel' : '' });
      im.onclick = () => select(i);
      return im;
    }));
    strip.scrollLeft = strip.scrollWidth;
    const info = root.querySelector('.sminfo');
    if (info) info.textContent = `${frames.length} frames · ${(frames.length / prefs.fps).toFixed(1)} s at ${prefs.fps} fps` + (selected >= 0 ? ` · frame ${selected + 1} selected` : '');
    const del = root.querySelector('.smdel');
    if (del) del.disabled = selected < 0;
  }

  async function render() {
    if (!root?.isConnected) return;
    const sources = Studio.list();
    if (!sources.some((s) => s.key === prefs.source)) prefs.source = sources[0]?.key || '';
    const projects = await pc.stop.projects();
    if (!projects.some((p) => p.name === prefs.project)) projects.unshift({ name: prefs.project, frames: 0 });

    const proj = el('select', {}, ...projects.map((p) => el('option', { value: p.name, textContent: `${p.name} (${p.frames})`, selected: p.name === prefs.project })),
      el('option', { value: '', textContent: 'New project…' }));
    proj.onchange = async () => {
      if (!proj.value) {
        const r = await ask('New stop-motion project', 'Its frames are kept in a folder with this name.', [{ placeholder: 'Name' }]);
        if (!r || !r[0].trim()) return render();
        prefs.project = r[0].trim();
      } else prefs.project = proj.value;
      keep(); shown = null; await loadFrames(); render();
    };
    const cam = el('select', {}, ...(sources.length ? sources.map((s) => el('option', { value: s.key, textContent: s.name, selected: s.key === prefs.source }))
      : [el('option', { value: '', textContent: 'No cameras yet' })]));
    cam.onchange = () => { prefs.source = cam.value; keep(); };
    const fps = el('select', {}, ...[4, 6, 8, 10, 12, 15, 24].map((n) => el('option', { value: n, textContent: n + ' fps', selected: n === prefs.fps })));
    fps.onchange = () => { prefs.fps = +fps.value; keep(); if (playing) { play(); play(); } renderStrip(); };
    const onion = el('input', { type: 'range', min: 0, max: 0.8, step: 0.05, value: prefs.onion, title: 'How strongly the last frame shows over the live picture' });
    onion.oninput = () => { prefs.onion = +onion.value; keep(); };

    root.replaceChildren(
      el('div', { className: 'top' },
        el('h1', { className: 'grow', textContent: 'Stop motion' }),
        el('label', { className: 'slider' }, 'Project ', proj),
        el('label', { className: 'slider' }, 'Camera ', cam),
        el('button', { textContent: 'Open folder', onclick: () => pc.stop.reveal(prefs.project) })),
      el('canvas', { className: 'stage', title: 'Click a frame below to look at it, click it again to go back to the camera' }),
      el('div', { className: 'smbar' },
        el('button', { className: 'take', textContent: '◉ Shoot frame', title: 'Space bar', onclick: shoot }),
        el('button', { textContent: playing ? '■ Stop' : '▶ Play', onclick: play }),
        el('label', { className: 'slider' }, 'Speed ', fps),
        el('label', { className: 'slider' }, 'Onion skin ', onion),
        el('button', { className: 'smdel danger', textContent: 'Delete frame', disabled: selected < 0, onclick: removeSelected }),
        el('button', { textContent: 'Export video', onclick: async (e) => {
          e.target.disabled = true; e.target.textContent = 'Exporting…';
          try { const f = await pc.stop.export(prefs.project, prefs.fps); toast('Exported ' + f.split(/[\\/]/).pop(), { action: el('button', { textContent: 'Show', onclick: () => pc.library.reveal(f) }) }); }
          catch (err) { toast('Export failed: ' + err.message.replace(/^.*Error: /, ''), { error: true }); }
          e.target.disabled = false; e.target.textContent = 'Export video';
        } }),
        el('span', { className: 'sminfo sub' })),
      el('div', { className: 'frames' }));
    renderStrip();
  }

  // Space shoots a frame while this page shows (and no text box has the keyboard).
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || !root?.isConnected || /INPUT|SELECT|TEXTAREA|BUTTON/.test(document.activeElement?.tagName)) return;
    e.preventDefault();
    shoot();
  });

  async function mount(main) {
    root = el('div', { className: 'stopmotion' });
    main.replaceChildren(root);
    await loadFrames();
    render();
  }

  return { mount };
})();
