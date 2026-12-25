// Kinomi Service Worker (v0.18): Web Push受信と通知クリック処理。
// ペイロードは { title, body, type, url } のJSON想定。読めない場合は汎用文面で出す
// (通知を黙って落とさない)。

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    try {
      data = { body: event.data ? event.data.text() : '' };
    } catch {
      data = {};
    }
  }
  const title = data.title || 'Kinomi';
  const options = {
    body: data.body || '新しい通知があります',
    tag: data.type ? `kinomi-${data.type}` : 'kinomi',
    data: { url: data.url || '/app.html', type: data.type || '' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/app.html';
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if (client.url.includes('/app.html') && 'focus' in client) {
        return client.focus();
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(target);
    return undefined;
  })());
});

// 購読が失効・更新されたらページ側へ知らせる (再購読はページ側で行う)
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      client.postMessage({ type: 'kinomi-push-subscription-change' });
    }
  })());
});
