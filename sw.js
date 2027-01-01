/* ADCE service worker: phone notifications only (no offline caching, so the app always loads fresh). */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { title: 'ADCE', body: event.data ? event.data.text() : '' }; }
  const title = String(d.title || 'ADCE').slice(0, 80);
  event.waitUntil(self.registration.showNotification(title, {
    body: String(d.body || '').slice(0, 200),
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: { url: typeof d.url === 'string' && d.url.startsWith('/') ? d.url : '/' }
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if (new URL(c.url).origin === self.location.origin) { try { await c.focus(); } catch (e) {} c.postMessage({ type: 'adce-open', url }); return; }
    }
    await self.clients.openWindow(url);
  })());
});
