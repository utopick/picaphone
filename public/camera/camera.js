import { normalizeCode, peerIdFor, signalingOptions, registerSW, setStatus } from '../shared.js';

registerSW();

const $ = (id) => document.getElementById(id);
const preview = $('preview'), statusEl = $('status'), setup = $('setup');
const CODE_KEY = 'phonecam.cameraCode';

const params = new URLSearchParams(location.search);
$('codeInput').value = normalizeCode(params.get('code')) || localStorage.getItem(CODE_KEY) || '';

let stream = null, peer = null, call = null, conn = null;
let facing = 'environment';
let quality = { width: 1280, height: 720 };
let torchOn = false;
let running = false, retryTimer = null, wakeLock = null;
let viewerId = null;

// ---------- camera ----------
async function openCamera() {
  const wantAudio = $('withAudio').checked;
  const next = await navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: { ideal: facing },
      width: { ideal: quality.width },
      height: { ideal: quality.height },
      frameRate: { ideal: 30 },
    },
    audio: wantAudio ? { echoCancellation: true, noiseSuppression: true } : false,
  });
  const old = stream;
  stream = next;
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
  sendInfo();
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

// ---------- connection ----------
function sendInfo() {
  if (!conn?.open) return;
  const s = videoTrack()?.getSettings?.() || {};
  conn.send({ type: 'info', facing, torch: torchSupported(), torchOn, width: s.width, height: s.height });
}

function onControl(msg) {
  if (!msg) return;
  if (msg.type === 'flip') flip();
  else if (msg.type === 'torch') setTorch(!!msg.on);
  else if (msg.type === 'quality') {
    quality = { width: msg.width, height: msg.height };
    videoTrack()?.applyConstraints({ width: { ideal: msg.width }, height: { ideal: msg.height } })
      .then(sendInfo).catch(() => openCamera());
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

  call?.close(); conn?.close();
  conn = peer.connect(viewerId, { reliable: true });
  conn.on('open', sendInfo);
  conn.on('data', onControl);

  call = peer.call(viewerId, stream);
  const thisCall = call;
  const pc = call.peerConnection;
  pc.addEventListener('connectionstatechange', () => {
    if (call !== thisCall) return;
    const s = pc.connectionState;
    if (s === 'connected') { setStatus(statusEl, 'Streaming', 'ok'); setup.hidden = true; }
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
  call?.close(); conn?.close(); peer?.destroy();
  call = conn = peer = null;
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
$('flip').onclick = flip;
$('torch').onclick = () => setTorch(!torchOn);
$('dim').onclick = () => {
  const on = $('dim').getAttribute('aria-pressed') !== 'true';
  $('dim').setAttribute('aria-pressed', String(on));
  document.body.style.filter = on ? 'brightness(0.08)' : '';
};
$('codeInput').addEventListener('keydown', (e) => e.key === 'Enter' && start());

window.__phonecam = { start, stop };
