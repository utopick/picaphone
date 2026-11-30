import { normalizeCode, peerIdFor, signalingOptions, registerSW, setStatus } from '../shared.js';

registerSW();

const $ = (id) => document.getElementById(id);
const preview = $('preview'), statusEl = $('status'), setup = $('setup');
const CODE_KEY = 'phonecam.cameraCode';

const params = new URLSearchParams(location.search);
$('codeInput').value = normalizeCode(params.get('code')) || localStorage.getItem(CODE_KEY) || '';

let stream = null, peer = null, call = null, conn = null;
let facing = 'environment';
let deviceId = null; // a specific lens picked from the host; null = use `facing`
let quality = { width: 1920, height: 1080, fps: 30, bitrate: 0 };
let torchOn = false;
let running = false, retryTimer = null, wakeLock = null;
let viewerId = null;

// Default encoder ceiling per resolution (bits/s). WebRTC's own default is ~2.5 Mbps,
// which throws away most of what a good phone sensor captures.
function defaultBitrate(h) {
  return h >= 2160 ? 35e6 : h >= 1080 ? 14e6 : h >= 720 ? 7e6 : 2.5e6;
}

// Image controls the host may set. Anything the phone's browser reports in
// track.getCapabilities() under these names is offered to the host.
const PRO_KEYS = [
  'exposureMode', 'exposureTime', 'iso', 'exposureCompensation',
  'whiteBalanceMode', 'colorTemperature', 'focusMode', 'focusDistance',
  'zoom', 'brightness', 'contrast', 'saturation', 'sharpness', 'torch',
];

// ---------- camera ----------
async function openCamera() {
  const wantAudio = $('withAudio').checked;
  const video = {
    width: { ideal: quality.width },
    height: { ideal: quality.height },
    frameRate: { ideal: quality.fps },
    zoom: true, // Chrome only exposes zoom when asked for it up front
  };
  if (deviceId) video.deviceId = { exact: deviceId };
  else video.facingMode = { ideal: facing };
  const next = await navigator.mediaDevices.getUserMedia({
    video,
    audio: wantAudio ? { echoCancellation: true, noiseSuppression: true } : false,
  });
  const old = stream;
  stream = next;
  // Favour sharpness over smoothness when bandwidth dips.
  const vt = stream.getVideoTracks()[0];
  if (vt && 'contentHint' in vt) vt.contentHint = 'detail';
  const s = vt.getSettings();
  if (s.facingMode) facing = s.facingMode;
  preview.srcObject = stream;
  preview.style.transform = facing === 'user' ? 'scaleX(-1)' : '';
  torchOn = false;

  // Hot-swap tracks into a live call instead of renegotiating.
  const pc = call?.peerConnection;
  if (pc) {
    for (const sender of pc.getSenders()) {
      const t = stream.getTracks().find((tr) => tr.kind === sender.track?.kind);
      if (t) await sender.replaceTrack(t);
    }
  }
  old?.getTracks().forEach((t) => t.stop());
  updateTorchButton();
  applyEncoding();
  sendInfo();
}

async function applyEncoding() {
  const sender = call?.peerConnection?.getSenders().find((x) => x.track?.kind === 'video');
  if (!sender) return;
  const p = sender.getParameters();
  if (!p.encodings?.length) return; // not negotiated yet; called again on 'connected'
  p.encodings[0].maxBitrate = quality.bitrate || defaultBitrate(quality.height);
  p.encodings[0].maxFramerate = quality.fps;
  p.degradationPreference = 'maintain-resolution';
  try { await sender.setParameters(p); } catch (e) { console.warn('setParameters', e); }
}

function videoTrack() { return stream?.getVideoTracks()[0]; }
function torchSupported() {
  const caps = videoTrack()?.getCapabilities?.() || {};
  return !!caps.torch;
}
function updateTorchButton() {
  $('torch').disabled = !torchSupported();
  $('torch').setAttribute('aria-pressed', String(torchOn));
}
async function setTorch(on) {
  try {
    await videoTrack().applyConstraints({ advanced: [{ torch: on }] });
    torchOn = on;
  } catch (e) { console.warn('torch failed', e); }
  updateTorchButton();
  sendInfo();
}

// Apply host-chosen image settings. Try them together first; if the browser
// rejects the set, apply one at a time so one bad value doesn't block the rest.
async function applyPro(c) {
  const t = videoTrack();
  if (!t) return;
  const errors = [];
  try {
    await t.applyConstraints({ advanced: [c] });
  } catch {
    for (const [k, v] of Object.entries(c)) {
      try { await t.applyConstraints({ advanced: [{ [k]: v }] }); } catch (e) { errors.push(`${k}: ${e.message || e.name}`); }
    }
  }
  if ('torch' in c) { torchOn = !!c.torch; updateTorchButton(); }
  if (errors.length) send({ type: 'error', message: `Phone rejected ${errors.join(', ')}` });
  sendInfo();
}

