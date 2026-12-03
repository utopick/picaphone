import { makeCode, normalizeCode, peerIdFor, signalingOptions, signalingQuery, registerSW, setStatus } from '../shared.js';

import { createStudio } from './studio.js';

registerSW();

const $ = (id) => document.getElementById(id);
const video = $('video'), statusEl = $('status'), pair = $('pair');
const CODE_KEY = 'phonecam.viewerCode';

// URL options (handy for an OBS Browser Source):
//   ?code=ABC123  pin the pairing code   ?q=1080  request 1280x720/1920x1080/…
//   ?clean=1      video only: no header, buttons, stats; audio unmuted so OBS can capture it
const opts = new URLSearchParams(location.search);
const clean = opts.get('clean') === '1';
const pinned = normalizeCode(opts.get('code'));
let code = pinned || localStorage.getItem(CODE_KEY) || makeCode();
localStorage.setItem(CODE_KEY, code);

const QUALITY = { 480: '640x480', 720: '1280x720', 1080: '1920x1080', 2160: '3840x2160', '4k': '3840x2160' };
if (QUALITY[opts.get('q')]) document.getElementById('quality').value = QUALITY[opts.get('q')];
if (opts.get('fps') === '60') document.getElementById('fps').value = '60';
if (clean) {
  document.body.classList.add('clean');
  document.getElementById('video').muted = false;
}

let peer = null, call = null, conn = null, statsTimer = null;
let cameraInfo = {};
const studio = createStudio({ send: (m) => send(m), video, onStatus: (t, k) => setStatus(statusEl, t, k) });

// Inside the desktop app the page comes from picaphone://, which phones and OBS can't open, so links use the public site.
const pageUrl = /^https?:$/.test(location.protocol) ? location.href : 'https://utopick.github.io/picaphone/viewer/';

function viewerObsLink() {
  const u = new URL(pageUrl);
  u.search = `?clean=1&code=${code}&q=${$('quality').value.split('x')[1]}&fps=${$('fps').value}${signalingQuery()}`;
  return u.href;
}

function cameraLink() {
  const url = new URL('../camera/', pageUrl);
  return `${url.href}?code=${code}${signalingQuery()}`;
}

function renderPairing() {
  $('code').textContent = code;
  const qr = qrcode(0, 'M');
  qr.addData(cameraLink());
  qr.make();
  $('qr').innerHTML = qr.createImgTag(6, 0);
  $('pairHint').textContent = 'Keep this page open. The phone will reconnect automatically if the connection drops.';
}

function showPairing(show) {
  pair.hidden = !show;
  for (const id of ['flip', 'quality', 'fps', 'snap', 'pip']) $(id).disabled = show;
  if (show) { $('torch').disabled = true; $('unmute').disabled = true; }
}

function startPeer() {
  if (peer) peer.destroy();
  setStatus(statusEl, 'Connecting to signaling…', 'warn');
  peer = new Peer(peerIdFor(code), signalingOptions());

  peer.on('open', () => setStatus(statusEl, 'Waiting for camera', 'warn'));

  peer.on('call', (incoming) => {
    if (call) call.close();
    call = incoming;
    call.answer(); // receive-only
    call.on('stream', (stream) => {
      video.srcObject = stream;
      video.play().catch(() => {});
      showPairing(false);
      setStatus(statusEl, 'Live', 'ok');
      $('unmute').disabled = stream.getAudioTracks().length === 0;
      startStats();
    });
    call.on('close', onCameraGone);
    call.on('error', onCameraGone);
    // Detect hard drops (phone locked, network change) that never fire 'close'.
    call.peerConnection.addEventListener('connectionstatechange', () => {
      const s = call?.peerConnection?.connectionState;
      if (s === 'failed' || s === 'disconnected' || s === 'closed') onCameraGone();
    });
  });

  peer.on('connection', (c) => {
    if (c.serialization === 'raw') return studio.onFileConnection(c); // recording upload
    if (conn) conn.close();
    conn = c;
    conn.on('data', onControlMessage);
    conn.on('open', () => sendQuality());
    conn.on('close', () => { if (conn === c) conn = null; });
  });

  peer.on('disconnected', () => {
    setStatus(statusEl, 'Signaling lost, reconnecting…', 'warn');
    setTimeout(() => peer && !peer.destroyed && peer.reconnect(), 1500);
  });

  peer.on('error', (err) => {
    console.warn('peer error', err.type, err);
    if (err.type === 'unavailable-id') {
      // Another viewer tab already holds this code (or a stale session); retry shortly.
      setStatus(statusEl, 'Code busy (another viewer open?) – retrying', 'err');
      setTimeout(startPeer, 4000);
    } else if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') {
      setStatus(statusEl, 'Signaling server unreachable – retrying', 'err');
      setTimeout(startPeer, 4000);
    }
  });
}

