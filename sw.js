const CACHE_NAME = 'zap-p2p-v25';
const ASSETS = [
    '/',
    '/index.html',
    '/storage.js?v=25',
    '/webrtc.js?v=25',
    '/media.js?v=25',
    '/app.js?v=25',
    '/manifest.json'
];

self.addEventListener('install', (e) => {
    e.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).catch(() => {}));
    self.skipWaiting();
});

self.addEventListener('activate', (e) => {
    e.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
        )
    );
    self.clients.claim();
});

self.addEventListener('fetch', (e) => {
    if (e.request.url.includes('/api/')) return;
    e.respondWith(
        fetch(e.request).catch(() => caches.match(e.request).then(r => r || caches.match('/index.html')))
    );
});
