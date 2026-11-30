const CACHE = "cal-eats-portal-shell-v3";
const fallback = "/business/offline-portal.html";
const embeddedFallback = "/business/embedded/offline-portal.html";
const reconnect = "/business/portal-reconnect.js";
self.addEventListener("install", event => event.waitUntil(caches.open(CACHE)
  .then(cache => cache.addAll([fallback, embeddedFallback, reconnect])).then(() => self.skipWaiting())));
self.addEventListener("activate", event => event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith("cal-eats-portal-shell-") && key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim())));
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/") || url.pathname.startsWith("/assets/") || url.pathname.startsWith("/media/")) return;
  if (url.pathname === reconnect) {
    event.respondWith(caches.open(CACHE).then(cache => cache.match(reconnect)).then(hit => hit || fetch(event.request)));
  } else if (event.request.mode === "navigate") {
    const offline = /^\/business\/embedded(?:\/|$)/.test(url.pathname) ? embeddedFallback : fallback;
    event.respondWith(fetch(event.request).catch(() => caches.open(CACHE).then(cache => cache.match(offline))));
  }
});