function onCameraGone() {
  if (!call) return;
  call = null;
  stopStats();
  video.srcObject = null;
  showPairing(true);
  studio.onCameraGone();
  $('settingsBtn').disabled = true;
  setStatus(statusEl, 'Camera disconnected – waiting', 'warn');
}

function onControlMessage(msg) {
  if (msg?.type === 'info') {
    cameraInfo = msg;
    $('torch').disabled = !msg.torch;
    $('torch').setAttribute('aria-pressed', String(!!msg.torchOn));
    $('mirror').setAttribute('aria-pressed', String(msg.facing === 'user'));
    video.style.transform = msg.facing === 'user' ? 'scaleX(-1)' : '';
    studio.onInfo(msg);
  } else if (msg?.type === 'error') {
    studio.onError(msg);
  }
}

const send = (m) => conn?.open && conn.send(m);
function sendQuality() {
  const [w, h] = $('quality').value.split('x').map(Number);
  send({ type: 'quality', width: w, height: h, fps: Number($('fps').value) });
}

$('flip').onclick = () => send({ type: 'flip' });
$('torch').onclick = () => send({ type: 'torch', on: $('torch').getAttribute('aria-pressed') !== 'true' });
$('quality').onchange = sendQuality;
$('fps').onchange = sendQuality;
$('mirror').onclick = () => {
  const on = $('mirror').getAttribute('aria-pressed') !== 'true';
  $('mirror').setAttribute('aria-pressed', String(on));
  video.style.transform = on ? 'scaleX(-1)' : '';
};
$('unmute').onclick = () => {
  video.muted = !video.muted;
  $('unmute').setAttribute('aria-pressed', String(!video.muted));
};
$('full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : $('stage').requestFullscreen());
$('pip').onclick = () => (document.pictureInPictureElement ? document.exitPictureInPicture() : video.requestPictureInPicture()).catch(() => {});
$('snap').onclick = () => {
  if (!video.videoWidth) return;
  const c = document.createElement('canvas');
  c.width = video.videoWidth; c.height = video.videoHeight;
  const ctx = c.getContext('2d');
  if (video.style.transform) { ctx.translate(c.width, 0); ctx.scale(-1, 1); }
  ctx.drawImage(video, 0, 0);
  c.toBlob((b) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(b);
    a.download = `picaphone-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }, 'image/png');
};
$('newCode').onclick = () => {
  code = makeCode();
  localStorage.setItem(CODE_KEY, code);
  renderPairing();
  startPeer();
};
$('copyObs').onclick = async () => {
  try { await navigator.clipboard.writeText(viewerObsLink()); $('copyObs').textContent = 'Copied!'; }
  catch { prompt('OBS Browser Source URL:', viewerObsLink()); }
  setTimeout(() => ($('copyObs').textContent = 'Copy OBS link'), 1500);
};
$('copyLink').onclick = async () => {
  try { await navigator.clipboard.writeText(cameraLink()); $('copyLink').textContent = 'Copied!'; }
  catch { prompt('Camera link:', cameraLink()); }
  setTimeout(() => ($('copyLink').textContent = 'Copy camera link'), 1500);
};

// Small overlay: resolution, fps, bitrate.
let lastBytes = 0, lastTs = 0;
function startStats() {
  stopStats();
  statsTimer = setInterval(async () => {
    const pc = call?.peerConnection;
    if (!pc) return;
    const report = await pc.getStats();
    report.forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'video') {
        const kbps = lastTs ? (8 * (r.bytesReceived - lastBytes)) / (r.timestamp - lastTs) : 0;
        lastBytes = r.bytesReceived; lastTs = r.timestamp;
        $('stats').textContent = `${r.frameWidth || '?'}×${r.frameHeight || '?'} · ${Math.round(r.framesPerSecond || 0)} fps · ${Math.round(kbps)} kbps`;
      }
    });
  }, 1000);
}
function stopStats() { clearInterval(statsTimer); $('stats').textContent = ''; lastBytes = lastTs = 0; }

if (!document.pictureInPictureEnabled) $('pip').hidden = true;

renderPairing();
showPairing(true);
startPeer();
window.__phonecam = { get code() { return code; }, video };
