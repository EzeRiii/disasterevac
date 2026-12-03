/*
 * Service worker: keeps the app shell available when the network is poor,
 * so the page still opens and can queue an alert. API calls always go to
 * the network (never cached).
 */
const VERSION = 'disasterevac-v1';
const SHELL = ['/', '/styles.css', '/icon.svg', '/manifest.webmanifest',
  '/js/app.js', '/js/renderer.js', '/js/api.js', '/js/store.js', '/js/photo.js', '/js/maps.js'];
const LEAFLET_HOST = 'https://cdnjs.cloudflare.com';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const timeout = (ms) => new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Leaflet library: cache-first (versioned URL never changes).
  if (url.origin === LEAFLET_HOST && url.pathname.includes('/leaflet/')) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok || res.type === 'opaque') { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
      return res;
    })));
    return;
  }

  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  // App shell: network first (fresh code), fall back to cache after 4 s or when offline.
  e.respondWith(
    Promise.race([fetch(req), timeout(4000)])
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('/')))
  );
});
