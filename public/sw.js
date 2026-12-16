// IronLog service worker.
// - Never caches Supabase or /api responses: those are private, per-user data and the
//   app keeps its own offline copy in localStorage (cleared on sign-out).
// - Hashed build assets (/assets/*) are immutable: cache-first.
// - The app shell (navigations, index.html) is network-first with a cached fallback so
//   new deploys show up immediately but the app still opens offline.
const CACHE = 'ironlog-v11';
// The exercise viewer's model files (about 9 MB, public, identical for every user) get their own cache so the 3D
// demos open instantly after the first load and work offline. Bump VIEWER_CACHE whenever files under
// public/exercise-viewer/g or /vendor change.
const VIEWER_CACHE = 'ironlog-viewer-v44';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/index.html', '/manifest.json', '/icons/icon-192.png', '/apple-touch-icon.png'])).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== VIEWER_CACHE).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener('message', (e) => {
  if (e.data === 'clear-caches') {
    e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VIEWER_CACHE).map((k) => caches.delete(k)))));
  }
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Supabase, fonts, CDNs: straight to network
  if (url.pathname.startsWith('/api/')) return;
  // The embedded exercise viewer is its own static page (iframe navigation): never treat it as the app shell.
  // Its page is always fetched from the network; only the big static model/library files are cached.
  if (url.pathname.startsWith('/exercise-viewer/g/') || url.pathname.startsWith('/exercise-viewer/vendor/')) {
    e.respondWith(
      caches.open(VIEWER_CACHE).then((c) => c.match(req).then((hit) => hit || fetch(req, { cache: 'reload' }).then((res) => {
        if (res.ok) c.put(req, res.clone());
        return res;
      })))
    );
    return;
  }
  if (url.pathname.startsWith('/exercise-viewer/')) {
    e.respondWith(
      fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VIEWER_CACHE).then((c) => c.put(url.origin + url.pathname, copy)); }
        return res;
      }).catch(() => caches.open(VIEWER_CACHE).then((c) => c.match(url.origin + url.pathname)).then((hit) => hit || Response.error()))
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    e.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
        return res;
      }))
    );
    return;
  }

  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    e.respondWith(
      fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put('/index.html', copy)); }
        return res;
      }).catch(() => caches.match('/index.html').then((hit) => hit || caches.match('/')))
    );
  }
});

// Push reminders (sent by the push-reminders edge function). iOS requires every push to show a notification,
// so we always call showNotification, falling back to generic text if the payload is missing or unreadable.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = {}; }
  e.waitUntil(self.registration.showNotification(d.title || 'IronLog', {
    body: d.body || '',
    tag: d.tag || 'ironlog',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: d.url || '/' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ('focus' in c) return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
