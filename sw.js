/* Service worker: offline app shell + cache-first map tiles */
const SHELL_CACHE = "lbm-shell-v2";
const TILE_CACHE = "lbm-tiles-v1";
const SHELL_FILES = [
  "./",
  "index.html",
  "styles.css",
  "app.js",
  "manifest.json",
  "vendor/leaflet.js",
  "vendor/leaflet.css",
  "vendor/Leaflet.ImageOverlay.Rotated.js",
  "overlay/overlay.json",
  "overlay/survey-map.jpg",
  "vendor/images/layers.png",
  "vendor/images/layers-2x.png",
  "vendor/images/marker-icon.png",
  "vendor/images/marker-icon-2x.png",
  "vendor/images/marker-shadow.png",
  "icons/icon-192.png",
  "icons/icon-512.png",
];

const TILE_HOSTS = ["server.arcgisonline.com", "tile.openstreetmap.org"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL_FILES)));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith("lbm-shell-") && k !== SHELL_CACHE).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);

  // Map tiles: cache-first, add to tile cache on network fetch
  if (TILE_HOSTS.includes(url.hostname)) {
    e.respondWith(
      caches.match(e.request).then(
        (hit) =>
          hit ||
          fetch(e.request).then((res) => {
            if (res.ok) {
              const clone = res.clone();
              caches.open(TILE_CACHE).then((c) => c.put(e.request, clone));
            }
            return res;
          })
      )
    );
    return;
  }

  // App shell: cache-first, network fallback
  if (e.request.method === "GET" && url.origin === self.location.origin) {
    e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request)));
  }
});
