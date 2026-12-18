/* Scrollib : fonctionne aussi hors ligne (dernière version chargée).
   Réseau d'abord : chaque mise à jour du site ou des cours est prise tout de suite ;
   sans réseau, on sert la copie gardée en cache. */
const CACHE = "scrollib-v10";
const SHELL = ["./", "index.html", "app.css?v=6", "app.js?v=6", "connexion.js?v=2", "config.js?v=1", "manifest.webmanifest",
  "vendor/katex/katex.min.css", "vendor/katex/katex.min.js", "data/courses.json", "icons/icon-192.png?v=2"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const same = url.origin === self.location.origin;
  const font = /fonts\.(googleapis|gstatic)\.com$/.test(url.hostname);
  if (!same && !font) return;               // Firebase et le reste : jamais mis en cache
  e.respondWith(
    fetch(req).then(res => {
      if (res && (res.ok || res.type === "opaque")) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: same && url.pathname.endsWith(".json") ? false : true }).then(r => r || caches.match("index.html")))
  );
});
