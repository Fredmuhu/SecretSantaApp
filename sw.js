// Service worker for the web/iPad version: makes the app work offline.
// Not used inside the Android app (app.js only registers it in a normal browser).
//
// 20261208-180153 is replaced with a timestamp by tools/build-web.ps1, so every published build
// gets a fresh cache and old files are cleaned up automatically.
const CACHE = 'nini-secret-santa-20261208-180153';

const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './csv.js',
  './native.js',
  './app.js',
  './manifest.webmanifest',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('nini-secret-santa-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Stale-while-revalidate: answer from the cache instantly (works offline), and refresh the
// cached copy in the background when online, so an updated site shows on the next launch.
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  event.respondWith(caches.open(CACHE).then(async cache => {
    const isPage = req.mode === 'navigate';
    const cached = await cache.match(req, { ignoreSearch: true }) ||
      (isPage ? await cache.match('./index.html') : undefined);

    const network = fetch(req).then(res => {
      if (res && res.ok) cache.put(isPage ? './index.html' : req, res.clone());
      return res;
    }).catch(() => undefined);

    if (cached) {
      event.waitUntil(network);
      return cached;
    }
    const res = await network;
    return res || new Response('Offline and not cached yet', { status: 503, statusText: 'Offline' });
  }));
});
