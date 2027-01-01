// Permite abrir el widget sin conexión. Con conexión siempre se usa la versión más reciente.
const CACHE = 'bolsas-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', event => {
    const { request } = event;
    const url = new URL(request.url);
    const isPage = request.mode === 'navigate' && url.origin === self.location.origin;
    const isFont = url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com';
    if (request.method !== 'GET' || (!isPage && !isFont)) return;

    event.respondWith((async () => {
        const cache = await caches.open(CACHE);
        const cached = await cache.match(request, { ignoreSearch: isPage });
        if (isFont && cached) return cached;
        try {
            const response = await fetch(request);
            if (response.ok || response.type === 'opaque') {
                event.waitUntil(cache.put(isPage ? url.origin + url.pathname : request, response.clone()));
            }
            return response;
        } catch (error) {
            if (cached) return cached;
            throw error;
        }
    })());
});