// ---------- recording on the phone, streamed live to the host ----------
// WebM first: Chrome streams WebM out every second, while its MP4 muxer holds the
// whole file until stop (which would pile up in the phone's memory).
const REC_MIMES = [
  'video/webm;codecs=h264', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm',
  'video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1', 'video/mp4',
];
const recMimes = () => (window.MediaRecorder ? REC_MIMES.filter((m) => MediaRecorder.isTypeSupported(m)) : []);
let recorder = null, fileConn = null, recStarted = 0;
let sendChain = Promise.resolve();
const CHUNK = 64 * 1024, HIGH_WATER = 8 * 1024 * 1024;

function waitOpen(c, ms = 10000) {
  return new Promise((res, rej) => {
    if (c.open) return res();
    const t = setTimeout(() => rej(new Error('file channel timeout')), ms);
    c.on('open', () => { clearTimeout(t); res(); });
    c.on('error', (e) => { clearTimeout(t); rej(e); });
  });
}

// Ordered, back-pressured sender on the raw data channel.
function enqueue(item) {
  sendChain = sendChain.then(async () => {
    const dc = fileConn?.dataChannel;
    if (!dc || dc.readyState !== 'open') return;
    const waitDrain = () => new Promise((r) => {
      if (dc.bufferedAmount < HIGH_WATER) return r();
      dc.bufferedAmountLowThreshold = HIGH_WATER / 2;
      dc.addEventListener('bufferedamountlow', r, { once: true });
    });
    if (typeof item === 'string') { await waitDrain(); dc.send(item); return; }
    const buf = await item.arrayBuffer();
    for (let off = 0; off < buf.byteLength; off += CHUNK) {
      await waitDrain();
      dc.send(buf.slice(off, off + CHUNK));
    }
  }).catch((e) => console.warn('file send', e));
}

async function recStart(msg) {
  if (recorder) return;
  const mimes = recMimes();
  if (!mimes.length) return send({ type: 'error', message: 'This browser cannot record video' });
  const mime = mimes.includes(msg.mime) ? msg.mime : mimes[0];
  try {
    fileConn?.close();
    fileConn = peer.connect(viewerId, { reliable: true, serialization: 'raw', label: 'files' });
    await waitOpen(fileConn);
    recorder = new MediaRecorder(stream, {
      mimeType: mime,
      videoBitsPerSecond: msg.bitrate || 40e6,
      audioBitsPerSecond: 160000,
    });
  } catch (e) {
    recorder = null;
    return send({ type: 'error', message: `Could not start recording: ${e.message || e}` });
  }
  const id = Date.now();
  enqueue(JSON.stringify({ type: 'begin', id, mime }));
  recorder.ondataavailable = (e) => e.data.size && enqueue(e.data);
  recorder.onstop = () => {
    enqueue(JSON.stringify({ type: 'end', id }));
    recorder = null;
    setStatus(statusEl, 'Streaming', 'ok');
    sendInfo();
  };
  recorder.onerror = (e) => send({ type: 'error', message: `Recorder error: ${e.error?.message || e}` });
  recorder.start(1000);
  recStarted = Date.now();
  setStatus(statusEl, '● Recording', 'err');
  sendInfo();
}

function recStop() { if (recorder?.state === 'recording') recorder.stop(); }

// ---------- connection ----------
const send = (m) => conn?.open && conn.send(m);

