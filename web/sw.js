// Service Worker: hält nur die App-Oberfläche offline vor.
// Live-Daten (WebSocket, /server, /printer) gehen immer direkt an den Drucker.
const CACHE = "monolith-app-v47";
const SHELL = ["./", "index.html", "style.css", "chart.js", "pa_pattern.js", "shaper_math.js", "shaper_setup.js", "calib.js", "meshmap.js", "meshplan.js", "first_layer.js", "printctl.js", "firmware.js", "topmenus.js", "admin.js", "layout.js", "queue.js", "layerview.js", "maintenance.js", "stats.js", "gcode_worker.js", "wizard.js", "core.js", "connection.js", "overview.js", "files.js", "history.js", "spools.js", "cameras.js", "settings.js", "nav.js", "printers.js", "app.js", "manifest.webmanifest", "icons/icon.svg"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) =>
    Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || /^\/(server|printer|machine|access|websocket)/.test(url.pathname)) return;
  // Netzwerk zuerst, damit Updates sofort ankommen; Cache als Rückfall
  // Browser-Zwischenspeicher umgehen (Pi fragt per ETag nach, das ist schnell)
  const net = e.request.mode === "navigate" ? fetch(e.request)
    : fetch(new Request(e.request, { cache: "no-cache" }));
  e.respondWith(
    net
      .then((res) => { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return res; })
      .catch(() => caches.match(e.request))
  );
});
