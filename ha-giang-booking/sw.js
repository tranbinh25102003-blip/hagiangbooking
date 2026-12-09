/* Hà Giang Booking RC2 / 02A.1 + Web Demo — Offline Service Worker
 * Precaches HTML, CSS tokens, shared JS store & live API bridge so confirmed Arrival Passes
 * reload cleanly when network is completely disconnected (offline: true), while never caching /api/* endpoints.
 */
const CACHE_NAME = 'hgb-02a2-demo-offline-cache-v4';
const PRECACHE_URLS = [
  './',
  './mobile_screens_vi_en.html',
  './landing_page_ha_giang_booking.html',
  './tokens.css',
  './shared/hgb-rc2-store.js',
  './shared/hgb-live-api-bridge.js',
  './MASTER.md'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  // Never intercept or mask live backend /api/* or /release-02a1/* calls
  if (reqUrl.pathname.startsWith('/api/') || reqUrl.pathname.startsWith('/release-02a1')) return;

  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return res;
      })
      .catch(() =>
        caches.match(event.request, { ignoreSearch: true }).then((cached) => {
          if (cached) return cached;
          return caches.match('./mobile_screens_vi_en.html');
        })
      )
  );
});
