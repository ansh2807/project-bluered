// BlueRed phone companion service worker: offline shell + push notifications (including "find my phone").
const SHELL = 'bluered-shell-v1';
const FILES = ['/', '/index.html', '/app.js', '/app.css', '/manifest.webmanifest', '/icon-192.png'];

self.addEventListener('install', (e) => { e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== SHELL).map((k) => caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.pathname.startsWith('/api/') || e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request).then((r) => { const copy = r.clone(); caches.open(SHELL).then((c) => c.put(e.request, copy)); return r; }).catch(() => caches.match(e.request).then((r) => r || caches.match('/index.html'))));
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch { d = { title: 'BlueRed', body: e.data ? e.data.text() : '' }; }
  const opts = {
    body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png', tag: d.tag || undefined,
    data: { url: d.ring ? '/#ring' : d.url || '/' },
    requireInteraction: !!d.ring, renotify: !!d.ring,
    vibrate: d.ring ? [600, 200, 600, 200, 600, 200, 600, 200, 600] : [120],
  };
  e.waitUntil(self.registration.showNotification(d.title || 'BlueRed', opts));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    for (const c of cs) if ('focus' in c) { c.postMessage({ t: 'open', url }); return c.focus(); }
    return self.clients.openWindow(url.startsWith('http') ? url : url);
  }));
});
