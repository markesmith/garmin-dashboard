/* Service worker: lets the dashboard install as an app, and shows the last-loaded
   data if you open it with no signal. Always tries the network first, so data is never stale when online. */
const CACHE = "kilom-v2";

const CORE = ["./", "index.html", "style.css", "app.js", "manifest.webmanifest", "icons/k-icon-192.png"];

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE.map((u) => new URL(u, self.registration.scope).href))).catch(() => {}));
});
self.addEventListener("activate", (e) => e.waitUntil(
  caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim())
));

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== location.origin) return;  // map tiles, CDN: browser handles
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          const key = new URL(req.url); key.search = "";          // one cache entry per file, ignoring ?t=/?v=
          caches.open(CACHE).then((c) => c.put(key.href, copy));
        }
        return res;
      })
      .catch(() => {
        const key = new URL(req.url); key.search = "";
        return caches.match(key.href).then((r) => r || (req.mode === "navigate" ? caches.match(new URL("./", self.registration.scope).href) : undefined))
          .then((r) => r || Response.error());
      })
  );
});
