// Кэш тайлов для сайта: каждый тайл снимков и рельефа качается один раз,
// дальше браузер берёт его из своего хранилища, в том числе при следующих визитах.
const CACHE = 'tiles-v1';

const isTile = (url) =>
  url.hostname === 'server.arcgisonline.com' ||
  (url.hostname === 's3.amazonaws.com' && url.pathname.startsWith('/elevation-tiles-prod/'));

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || !isTile(new URL(e.request.url))) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(e.request.url, { ignoreVary: true });
    if (hit) return hit;
    const res = await fetch(e.request);
    if (res.ok) cache.put(e.request.url, res.clone());
    return res;
  })());
});
