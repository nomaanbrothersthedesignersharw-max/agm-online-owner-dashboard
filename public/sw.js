const CACHE_NAME = "agm-owner-dashboard-v60";
const SHELL_ASSETS = ["/", "/manifest.json", "/vendor/chart.umd.min.js"];

self.addEventListener("install", (event) => {
    event.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(SHELL_ASSETS)).catch(() => {}));
    self.skipWaiting();
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
    );
    self.clients.claim();
});

self.addEventListener("fetch", (event) => {
    if (event.request.url.includes("/api/")) return; // Always live network for APIs
    event.respondWith(
        fetch(event.request).catch(() => caches.match(event.request))
    );
});
