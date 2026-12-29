const CACHE_NAME = 'mihira-pos-v5';
const ASSETS = [
  './',
  './index.html',
  './pos.html',
  './inventory.html',
  './orders.html',
  './analytics.html',
  './customers.html',
  './style.css',
  './config.js',
  './shared.js',
  './pos.js',
  './inventory.js',
  './orders.js',
  './analytics.js',
  './customers.js',
  './Logo/MihiraLogo.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(ASSETS.map((asset) => cache.add(asset)));
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((name) => {
          if (name !== CACHE_NAME) {
            return caches.delete(name);
          }
        })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (
    event.request.method !== 'GET' ||
    event.request.url.includes('script.google') ||
    event.request.url.includes('googleusercontent') ||
    event.request.url.includes('action=') ||
    event.request.url.includes('_t=')
  ) {
    return;
  }

  const urlObj = new URL(event.request.url);
  const isCodeFile =
    urlObj.pathname.endsWith('.js') ||
    urlObj.pathname.endsWith('.css') ||
    urlObj.pathname.endsWith('.html');

  if (isCodeFile) {
    event.respondWith(
      fetch(event.request)
        .then((fetchRes) => {
          if (fetchRes && fetchRes.status === 200) {
            const clone = fetchRes.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return fetchRes;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((response) => {
      return (
        response ||
        fetch(event.request).then((fetchRes) => {
          if (fetchRes && fetchRes.status === 200) {
            const clone = fetchRes.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return fetchRes;
        })
      );
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    clients.matchAll({ type: 'window' }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes('orders.html') && 'focus' in client) {
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow('./orders.html');
      }
    })
  );
});