async function sendInfo() {
  if (!conn?.open) return;
  const t = videoTrack();
  const s = t?.getSettings?.() || {};
  const allCaps = t?.getCapabilities?.() || {};
  const caps = {}, settings = {};
  for (const k of PRO_KEYS) {
    if (k in allCaps) caps[k] = allCaps[k];
    if (k in s) settings[k] = s[k];
  }
  let devices = [];
  try {
    devices = (await navigator.mediaDevices.enumerateDevices())
      .filter((d) => d.kind === 'videoinput')
      .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Camera ${i + 1}` }));
  } catch { /* ignore */ }
  conn.send({
    type: 'info',
    facing, torch: torchSupported(), torchOn,
    width: s.width, height: s.height, fps: s.frameRate,
    bitrate: quality.bitrate || defaultBitrate(quality.height),
    deviceId: s.deviceId, devices, caps, settings,
    recMimes: recMimes(), recording: !!recorder, recStarted: recorder ? recStarted : 0,
  });
}

function onControl(msg) {
  if (!msg) return;
  const busy = () => recorder && send({ type: 'error', message: 'Stop recording before switching cameras' });
  if (msg.type === 'flip') { if (!busy()) flip(); }
  else if (msg.type === 'device') {
    if (busy()) return;
    deviceId = msg.deviceId || null;
    openCamera().catch((e) => send({ type: 'error', message: `Could not open that camera: ${e.name}` }));
  }
  else if (msg.type === 'torch') setTorch(!!msg.on);
  else if (msg.type === 'set') applyPro(msg.constraints || {});
  else if (msg.type === 'rec-start') recStart(msg);
  else if (msg.type === 'rec-stop') recStop();
  else if (msg.type === 'quality') {
    quality = { width: msg.width, height: msg.height, fps: msg.fps || 30, bitrate: msg.bitrate || 0 };
    videoTrack()?.applyConstraints({ width: { ideal: quality.width }, height: { ideal: quality.height }, frameRate: { ideal: quality.fps } })
      .then(() => { applyEncoding(); sendInfo(); })
      .catch(() => { if (!recorder) openCamera(); });
  }
}

function scheduleRetry(why) {
  if (!running) return;
  setStatus(statusEl, `${why} – retrying…`, 'warn');
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connectToViewer, 3000);
}

function connectToViewer() {
  if (!running || !peer || peer.destroyed) return;
  if (peer.disconnected) { peer.reconnect(); return; }
  setStatus(statusEl, 'Calling viewer…', 'warn');

  recStop();
  call?.close(); conn?.close();
  // JSON so non-browser receivers (the desktop bridge) can read control messages.
  conn = peer.connect(viewerId, { reliable: true, serialization: 'json', label: 'control' });
  conn.on('open', sendInfo);
  conn.on('data', onControl);

  call = peer.call(viewerId, stream);
  const thisCall = call;
  const pc = call.peerConnection;
  pc.addEventListener('connectionstatechange', () => {
    if (call !== thisCall) return;
    const s = pc.connectionState;
    if (s === 'connected') { setStatus(statusEl, 'Streaming', 'ok'); setup.hidden = true; applyEncoding(); }
    else if (s === 'failed' || s === 'disconnected' || s === 'closed') scheduleRetry('Connection lost');
  });
  call.on('close', () => call === thisCall && scheduleRetry('Viewer closed'));
}

async function start() {
  const code = normalizeCode($('codeInput').value);
  if (code.length < 4) { $('setupHint').textContent = 'Enter the code from the viewer.'; return; }
  localStorage.setItem(CODE_KEY, code);
  viewerId = peerIdFor(code);
  $('setupHint').textContent = '';
  $('start').disabled = true;

  try {
    await openCamera();
  } catch (e) {
    $('start').disabled = false;
    $('setupHint').textContent = `Camera unavailable: ${e.name}. Check permissions (and that the page is on HTTPS).`;
    return;
  }

  running = true;
  requestWakeLock();
  peer?.destroy();
  setStatus(statusEl, 'Connecting to signaling…', 'warn');
  peer = new Peer(signalingOptions());
  peer.on('open', connectToViewer);
  peer.on('disconnected', () => scheduleRetry('Signaling lost'));
  peer.on('error', (err) => {
    console.warn('peer error', err.type, err);
    if (err.type === 'peer-unavailable') scheduleRetry('Viewer not found (is it open?)');
    else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) scheduleRetry('Signaling unreachable');
  });
  $('start').disabled = false;
  setup.hidden = true;
}

function stop() {
  running = false;
  clearTimeout(retryTimer);
  recStop();
  call?.close(); conn?.close(); fileConn?.close(); peer?.destroy();
  call = conn = fileConn = peer = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  preview.srcObject = null;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  setup.hidden = false;
  setStatus(statusEl, 'Stopped');
}

async function flip() {
  facing = facing === 'environment' ? 'user' : 'environment';
  deviceId = null;
  if (stream) { try { await openCamera(); } catch (e) { console.warn(e); } }
}

// Keep the screen on while streaming (the stream dies if the phone locks).
async function requestWakeLock() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* unsupported */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && running) {
    requestWakeLock();
    // Mobile browsers may kill the camera track while backgrounded.
    if (videoTrack()?.readyState !== 'live') openCamera().catch(() => {});
  }
});

$('start').onclick = start;
$('stop').onclick = stop;
$('flip').onclick = () => !recorder && flip();
$('torch').onclick = () => setTorch(!torchOn);
$('dim').onclick = () => {
  const on = $('dim').getAttribute('aria-pressed') !== 'true';
  $('dim').setAttribute('aria-pressed', String(on));
  document.body.style.filter = on ? 'brightness(0.08)' : '';
};
$('codeInput').addEventListener('keydown', (e) => e.key === 'Enter' && start());

window.__phonecam = { start, stop, get pc() { return call?.peerConnection; } };
