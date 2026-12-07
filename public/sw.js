/* global self */
// Minsky Web Push Service Worker.
// Delivers new-issue notifications even when the tab is closed or the phone screen is off.

self.addEventListener('install', () => {
  void self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'New issue raised',
    body: 'Open Minsky to review and claim the ticket.',
    tag: 'minsky-new-issue',
    url: '/issues',
    issueId: undefined,
    sessionId: undefined,
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = { ...payload, ...parsed };
      }
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      tag: payload.tag,
      icon: '/favicon.svg',
      badge: '/favicon.svg',
      data: {
        url: payload.url || '/issues',
        issueId: payload.issueId,
        sessionId: payload.sessionId,
      },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification.data && typeof event.notification.data === 'object')
    ? event.notification.data
    : {};
  const targetUrl = typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/issues';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.postMessage({
            type: 'minsky:open-issue',
            issueId: data.issueId,
            sessionId: data.sessionId,
          });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
