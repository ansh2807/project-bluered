// BlueRed phone companion service worker: offline shell, share target, push notifications (incl. "find my phone").
const SHELL = 'bluered-shell-v2';
const SHARE = 'bluered-share';
const FILES = ['/', '/index.html', '/app.js', '/app.css', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];
const MAX_SHARE_FILES = 20;
const MAX_SHARE_BYTES = 200 * 1024 * 1024;

self.addEventListener('install', (e) => { e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== SHELL && k !== SHARE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

// Web Share Target: Android's share sheet POSTs here. The SW can't hold the pairing token safely
// in a header-less POST, so it parks the data in Cache Storage and opens the app, which uploads it
// with the token. Nothing is sent anywhere until the paired app picks it up.
async function takeShare(req) {
  try {
    const form = await req.formData();
    const c = await caches.open(SHARE);
    const s = (k) => { const v = form.get(k); return typeof v === 'string' ? v.slice(0, 20000) : ''; };
    const files = [];
    let total = 0;
    for (const f of form.getAll('files')) {
      if (typeof f === 'string' || files.length >= MAX_SHARE_FILES || total + f.size > MAX_SHARE_BYTES) continue;
      total += f.size;
      const key = `/__share/file/${Date.now()}-${files.length}`;
      await c.put(key, new Response(f, { headers: { 'content-type': f.type || 'application/octet-stream' } }));
      files.push({ key, name: f.name, type: f.type, size: f.size });
    }
    await c.put('/__share/meta', new Response(JSON.stringify({ title: s('title'), text: s('text'), url: s('url'), files }), { headers: { 'content-type': 'application/json' } }));
    return Response.redirect('/#shared', 303);
  } catch {
    return Response.redirect('/#share-failed', 303);
  }
}

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== self.location.origin) return;
  if (e.request.method === 'POST' && u.pathname === '/share') { e.respondWith(takeShare(e.request)); return; }
  if (u.pathname.startsWith('/api/') || u.pathname === '/ws' || e.request.method !== 'GET') return;
  // Network first (the PC may have a newer app), cached shell when the PC or Wi-Fi is unreachable.
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) { const copy = r.clone(); caches.open(SHELL).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('/index.html'))));
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch { d = { title: 'BlueRed', body: e.data ? e.data.text() : '' }; }
  const opts = {
    body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png', tag: d.tag || undefined,
    data: { url: d.ring ? '/#ring' : d.url || '/' },
    requireInteraction: !!d.ring || String(d.tag || '').startsWith('act-'), renotify: !!d.ring,
    vibrate: d.ring ? [800, 200, 800, 200, 800, 200, 800, 200, 800, 200, 800] : [120],
  };
  e.waitUntil(self.registration.showNotification(d.title || 'BlueRed', opts));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const raw = (e.notification.data && e.notification.data.url) || '/';
  // Only open our own pages or real web links — never other schemes from a push payload.
  let url = '/';
  try { const x = new URL(raw, self.location.origin); if (x.origin === self.location.origin || x.protocol === 'https:' || x.protocol === 'http:') url = x.href; } catch {}
  const own = url.startsWith(self.location.origin);
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    if (own) for (const c of cs) if ('focus' in c) { c.postMessage({ t: 'open', url }); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
