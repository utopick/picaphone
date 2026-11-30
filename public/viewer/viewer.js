import { makeCode, peerIdFor, signalingOptions, signalingQuery, registerSW, setStatus } from '../shared.js';

registerSW();

const $ = (id) => document.getElementById(id);
const video = $('video'), statusEl = $('status'), pair = $('pair');
const CODE_KEY = 'phonecam.viewerCode';

let code = localStorage.getItem(CODE_KEY) || makeCode();
localStorage.setItem(CODE_KEY, code);

let peer = null, call = null, conn = null, statsTimer = null;
let cameraInfo = {};

function cameraLink() {
  const url = new URL('../camera/', location.href);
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
  for (const id of ['flip', 'quality', 'snap', 'pip']) $(id).disabled = show;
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
  setStatus(statusEl, 'Camera disconnected – waiting', 'warn');
}

function onControlMessage(msg) {
  if (msg?.type === 'info') {
    cameraInfo = msg;
    $('torch').disabled = !msg.torch;
    $('torch').setAttribute('aria-pressed', String(!!msg.torchOn));
    $('mirror').setAttribute('aria-pressed', String(msg.facing === 'user'));
    video.style.transform = msg.facing === 'user' ? 'scaleX(-1)' : '';
  }
}

const send = (m) => conn?.open && conn.send(m);
function sendQuality() {
  const [w, h] = $('quality').value.split('x').map(Number);
  send({ type: 'quality', width: w, height: h });
}

$('flip').onclick = () => send({ type: 'flip' });
$('torch').onclick = () => send({ type: 'torch', on: $('torch').getAttribute('aria-pressed') !== 'true' });
$('quality').onchange = sendQuality;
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
    a.download = `phonecam-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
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
