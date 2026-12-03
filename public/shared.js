// Shared helpers for the Picaphone camera + viewer apps.

const ID_PREFIX = 'phonecam-v1-';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L

export function makeCode(len = 6) {
  const a = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(a, (n) => CODE_ALPHABET[n % CODE_ALPHABET.length]).join('');
}

export function normalizeCode(s) {
  return (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export const peerIdFor = (code) => ID_PREFIX + code;

// Signaling server options. Default: the free public PeerJS cloud server.
// Override with URL params (?host=...&port=...&path=...&secure=0/1) which are
// remembered, or reset with ?signal=default.
const SIG_KEY = 'phonecam.signal';
export function signalingOptions() {
  const p = new URLSearchParams(location.search);
  if (p.get('signal') === 'default') localStorage.removeItem(SIG_KEY);
  if (p.has('host')) {
    const o = {
      host: p.get('host'),
      port: Number(p.get('port') || 443),
      path: p.get('path') || '/',
      secure: p.get('secure') !== '0',
    };
    localStorage.setItem(SIG_KEY, JSON.stringify(o));
  }
  const saved = localStorage.getItem(SIG_KEY);
  const base = saved ? JSON.parse(saved) : {};
  return {
    ...base,
    debug: 1,
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' },
      ],
    },
  };
}

// Query-string fragment that carries custom signaling settings to the other device.
export function signalingQuery() {
  const saved = localStorage.getItem(SIG_KEY);
  if (!saved) return '';
  const o = JSON.parse(saved);
  return `&host=${encodeURIComponent(o.host)}&port=${o.port}&path=${encodeURIComponent(o.path)}&secure=${o.secure ? 1 : 0}`;
}

export function registerSW() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('../sw.js', { scope: '../' }).catch((e) => console.warn('SW failed', e));
  }
}

export function setStatus(el, text, kind = '') {
  el.textContent = text;
  el.dataset.kind = kind;
}
