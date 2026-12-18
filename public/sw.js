// Caches only the AI model files (from the jsDelivr CDN) so they download once.
// It never touches your images or this site's own pages.
const CACHE = 'pbai-models-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.hostname !== 'cdn.jsdelivr.net') return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(e.request);
    if (hit) return hit;
    const res = await fetch(e.request);
    if (res && res.ok) cache.put(e.request, res.clone());
    return res;
  })());
});
