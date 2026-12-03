// The studio: every source as a live tile (phones, webcams, stream links and video playlists), one of them big with
// its buttons, and the program (what is on air) mixed on a canvas with transitions. The program goes out to OBS
// through main.js and can be recorded, with the sound mixer's mix (audio.js).
// A plain script loaded before app.js; it uses app.js's el(), toast(), fmtTime(), show(), renderPhones() and phones at call time.
window.Studio = (() => {
  const byId = (id) => document.getElementById(id);
  const W = 1920, H = 1080, FPS = 30;
  const sources = new Map(); // key → { key, kind: 'net'|'rtc'|'cam'|'url'|'files', id, name, video, ... }
  let focusKey = null;       // the source shown big (null: the grid)
  let selKey = null;         // the source Take puts on air
  const air = { key: null, from: null, t0: 0, dur: 600, type: 'fade' };
  let black = 0, blackTo = 0, zoom = 1, zoomTo = 1, watchers = 0;
  let root = null, bigRect = null, transition = 'fade', duration = 600, showMixer = false, clickTimer = 0;

  const program = Object.assign(document.createElement('canvas'), { width: W, height: H });
  const pctx = program.getContext('2d');
  // Videos play in a hidden but rendered box: detached or display:none videos may stop decoding.
  const shelf = document.createElement('div');
  shelf.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;overflow:hidden;pointer-events:none';
  document.addEventListener('DOMContentLoaded', () => document.body.append(shelf));

  // ---------- streams through ffmpeg (phones in network camera mode, stream links), played through MediaSource ----------

  /** A <video> fed with fragmented MP4 chunks. [onAudio] is called once if the stream has sound. */
  function mseVideo(onAudio) {
    const video = Object.assign(document.createElement('video'), { muted: true, autoplay: true, playsInline: true });
    const ms = new MediaSource();
    video.src = URL.createObjectURL(ms);
    let sb = null, head = new Uint8Array(0), dead = false;
    const queue = [];
    const pump = () => {
      if (!sb || sb.updating || ms.readyState !== 'open') return;
      const b = sb.buffered;
      if (b.length) {
        const end = b.end(b.length - 1);
        // Stay at the live edge, and keep only the last few seconds.
        if (video.currentTime < b.start(b.length - 1) || end - video.currentTime > 1.2) video.currentTime = Math.max(b.start(b.length - 1), end - 0.15);
        if (end - b.start(0) > 20) { sb.remove(b.start(0), end - 10); return; }
      }
      if (queue.length) sb.appendBuffer(queue.shift());
      video.play().catch(() => {});
    };
    return {
      video,
      feed(chunk) {
        if (dead) return;
        if (!sb) {
          // The codec string comes from the avcC box in the init segment (version 1, then profile, compatibility, level).
          const all = new Uint8Array(head.length + chunk.length); all.set(head); all.set(chunk, head.length); head = all;
          if (ms.readyState !== 'open') return;
          let i = -1;
          do i = indexOf(head, [0x61, 0x76, 0x63, 0x43], i + 1); while (i >= 0 && head[i + 4] !== 1);
          // "mvex" closes the init segment, after every track, so by then we know whether there is sound.
          if ((i < 0 || head.length < i + 8 || indexOf(head, [0x6d, 0x76, 0x65, 0x78]) < 0) && head.length < 1e6) return;
          const hex = i >= 0 && head.length >= i + 8 ? [...head.slice(i + 5, i + 8)].map((n) => n.toString(16).padStart(2, '0')).join('') : '640033';
          const sound = indexOf(head, [0x6d, 0x70, 0x34, 0x61]) >= 0 ? ', mp4a.40.2' : ''; // "mp4a": AAC
          try { sb = ms.addSourceBuffer(`video/mp4; codecs="avc1.${hex}${sound}"`); } catch {
            try { sb = ms.addSourceBuffer(`video/mp4; codecs="avc1.640033${sound}"`); } catch (e) { console.warn('live picture:', e.message); head = new Uint8Array(0); dead = true; return; }
          }
          if (sound) onAudio?.();
          sb.addEventListener('updateend', pump);
          queue.push(head); head = null;
        } else queue.push(chunk);
        pump();
      },
      close() { URL.revokeObjectURL(video.src); video.removeAttribute('src'); video.load(); },
    };
  }
  function indexOf(a, pat, from = 0) {
    outer: for (let i = from; i <= a.length - pat.length; i++) { for (let j = 0; j < pat.length; j++) if (a[i + j] !== pat[j]) continue outer; return i; }
    return -1;
  }

  pc.on('live:data', ({ key, gen, chunk }) => { const s = sources.get(key); if (s && s.gen === gen) s.player.feed(chunk); });
  pc.on('live:end', ({ key, gen }) => {
    const s = sources.get(key);
    if (!s || s.gen !== gen) return;
    // ffmpeg stopped (the phone dropped or restarted its stream, or a link went quiet): start over in a moment.
    if (s.kind === 'net') { drop(key); setTimeout(() => sync(phones), 2000); } else setTimeout(() => sources.get(key) === s && startStream(s), 3000);
  });
  /** (Re)start ffmpeg for a stream source, with a fresh player. */
  function startStream(s) {
    s.player?.close();
    s.player = mseVideo(() => Mixer.addElement(s.key, s.name, s.player.video));
    s.video?.remove();
    s.video = s.player.video;
    shelf.append(s.video);
    s.gen = 0;
    pc.live.start(s.key, s.url).then((gen) => { s.gen = gen; }, (e) => toast(`${s.name}: ${e.message.replace(/^.*Error: /, '')}`, { error: true }));
  }

  /** Keep a source for every online, signed-in network phone. Called by app.js whenever the phone list changes. */
  function sync(list) {
    const want = new Map(list.filter((p) => p.online && p.hasPassword).map((p) => ['net:' + p.id, p]));
    for (const [key, s] of sources) if (s.kind === 'net' && !want.has(key)) drop(key);
    let changed = false; // redraw only when something shows, so sliders aren't rebuilt under the mouse every scan
    for (const [key, p] of want) {
      const s = sources.get(key);
      if (s) {
        if (s.name !== p.name) { s.name = p.name; changed = true; }
        if (s.rec !== !!p.recording) { s.rec = !!p.recording; if (key === focusKey && !changed) renderBelt(); }
        continue;
      }
      changed = true;
      const src = { key, kind: 'net', id: p.id, name: p.name, state: null };
      sources.set(key, src);
      startStream(src);
    }
    if (changed) render();
  }

  function drop(key) {
    const s = sources.get(key);
    if (!s) return;
    sources.delete(key);
    if (s.player) { pc.live.stop(key); s.player.close(); }
    if (s.kind === 'cam') s.stream?.getTracks().forEach((t) => t.stop());
    if (s.kind === 'files') s.video.pause();
    if (s.take) s.take.stop();
    Mixer.remove(key);
    s.video?.remove();
    if (focusKey === key) focusKey = null;
    if (selKey === key) selKey = null;
    render();
    if (s.kind !== 'net') renderPhones();
  }

  // ---------- phones paired by QR code ("Stream to a viewer"): WebRTC through the public PeerJS server ----------

  const PREFIX = 'phonecam-v1-', ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', CODE_KEY = 'picaphone.studioCode';
  let peer = null, code = localStorage.getItem(CODE_KEY), pairState = '';
  const conns = new Map(); // phone peer id → data connection
  const cameraLink = () => `https://utopick.github.io/picaphone/camera/?code=${code}`;

  function startPeer() {
    if (!code) { code = Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => ALPHABET[n % ALPHABET.length]).join(''); localStorage.setItem(CODE_KEY, code); }
    peer?.destroy();
    pairStatus('Connecting…');
    peer = new Peer(PREFIX + code, { config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }] } });
    peer.on('open', () => pairStatus('Waiting for phones'));
    peer.on('call', (call) => {
      call.answer(); // receive only
      const key = 'rtc:' + call.peer;
      const gone = () => sources.get(key)?.call === call && drop(key);
      call.on('stream', (stream) => {
        if (sources.get(key)?.call === call) return; // a second track on the same call
        drop(key);
        const video = Object.assign(document.createElement('video'), { muted: true, autoplay: true, playsInline: true, srcObject: stream });
        shelf.append(video);
        video.play().catch(() => {});
        const n = [...sources.values()].filter((s) => s.kind === 'rtc').length + 1;
        sources.set(key, { key, kind: 'rtc', id: call.peer, name: `Paired phone ${n}`, video, call, stream, info: {}, mirror: false });
        Mixer.addStream(key, `Paired phone ${n}`, stream);
        byId('pairDialog')?.close();
        render();
        renderPhones();
      });
      call.on('close', gone);
      call.on('error', gone);
      call.peerConnection.addEventListener('connectionstatechange', () => {
        if (['failed', 'disconnected', 'closed'].includes(call.peerConnection.connectionState)) gone();
      });
    });
    peer.on('connection', (c) => {
      if (c.serialization === 'raw') return c.close(); // phone-side recording uploads are the web viewer's
      conns.set(c.peer, c);
      c.on('open', () => c.send({ type: 'quality', width: 1920, height: 1080, fps: 30 }));
      c.on('data', (m) => {
        const s = sources.get('rtc:' + c.peer);
        if (m?.type === 'info' && s) { s.info = m; if (focusKey === s.key) renderBelt(); }
      });
      c.on('close', () => conns.get(c.peer) === c && conns.delete(c.peer));
    });
    peer.on('disconnected', () => { pairStatus('Reconnecting…'); setTimeout(() => peer && !peer.destroyed && peer.reconnect(), 1500); });
    peer.on('error', (e) => {
      if (['unavailable-id', 'network', 'server-error', 'socket-error'].includes(e.type)) { pairStatus('Signaling server unreachable, retrying'); setTimeout(startPeer, 4000); }
    });
  }
  function pairStatus(t) { pairState = t; const e = byId('pairState'); if (e) e.textContent = t; }
  const sendTo = (s, m) => { const c = conns.get(s.id); if (c?.open) c.send(m); };

  /** Show the QR code in a dialog of this window; phones that scan it join the studio. */
  function pair() {
    if (!peer || peer.destroyed) startPeer();
    let d = byId('pairDialog');
    if (!d) {
      d = el('dialog', { id: 'pairDialog' },
        el('h3', { textContent: 'Pair a phone by QR code' }),
        el('p', { textContent: 'On the phone, open Picaphone and tap Scan QR code under Stream to a viewer, or Type code and enter the code below. You can pair several phones with the same code.' }),
        el('div', { id: 'pairQr', className: 'qr' }),
        el('div', { id: 'pairCode', className: 'paircode' }),
        el('p', { id: 'pairState', className: 'sub' }),
        el('menu', {},
          el('button', { textContent: 'New code', onclick: () => { code = null; localStorage.removeItem(CODE_KEY); startPeer(); fillPair(); } }),
          el('button', { className: 'primary', textContent: 'Done', onclick: () => d.close() })));
      document.body.append(d);
    }
    fillPair();
    d.showModal();
  }
  function fillPair() {
    const qr = qrcode(0, 'M'); qr.addData(cameraLink()); qr.make();
    byId('pairQr').innerHTML = qr.createImgTag(6, 8);
    byId('pairCode').textContent = code;
    pairStatus(pairState);
  }
  if (code) setTimeout(startPeer); // phones paired before reconnect by themselves (after app.js has loaded)

  // ---------- other sources: webcams, stream links and video playlists, saved by main.js ----------

  let extras = []; // [{ id, kind: 'cam'|'url'|'files', name, deviceId?, url?, files? }]
  const saveExtras = () => pc.sources.save(extras);

  async function openExtra(x) {
    const key = x.kind + ':' + x.id;
    const s = { key, kind: x.kind, id: x.id, name: x.name, url: x.url, files: x.files, mirror: false, playing: 0 };
    sources.set(key, s);
    if (x.kind === 'cam') {
      try {
        s.stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: x.deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      } catch (e) { sources.delete(key); toast(`${x.name} is not available: ${e.message}`, { error: true }); return; }
      s.video = Object.assign(document.createElement('video'), { muted: true, autoplay: true, playsInline: true, srcObject: s.stream });
      shelf.append(s.video);
      s.video.play().catch(() => {});
    } else if (x.kind === 'url') startStream(s);
    else {
      // A playlist plays its videos one after the other and starts over at the end.
      s.video = Object.assign(document.createElement('video'), { autoplay: true, playsInline: true, src: x.files[0].url });
      s.video.onended = () => { s.playing = (s.playing + 1) % s.files.length; s.video.src = s.files[s.playing].url; s.video.play().catch(() => {}); if (focusKey === key) renderBelt(); };
      shelf.append(s.video);
      Mixer.addElement(key, x.name, s.video);
    }
    render(); renderPhones();
  }
  // After app.js has loaded, since opening a source redraws its sidebar.
  document.addEventListener('DOMContentLoaded', () => pc.sources.list().then((list) => { extras = list; list.forEach(openExtra); }));

  function addExtra(x) {
    x.id = Date.now().toString(36);
    extras.push(x); saveExtras(); openExtra(x);
  }
  function removeExtra(key) {
    extras = extras.filter((x) => x.kind + ':' + x.id !== key); saveExtras(); drop(key);
  }

  /** The "Add a source" dialog: webcams on this computer, a stream link, or video files. */
  async function addSource() {
    let d = byId('sourceDialog');
    if (!d) { d = el('dialog', { id: 'sourceDialog' }); document.body.append(d); }
    // Asking once for a camera gives the cameras their names in the list.
    try { (await navigator.mediaDevices.getUserMedia({ video: true })).getTracks().forEach((t) => t.stop()); } catch { /* no camera, or no permission */ }
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((v) => v.kind === 'videoinput');
    const url = el('input', { placeholder: 'rtsp://…, https://….m3u8, srt://… or any link ffmpeg can open' });
    d.replaceChildren(
      el('h3', { textContent: 'Add a source' }),
      el('p', { textContent: 'Webcams include the ones built into this computer, USB cameras and virtual cameras such as OBS\'s.' }),
      el('div', { className: 'srclist' }, ...(cams.length ? cams.map((c) => el('button', { textContent: '◉ ' + (c.label || 'Camera'), onclick: () => { d.close(); addExtra({ kind: 'cam', name: c.label || 'Webcam', deviceId: c.deviceId }); } }))
        : [el('span', { className: 'sub', textContent: 'No webcams found.' })])),
      el('h4', { textContent: 'A stream link' }),
      el('form', { className: 'row', onsubmit: (e) => { e.preventDefault(); if (!url.value.trim()) return; d.close(); addExtra({ kind: 'url', name: url.value.trim().replace(/^\w+:\/\/(?:[^@/]*@)?/, '').slice(0, 40), url: url.value.trim() }); } },
        url, el('button', { className: 'primary', textContent: 'Add' })),
      el('h4', { textContent: 'Videos' }),
      el('button', { textContent: 'Choose videos…', onclick: async () => {
        const files = await pc.chooseFiles('video');
        if (!files.length) return;
        d.close();
        addExtra({ kind: 'files', name: files.length > 1 ? `${files[0].name} +${files.length - 1}` : files[0].name, files });
      } }),
      el('menu', {}, el('button', { textContent: 'Cancel', onclick: () => d.close() })));
    d.showModal();
  }

  // ---------- capturing a picture ----------

  /** Save the source's current frame, at its full size, to the Pictures gallery. */
  async function capture(s) {
    const v = s.video;
    if (!v?.videoWidth) return toast('There is no picture to capture yet', { error: true });
    const c = Object.assign(document.createElement('canvas'), { width: v.videoWidth, height: v.videoHeight });
    const g = c.getContext('2d');
    if (s.mirror) { g.translate(c.width, 0); g.scale(-1, 1); }
    g.drawImage(v, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
    const file = await pc.pictures.save(s.name, await blob.arrayBuffer());
    toast('Captured ' + file.split(/[\\/]/).pop(), { action: el('button', { textContent: 'Show', onclick: () => pc.pictures.reveal(file) }) });
  }

  // ---------- recording in the window: the program, and sources that aren't network phones ----------

  /** Record a MediaStream to the recordings folder. Returns { stop(), started }. */
  function recordStream(stream, name, onDone) {
    const type = ['video/mp4;codecs=avc1.640028', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
    const mr = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 16e6 });
    const token = pc.take.open(name, type.startsWith('video/webm') ? 'webm' : 'mp4');
    let writes = Promise.resolve();
    mr.ondataavailable = (e) => { writes = writes.then(async () => pc.take.chunk(await token, await e.data.arrayBuffer())); };
    mr.onstop = () => writes.then(async () => {
      const file = await pc.take.close(await token);
      onDone?.();
      toast('Saved ' + file.split(/[\\/]/).pop(), { action: el('button', { textContent: 'Show', onclick: () => pc.library.reveal(file) }) });
    }).catch((e) => toast('Recording failed: ' + e.message, { error: true }));
    mr.start(1000);
    return { stop: () => mr.state !== 'inactive' && mr.stop(), started: Date.now() };
  }
  let programTake = null;
  function toggleProgramRec() {
    if (programTake) { programTake.stop(); programTake = null; }
    else programTake = recordStream(new MediaStream([...program.captureStream(FPS).getVideoTracks(), ...Mixer.stream.getAudioTracks()]), 'Program', () => {});
    renderDock();
  }

  // ---------- drawing ----------

  /** Draw a source's video into [ctx], fitted inside w×h, at a scale around the centre and an x offset. Returns the image rect. */
  function drawVideo(ctx, s, w, h, { alpha = 1, scale = 1, dx = 0 } = {}) {
    const v = s?.video;
    if (!v || !v.videoWidth || alpha <= 0) return null;
    const k = Math.min(w / v.videoWidth, h / v.videoHeight) * scale;
    const iw = v.videoWidth * k, ih = v.videoHeight * k, x = (w - iw) / 2 + dx, y = (h - ih) / 2;
    ctx.save();
    ctx.globalAlpha = alpha;
    if (s.mirror) { ctx.translate(x * 2 + iw, 0); ctx.scale(-1, 1); }
    ctx.drawImage(v, x, y, iw, ih);
    ctx.restore();
    return { x, y, w: iw, h: ih };
  }

  const ease = (t) => t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;

  function drawProgram(now) {
    pctx.fillStyle = '#000'; pctx.fillRect(0, 0, W, H);
    zoom += (zoomTo - zoom) * 0.12;
    const to = sources.get(air.key), from = sources.get(air.from);
    const p = air.from === null ? 1 : Math.min(1, (now - air.t0) / air.dur);
    const e = ease(p);
    const z = { scale: zoom };
    if (p >= 1 || !from || air.type === 'cut') drawVideo(pctx, to, W, H, z);
    else if (air.type === 'fade') { drawVideo(pctx, from, W, H, z); drawVideo(pctx, to, W, H, { ...z, alpha: e }); }
    else if (air.type === 'dip') { if (e < 0.5) drawVideo(pctx, from, W, H, { ...z, alpha: 1 - e * 2 }); else drawVideo(pctx, to, W, H, { ...z, alpha: e * 2 - 1 }); }
    else if (air.type === 'zoom') { drawVideo(pctx, from, W, H, { scale: zoom * (1 + e * 1.5), alpha: 1 - e }); drawVideo(pctx, to, W, H, { scale: zoom * (0.6 + e * 0.4), alpha: e }); }
    else if (air.type === 'slide') { drawVideo(pctx, from, W, H, { ...z, dx: -e * W }); drawVideo(pctx, to, W, H, { ...z, dx: (1 - e) * W }); }
    if (p >= 1) air.from = null;
    // Fade to black runs over the same duration as the transitions.
    black += Math.sign(blackTo - black) * Math.min(Math.abs(blackTo - black), 1000 / FPS / duration);
    if (black > 0) { pctx.fillStyle = `rgba(0,0,0,${black})`; pctx.fillRect(0, 0, W, H); }
  }

  /** Paint a canvas from a source, sizing the canvas to its box on screen. */
  function paint(canvas, s, mirrorOverride) {
    const r = canvas.getBoundingClientRect();
    const w = Math.round(r.width * devicePixelRatio), h = Math.round(r.height * devicePixelRatio);
    if (!w || !h) return null;
    if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
    if (s === 'program') { ctx.drawImage(program, 0, 0, w, h); return null; }
    return drawVideo(ctx, s, w, h);
  }

  let encoding = false;
  setInterval(() => {
    drawProgram(performance.now());
    if (watchers && !encoding) {
      encoding = true;
      program.toBlob(async (b) => { if (b) pc.program.frame(await b.arrayBuffer()); encoding = false; }, 'image/jpeg', 0.85);
    }
    if (!root?.isConnected) return;
    root.querySelectorAll('canvas[data-key]').forEach((c) => {
      const r = paint(c, c.dataset.key === 'program' ? 'program' : sources.get(c.dataset.key));
      if (c.classList.contains('big')) bigRect = r && { ...r, cw: c.width, ch: c.height };
    });
  }, 1000 / FPS);

  pc.on('program:watchers', (n) => { watchers = n; renderDock(); });

  // ---------- taking a source to air ----------

  function take(key = selKey) {
    if (!key || key === air.key) return;
    air.from = air.key; air.key = key; air.t0 = performance.now(); air.type = air.from ? transition : 'cut'; air.dur = duration;
    render();
  }

  // ---------- the page ----------

  function mount(main) {
    root = el('div', { className: 'studio' });
    main.replaceChildren(root);
    render();
  }

  function tile(s) {
    const c = el('canvas', { className: 'feed' });
    c.dataset.key = s.key;
    const t = el('div', { className: 'tile' + (s.key === air.key ? ' onair' : '') + (s.key === selKey ? ' sel' : '') }, c,
      el('span', { className: 'tag', textContent: (s.key === air.key ? '● ON AIR  ' : '') + s.name }));
    // A click waits a moment before opening the camera big, because the redraw would swallow a double-click's second click.
    t.onclick = () => { clearTimeout(clickTimer); clickTimer = setTimeout(() => { selKey = s.key; focusKey = s.key; render(); }, 250); };
    t.ondblclick = () => { clearTimeout(clickTimer); selKey = s.key; take(s.key); };
    t.title = 'Click to see it big, double-click to put it on air';
    return t;
  }

  function render() {
    if (!root?.isConnected) return;
    const list = [...sources.values()];
    const stage = el('div', { className: 'stage' });
    const focused = focusKey && sources.get(focusKey);
    if (!list.length) {
      stage.append(el('div', { className: 'notice' },
        el('h1', { textContent: 'Studio' }),
        el('p', { textContent: 'Every phone you connect shows up here as a live picture. Phones in network camera mode on this Wi-Fi appear by themselves once you sign in to them on the left, and phones using "Stream to a viewer" join by scanning a QR code. Webcams, stream links and videos join with Add a source.' }),
        el('div', { className: 'row' }, el('button', { className: 'primary', textContent: 'Pair a phone by QR code…', onclick: pair }), el('button', { textContent: 'Add a source…', onclick: addSource }))));
    } else if (focused) {
      const big = el('canvas', { className: 'feed big' });
      big.dataset.key = focused.key;
      big.onclick = (e) => focusAt(focused, e);
      const strip = el('div', { className: 'strip' },
        el('button', { className: 'gridbtn', textContent: '▦ All cameras', onclick: () => { focusKey = null; render(); } }),
        ...list.filter((s) => s !== focused).map(tile));
      stage.append(el('div', { className: 'bigwrap' + (focused.key === air.key ? ' onair' : '') }, big,
        el('span', { className: 'tag', textContent: (focused.key === air.key ? '● ON AIR  ' : '') + focused.name })),
      el('div', { id: 'belt', className: 'belt' }), strip);
    } else {
      // A square-ish grid: n columns for n² tiles.
      const n = Math.ceil(Math.sqrt(list.length));
      const grid = el('div', { className: 'tiles' }, ...list.map(tile));
      grid.style.gridTemplateColumns = `repeat(${n}, 1fr)`;
      grid.style.gridTemplateRows = `repeat(${Math.ceil(list.length / n)}, 1fr)`;
      stage.append(grid);
    }
    const mixer = showMixer ? el('div', { className: 'mixer' }) : null;
    root.replaceChildren(...[stage, mixer, el('div', { id: 'dock', className: 'dock' })].filter(Boolean));
    if (mixer) Mixer.mount(mixer);
    if (focused) renderBelt();
    renderDock();
  }

  function renderDock() {
    const d = root?.isConnected && byId('dock');
    if (!d) return;
    const mon = el('canvas', { className: 'feed monitor', title: 'The program: what goes out to OBS and the program recording' });
    mon.dataset.key = 'program';
    const sel = sources.get(selKey);
    const trans = el('div', { className: 'seg' }, ...[['cut', 'Cut'], ['fade', 'Crossfade'], ['dip', 'Dip to black'], ['zoom', 'Zoom'], ['slide', 'Slide']]
      .map(([k, t]) => { const b = el('button', { textContent: t, onclick: () => { transition = k; renderDock(); } }); b.setAttribute('aria-pressed', String(transition === k)); return b; }));
    const dur = el('input', { type: 'range', min: 200, max: 3000, step: 100, value: duration, title: 'Transition and fade length' });
    const durOut = el('output', { textContent: (duration / 1000).toFixed(1) + ' s' });
    dur.oninput = () => { duration = +dur.value; durOut.textContent = (duration / 1000).toFixed(1) + ' s'; };
    const zm = el('input', { type: 'range', min: 1, max: 3, step: 0.05, value: zoomTo, title: 'Punch in on the program' });
    const zmOut = el('output', { textContent: zoomTo.toFixed(2) + '×' });
    zm.oninput = () => { zoomTo = +zm.value; zmOut.textContent = zoomTo.toFixed(2) + '×'; };
    zm.ondblclick = () => { zoomTo = 1; zm.value = 1; zmOut.textContent = '1.00×'; };
    const ftb = el('button', { textContent: blackTo ? 'Fade up' : 'Fade to black', onclick: () => { blackTo = blackTo ? 0 : 1; renderDock(); } });
    ftb.setAttribute('aria-pressed', String(!!blackTo));
    d.replaceChildren(
      el('div', { className: 'monwrap' }, mon, el('span', { className: 'tag', textContent: 'PROGRAM' + (sources.get(air.key) ? ' · ' + sources.get(air.key).name : '') })),
      el('div', { className: 'mix' },
        el('div', { className: 'row' }, trans, el('label', { className: 'slider' }, 'Length', dur, durOut)),
        el('div', { className: 'row' },
          el('button', { className: 'take', textContent: sel ? `Take ${sel.name}` : 'Take', disabled: !sel || selKey === air.key, onclick: () => take() }),
          ftb,
          el('label', { className: 'slider' }, 'Zoom', zm, zmOut)),
        el('div', { className: 'row' },
          el('button', { className: programTake ? 'rec' : '', textContent: programTake ? '■ Stop program recording' : '● Record program', onclick: toggleProgramRec }),
          el('button', { textContent: showMixer ? 'Hide sound mixer' : 'Sound mixer', onclick: () => { showMixer = !showMixer; render(); } }),
          el('button', { textContent: 'Copy OBS link', title: 'Add it in OBS as a Browser Source (1920×1080), then press Start Virtual Camera',
            onclick: async () => { await pc.copy(await pc.program.url()); toast('Copied. In OBS, add a Browser Source with this link at 1920×1080, then press Start Virtual Camera.'); } }),
          el('span', { className: 'sub', textContent: watchers ? `Sending to ${watchers} ${watchers === 1 ? 'viewer' : 'viewers'}` : 'Not sent anywhere yet' }))));
  }

  // ---------- the belt of camera buttons under the big picture ----------

  function btn(icon, label, onclick, pressed) {
    const b = el('button', { className: 'beltbtn', onclick, title: label }, el('span', { className: 'ico', textContent: icon }), el('span', { textContent: label }));
    if (pressed !== undefined) b.setAttribute('aria-pressed', String(!!pressed));
    return b;
  }
  function range(label, min, max, step, value, fmt, oninput) {
    const out = el('output', { textContent: fmt(value) });
    const r = el('input', { type: 'range', min, max, step, value });
    r.oninput = () => { out.textContent = fmt(+r.value); oninput(+r.value); };
    return el('label', { className: 'beltrange' }, label, r, out);
  }

  // Phone settings changes, at most one request in flight; the latest value wins.
  function setter(s) {
    let pending = {}, busy = false;
    return async (changes, redraw = true) => {
      Object.assign(pending, changes);
      if (busy) return;
      busy = true;
      while (Object.keys(pending).length) {
        const sent = pending; pending = {};
        try {
          s.state = JSON.parse((await pc.api(s.id, 'POST', '/api/set', sent)).data);
          // The answer to a lens change still describes the old lens; ask again once the new one is open.
          if ('camera' in sent) { await new Promise((r) => setTimeout(r, 1500)); s.state = JSON.parse((await pc.api(s.id, 'GET', '/api/state')).data); }
        } catch (e) { toast(e.message.replace(/^.*Error: /, ''), { error: true }); }
      }
      busy = false;
      if (redraw && focusKey === s.key) renderBelt();
    };
  }

  async function renderBelt() {
    const belt = byId('belt'), s = sources.get(focusKey);
    if (!belt || !s) return;
    const onAir = s.key === air.key;
    const head = [
      btn(onAir ? '●' : '▶', onAir ? 'On air' : 'Put on air', () => take(s.key), onAir),
    ];
    const snap = btn('◫', 'Capture', () => capture(s));
    // Anything but a network phone is recorded here from its picture (and its sound, if it has some).
    const localRec = () => recBtn(s.take ? recLabel(s) : null, () => {
      if (s.take) { s.take.stop(); s.take = null; } else s.take = recordStream(s.stream || s.video.captureStream(), s.name);
      renderBelt();
    });
    const mirror = btn('⇋', 'Mirror', () => { s.mirror = !s.mirror; renderBelt(); }, s.mirror);
    if (s.kind === 'rtc') {
      const i = s.info || {};
      belt.replaceChildren(...[...head, snap,
        btn('⇄', 'Flip lens', () => sendTo(s, { type: 'flip' })),
        i.torch ? btn('ϟ', 'Torch', () => sendTo(s, { type: 'torch', on: !i.torchOn }), i.torchOn) : null,
        mirror, localRec()].filter(Boolean));
      return;
    }
    if (s.kind !== 'net') {
      const v = s.video;
      belt.replaceChildren(...[...head, snap, mirror,
        s.kind === 'files' ? btn(v.paused ? '▶' : '❚❚', v.paused ? 'Play' : 'Pause', () => { v.paused ? v.play() : v.pause(); renderBelt(); }) : null,
        s.kind === 'files' ? btn('⏮', 'From the start', () => { v.currentTime = 0; }) : null,
        s.kind === 'files' && s.files.length > 1 ? btn('⏭', `Next (${s.playing + 1}/${s.files.length})`, () => v.onended()) : null,
        s.kind === 'url' ? btn('↻', 'Reconnect', () => startStream(s)) : null,
        localRec(),
        btn('×', 'Remove', () => removeExtra(s.key))].filter(Boolean));
      return;
    }
    if (!s.state) {
      belt.replaceChildren(...head, el('span', { className: 'sub', textContent: 'Loading the camera settings…' }));
      try { s.state = JSON.parse((await pc.api(s.id, 'GET', '/api/state')).data); s.set = setter(s); } catch (e) { belt.replaceChildren(...head, el('span', { className: 'sub', textContent: 'The phone did not answer.' })); return; }
      if (focusKey !== s.key) return;
    }
    const { caps, cfg } = s.state, set = s.set;
    const p = phones.find((x) => x.id === s.id);
    const lens = el('select', { title: 'Lens' }, ...caps.cameras.map((c) => el('option', { value: c.id, textContent: c.label, selected: c.id === cfg.camera })));
    lens.onchange = () => set({ camera: lens.value });
    belt.replaceChildren(...[...head, snap,
      el('label', { className: 'beltrange' }, 'Lens', lens),
      caps.zoom && caps.zoom.max > caps.zoom.min ? range('Zoom', caps.zoom.min, caps.zoom.max, 0.05, cfg.zoom ?? 1, (v) => (+v).toFixed(1) + '×', (v) => set({ zoom: v }, false)) : null,
      caps.ev ? range('Exposure', caps.ev.min, caps.ev.max, 1, cfg.ev ?? 0, (v) => (v * caps.ev.step >= 0 ? '+' : '') + (v * caps.ev.step).toFixed(1), (v) => set({ ev: v }, false)) : null,
      btn('⟳', `Rotate ${cfg.rotation || 0}°`, () => set({ rotation: ((cfg.rotation || 0) + 90) % 360 })),
      btn('⇋', 'Mirror', () => set({ mirror: !cfg.mirror }), cfg.mirror),
      caps.torch ? btn('ϟ', 'Torch', () => set({ torch: !cfg.torch }), cfg.torch) : null,
      caps.focus?.length ? btn('◎', 'Focus', () => set({ focusNow: true })) : null,
      caps.aeLock ? btn('☀', 'Lock exposure', () => set({ aeLock: !cfg.aeLock }), cfg.aeLock) : null,
      caps.awbLock ? btn('◐', 'Lock colour', () => set({ awbLock: !cfg.awbLock }), cfg.awbLock) : null,
      recBtn(p?.recording ? recLabel(s) : null, () => (p?.recording ? pc.record.stop(s.id) : pc.record.start(s.id))),
      btn('⚙', 'All settings', () => show({ kind: 'phone', id: s.id }))].filter(Boolean));
  }

  // Click the big picture to focus and meter there (network phones that support a point).
  function focusAt(s, e) {
    if (s.kind !== 'net' || !s.state?.caps.point || !bigRect) return;
    const c = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - c.left) * devicePixelRatio - bigRect.x) / bigRect.w, y = ((e.clientY - c.top) * devicePixelRatio - bigRect.y) / bigRect.h;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    s.set({ pointX: x, pointY: y, ...(s.state.cfg.focusMode === 'auto' ? { focusNow: true } : {}) }, false);
    toast('Focusing there');
  }

  /** Show one phone big. */
  function focus(key) { if (sources.has(key)) { focusKey = selKey = key; render(); } }

  // The belt's record button: its timer ticks in place, without rebuilding the belt.
  function recLabel(s) {
    const r = s.kind !== 'net' ? s.take && (Date.now() - s.take.started) / 1000 : phones.find((p) => p.id === s.id)?.recording?.seconds;
    return r == null ? null : 'Stop ' + fmtTime(r);
  }
  function recBtn(label, onclick) {
    const b = btn(label ? '■' : '●', label || 'Record', onclick);
    b.id = 'beltRec';
    if (label) b.classList.add('rec');
    return b;
  }
  setInterval(() => {
    const s = sources.get(focusKey), b = byId('beltRec'), t = s && recLabel(s);
    if (b && t) b.lastChild.textContent = t;
  }, 1000);

  /** Sources that aren't network phones, for the sidebar. */
  const others = () => [...sources.values()].filter((s) => s.kind !== 'net').map((s) => ({ key: s.key, kind: s.kind, name: s.name }));

  /** The source's <video>, for stop motion. */
  const video = (key) => sources.get(key)?.video;
  const list = () => [...sources.values()].map((s) => ({ key: s.key, name: s.name }));

  return { mount, sync, pair, focus, others, addSource, removeExtra, video, list, capture: (key) => sources.get(key) && capture(sources.get(key)), has: (key) => sources.has(key) };
})();
