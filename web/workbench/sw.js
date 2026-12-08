/* Workbench: funziona anche senza internet (dopo il primo accesso). */
var CACHE = 'workbench-v1';
var FILES = ['./', 'index.html', 'wb.css', 'wb.js', '../config.js', 'manifest.webmanifest', 'img/logo.svg', 'img/icon-192.png', 'img/icon-512.png'];
self.addEventListener('install', function (e) { e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(FILES); }).then(function () { return self.skipWaiting(); })); });
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (k) { return Promise.all(k.filter(function (x) { return x.indexOf('workbench-') === 0 && x !== CACHE; }).map(function (x) { return caches.delete(x); })); }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  var req = e.request; if (req.method !== 'GET') return;
  var url = new URL(req.url);
  var esterno = url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com' || (url.hostname === 'www.gstatic.com' && url.pathname.indexOf('/firebasejs/') === 0);
  if (esterno) {
    e.respondWith(caches.open(CACHE).then(function (c) { return c.match(req).then(function (hit) { var net = fetch(req).then(function (r) { if (r.ok || r.type === 'opaque') c.put(req, r.clone()); return r; }); return hit || net; }); }));
    return;
  }
  if (url.origin !== location.origin) return;
  // prima la rete (così gli aggiornamenti arrivano subito), senza rete la copia salvata
  e.respondWith(fetch(req).then(function (r) { if (r.ok) { var cp = r.clone(); caches.open(CACHE).then(function (c) { c.put(req, cp); }); } return r; }).catch(function () { return caches.match(req, { ignoreSearch: true }); }));
});
