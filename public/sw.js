/* Service worker for the installable «Διαχείριση παραγωγής» app.
   Network only (live Soft1 data must never come from a cache); when offline, page
   navigations get a short Greek notice instead of the browser error page. */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener('fetch', function (e) {
  if (e.request.mode !== 'navigate') return;          // everything else: default network
  e.respondWith(fetch(e.request).catch(function () {
    return new Response(
      '<!doctype html><html lang="el"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Εκτός σύνδεσης</title><body style="font-family:sans-serif;padding:24px;text-align:center">' +
      '<h2 style="color:#ee1c25">Εκτός σύνδεσης</h2><p>Δεν υπάρχει σύνδεση στο δίκτυο. Δοκιμάστε ξανά.</p>' +
      '<button onclick="location.reload()" style="padding:10px 18px">Επανάληψη</button></body></html>',
      { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }));
});

// ── Idle-machine notifications (worker/alerts.js → Web Push) ─────────────────
self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: 'Διαχείριση παραγωγής', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Διαχείριση παραγωγής', {
    body: d.body || '',
    tag: d.tag || undefined,          // same machine → replaces its previous notification
    renotify: !!d.tag,
    icon: '/icons/pm-icon-192.png',
    badge: '/icons/pm-icon-192.png',
    timestamp: d.ts || Date.now(),
    data: { url: d.url || '/production.html#running' }
  }));
});

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var url = (e.notification.data && e.notification.data.url) || '/production.html#running';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (c.url.indexOf('/production.html') >= 0 && 'focus' in c) { c.navigate && c.navigate(url); return c.focus(); }
    }
    return self.clients.openWindow(url);
  }));
});
