// Gör att appen startar utan täckning. Nätet används först, så uppdateringar syns direkt.
// Kartbilder, rutter och sökningar går aldrig via den här cachen.
const CACHE = 'ostkakan-5';
const LEAFLET = 'https://unpkg.com/leaflet@1.9.4/dist/';
const SHELL = ['./', 'style.css', 'app.js', 'geo.js', 'store.js', 'services.js', 'ui.js',
  'manifest.webmanifest', 'icons/mc-180.png', 'icons/mc-192.png', LEAFLET + 'leaflet.js', LEAFLET + 'leaflet.css'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(url => new Request(url, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('ostkakan-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const { request } = e;
  if (request.method !== 'GET') return;
  if (request.url.startsWith(LEAFLET)) {
    e.respondWith(caches.match(request).then(hit => hit ?? fetch(request)));
  } else if (new URL(request.url).origin === location.origin) {
    e.respondWith(networkFirst(request));
  }
});

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(request, { cache: 'no-cache', signal: AbortSignal.timeout(4000) });
    if (res.ok) await cache.put(request, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(request, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}
