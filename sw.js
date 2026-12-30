'use strict';

var CACHE = 'liftlog-v23';
// Precache URLs must match how index.html requests them (incl. ?v=) — cache
// matching is exact-URL. Paths are relative to this file, so they resolve to
// /liftlog/… in production and to / on a local dev server.
var ASSETS = [
  './',
  'index.html',
  'styles.css?v=23',
  'db.js?v=23',
  'app.js?v=23',
  'coach.js?v=23',
  'sync.js?v=23',
  'auth.js?v=23',
  'manifest.json?v=23',
  'icon.svg?v=23',
  'hero.css?v=23',
  'hero.js?v=23',
  'hero/bodyMap.json?v=23',
  'hero/holo-body.jpg?v=23'
];
var SHELL = new URL('index.html', self.location).href;

// How long a page load waits for the network before showing the cached app.
// Weak gym signal often means a connection that neither answers nor fails;
// without this, launch would hang until the browser gave up.
var NAV_TIMEOUT_MS = 2500;

self.addEventListener('install', function(e) {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(function(c) { return c.addAll(ASSETS); }).catch(function() {}));
});

self.addEventListener('activate', function(e) {
  // Other apps share this web address: only ever clear LiftLog's own old caches.
  e.waitUntil(
    caches.keys().then(function(keys) {
      return Promise.all(keys.filter(function(k) { return k.indexOf('liftlog-') === 0 && k !== CACHE; }).map(function(k) { return caches.delete(k); }));
    }).then(function() { return self.clients.claim(); })
  );
});

// What's worth keeping: our own successful responses, plus the supabase-js CDN
// script (an opaque no-cors response — ok is always false for those). Never
// error responses.
function cacheable(request, response) {
  var url = new URL(request.url);
  if (url.origin === self.location.origin) return response.ok;
  return response.ok || response.type === 'opaque';
}

function fetchAndCache(request) {
  return fetch(request).then(function(response) {
    if (cacheable(request, response)) {
      var clone = response.clone();
      caches.open(CACHE).then(function(c) { return c.put(request, clone); }).catch(function() {});
    }
    return response;
  });
}

// Page loads: network with a time limit. If the network answers in time, use it
// (so new versions arrive); otherwise show the cached app now and let the network
// response, if it ever comes, refresh the cache for next launch.
function navigate(request) {
  var net = fetchAndCache(request);
  var cached = function() {
    return caches.match(request, { ignoreSearch: true }).then(function(hit) { return hit || caches.match(SHELL); });
  };
  var timeout = new Promise(function(resolve) {
    setTimeout(function() { cached().then(function(hit) { if (hit) resolve(hit); }); }, NAV_TIMEOUT_MS);
  });
  return Promise.race([
    net.catch(function() { return cached().then(function(hit) { return hit || Response.error(); }); }),
    timeout
  ]);
}

// Versioned files (?v=N) never change under the same URL — a new release bumps N —
// so the cached copy is always right: serve it instantly, fetch only on a miss.
function cacheFirst(request) {
  return caches.match(request).then(function(hit) { return hit || fetchAndCache(request); });
}

// Everything else (e.g. the supabase-js CDN script): cached copy instantly,
// refreshed in the background for next time.
function staleWhileRevalidate(request) {
  return caches.match(request).then(function(hit) {
    var net = fetchAndCache(request).catch(function() { return hit; });
    return hit || net;
  });
}

self.addEventListener('fetch', function(e) {
  if (e.request.method !== 'GET') return;
  var url = new URL(e.request.url);
  // Supabase API/auth: always live, never cached — let the browser handle it.
  if (url.hostname.endsWith('.supabase.co')) return;
  if (e.request.mode === 'navigate') { e.respondWith(navigate(e.request)); return; }
  if (url.origin === self.location.origin && url.searchParams.has('v')) { e.respondWith(cacheFirst(e.request)); return; }
  e.respondWith(staleWhileRevalidate(e.request));
});
