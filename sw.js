/**
 * Offline support. The app's own files are fetched from the network when there
 * is one (so an update arrives at once) and from the cache when there is none.
 * The model files are not handled here: the page keeps them itself (js/engine.js).
 */
const VERSION = 'bird-listener-app-v2';
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'icon.svg',
  'css/style.css',
  'js/app.js',
  'js/config.js',
  'js/cloud.js',
  'js/map.js',
  'js/engine.js',
  'js/session.js',
  'js/recorder.js',
  'js/store.js',
  'js/resample.js',
  'js/post-process.js',
  'js/ort-worker.js',
  'js/audio-worklet.js',
  'vendor/onnxruntime-web/ort.wasm.min.mjs',
  'vendor/onnxruntime-web/ort-wasm-simd-threaded.mjs',
  'vendor/onnxruntime-web/ort-wasm-simd-threaded.wasm',
  'vendor/leaflet/leaflet.js',
  'vendor/leaflet/leaflet.css',
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(VERSION).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('bird-listener-app-') && name !== VERSION) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.includes('/models/')) return;
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    // The runtime never changes under one version: straight from the cache
    if (url.pathname.includes('/vendor/')) {
      const kept = await cache.match(event.request);
      if (kept) return kept;
    }
    try {
      const fresh = await fetch(event.request);
      if (fresh.ok) cache.put(event.request, fresh.clone()).catch(() => {});
      return fresh;
    } catch (err) {
      const kept = await cache.match(event.request, { ignoreSearch: true });
      if (kept) return kept;
      throw err;
    }
  })());
});
