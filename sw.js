const CACHE_NAME = 'timer-round-v18';
const CACHE_PREFIX = 'timer-round-';
const APP_SHELL = [
  './',
  './index.html',
  './app.js',
  './styles.css',
  './manifest.json',
  './icon.svg'
];

function matchInAppCache(request, options) {
  return caches.open(CACHE_NAME).then(cache => cache.match(request, options));
}

function getShellPathSet() {
  const base = self.location.href;
  return new Set(APP_SHELL.map(rel => new URL(rel, base).pathname));
}

function isAppEntryPathname(pathname) {
  const scopePath = new URL('./', self.location.href).pathname;
  const indexPath = new URL('./index.html', self.location.href).pathname;
  return pathname === scopePath || pathname === indexPath;
}

async function precacheAppShell() {
  const entries = await Promise.all(
    APP_SHELL.map(async assetUrl => {
      const request = new Request(assetUrl, { cache: 'reload' });
      const response = await fetch(request);
      if (!response.ok) {
        throw new Error(`Precache failed for ${assetUrl}: ${response.status}`);
      }
      return { assetUrl, response };
    })
  );

  let cache;
  try {
    cache = await caches.open(CACHE_NAME);
    await Promise.all(
      entries.map(({ assetUrl, response }) => cache.put(assetUrl, response))
    );
  } catch (err) {
    await caches.delete(CACHE_NAME).catch(() => {});
    throw err;
  }
}

self.addEventListener('install', event => {
  event.waitUntil(
    precacheAppShell().then(() => {
      if (!self.registration.active) {
        return self.skipWaiting();
      }
    })
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map(key => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        if (client.url && 'focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow('./');
    })
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  const bypassCache = event.request.cache === 'no-store' || event.request.cache === 'reload';

  if (event.request.mode === 'navigate') {
    if (isAppEntryPathname(url.pathname)) {
      if (bypassCache) {
        event.respondWith(
          fetch(event.request)
            .then(response => {
              if (response.ok) {
                const copy = response.clone();
                caches.open(CACHE_NAME).then(cache => cache.put('./index.html', copy)).catch(() => {});
                return response;
              }
              if (response.status >= 500) {
                return matchInAppCache('./index.html', { ignoreSearch: true }).then(cached => cached || response);
              }
              return response;
            })
            .catch(() => matchInAppCache('./index.html', { ignoreSearch: true }))
        );
        return;
      }

      event.respondWith(
        matchInAppCache('./index.html', { ignoreSearch: true }).then(cached => {
          if (cached) return cached;
          return fetch(event.request)
            .then(response => {
              if (response.ok) {
                const copy = response.clone();
                caches.open(CACHE_NAME).then(cache => cache.put('./index.html', copy)).catch(() => {});
              }
              return response;
            })
            .catch(() => matchInAppCache('./', { ignoreSearch: true }));
        })
      );
      return;
    }

    // Non-shell HTML navigation (e.g. test.html): never overwrite './index.html'
    event.respondWith(
      fetch(event.request).catch(() =>
        matchInAppCache(event.request, { ignoreSearch: true })
          .then(cached => cached || matchInAppCache('./index.html', { ignoreSearch: true }))
      )
    );
    return;
  }

  const isShellAsset = getShellPathSet().has(url.pathname);

  if (isShellAsset && !bypassCache) {
    event.respondWith(
      matchInAppCache(event.request, { ignoreSearch: true }).then(cached => {
        if (cached) return cached;
        return fetch(event.request).then(response => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy)).catch(() => {});
          }
          return response;
        });
      })
    );
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then(response => {
        if (response.ok && isShellAsset) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => matchInAppCache(event.request, { ignoreSearch: true }))
  );
});
