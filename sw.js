/* Speed HUD service worker — offline app shell.
   Cache-first: repeat opens par app ka code network se download nahi hota
   (zero data for the shell). Cloudflare speed-test requests cross-origin hain,
   isliye woh kabhi intercept nahi hote — hamesha seedha network par jate hain. */
var CACHE = "speed-hud-v4";
var SHELL = [
  "./",
  "./index.html",
  "./styles.css?v=3",
  "./app.js?v=3",
  "./manifest.webmanifest"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE)
      .then(function (cache) {
        return cache.addAll(SHELL.map(function (url) {
          return new Request(url, { cache: "reload" });
        }));
      })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (keys) {
        return Promise.all(keys.filter(function (k) {
          return k.indexOf("speed-hud-") === 0 && k !== CACHE;
        }).map(function (k) { return caches.delete(k); }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;

  var url;
  try { url = new URL(req.url); } catch (e) { return; }
  // Speed-test / any cross-origin request: never intercepted.
  if (url.origin !== self.location.origin) return;

  // Navigations: cached app shell (offline bhi chalta hai, zero network data).
  if (req.mode === "navigate") {
    event.respondWith(
      caches.match("./index.html").then(function (hit) {
        return hit || fetch(req);
      })
    );
    return;
  }

  // Same-origin assets (css/js/manifest/icons): cache first.
  // Icons sirf tab download hote hain jab browser maange (install ke waqt).
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put(req, copy); });
        }
        return res;
      });
    })
  );
});
