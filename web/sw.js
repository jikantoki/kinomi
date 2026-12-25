// Kinomi Service Worker (v0.26): PWAアプリシェルのキャッシュ + Web Push受信。
//
// キャッシュ方針:
// - 静的アセット (HTML/JS/CSS/アイコン等) のみキャッシュする
// - /api/ と /healthz は絶対にキャッシュせず、常にネットワークへ流す
// - 更新時は新版優先: ネットワークを先に試し、成功したらキャッシュを更新、
//   オフライン時のみキャッシュへフォールバックする (network-first)

const CACHE_NAME = 'kinomi-shell-v4';
const APP_SHELL = [
  '/',
  '/index.html',
  '/app.html',
  '/about.html',
  '/servers.js',
  '/router.js',
  '/markdown.js',
  '/landing.css',
  '/app.js',
  '/admin.js',
  '/alarm.js',
  '/library.js',
  '/media.js',
  '/notify-settings.js',
  '/manifest.webmanifest',
  '/favicon.ico',
  '/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
];

// キャッシュしてよいリクエストか。API・ヘルスチェック・非GET・別オリジンは対象外。
function isCacheable(request) {
  if (request.method !== 'GET') return false;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith('/api/')) return false;
  if (url.pathname === '/healthz') return false;
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // 1つ失敗しても全体を落とさない (欠けた分は初回アクセス時に補われる)
    await Promise.allSettled(APP_SHELL.map((path) => cache.add(path)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(
      names.filter((name) => name !== CACHE_NAME).map((name) => caches.delete(name)),
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  if (!isCacheable(event.request)) return; // API等は素通し (キャッシュしない)
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      // 新版優先: まずネットワーク。成功したらキャッシュを最新化して返す
      const response = await fetch(event.request);
      if (response && response.ok) {
        cache.put(event.request, response.clone()).catch(() => {});
      }
      return response;
    } catch (err) {
      // オフライン時のみキャッシュへフォールバック
      const cached = await cache.match(event.request, { ignoreSearch: true });
      if (cached) return cached;
      if (event.request.mode === 'navigate') {
        const shell = await cache.match('/app.html');
        if (shell) return shell;
      }
      throw err;
    }
  })());
});

// ---- Web Push (v0.18から継続) ----
// ペイロードは { title, body, type, url } のJSON想定。読めない場合は汎用文面で出す
// (通知を黙って落とさない)。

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
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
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
