// BidPilot — shows To-do reminders sent by the BidPilot API (worker/src/reminders.js), even with BidPilot closed.
// It only handles notifications. It never caches or changes how pages load.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let m = {}; try { m = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(m.title || 'BidPilot to-do', { body: m.body || '', tag: m.tag || 'todo', renotify: true, requireInteraction: true }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const tab = tabs.find((c) => { const p = new URL(c.url).pathname; return p === '/' || p === '/index.html'; });
    if (!tab) return self.clients.openWindow('/#todo');
    await tab.focus(); tab.postMessage('open-todo');
  })());
});
