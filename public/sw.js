// App-shell cache for both Picaphone apps. Bump VERSION to ship updates.
const VERSION = 'picaphone-v4';
const SHELL = [
  './', './style.css', './shared.js',
  './vendor/peerjs.min.js', './vendor/qrcode.js',
  './camera/', './camera/camera.js', './camera/manifest.webmanifest',
  './viewer/', './viewer/viewer.js', './viewer/studio.js', './viewer/manifest.webmanifest',
  './icons/camera.svg', './icons/viewer.svg',
  './icons/camera-192.png', './icons/viewer-192.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Network-first for same-origin GETs (so updates land), falling back to cache offline.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true })),
  );
});
