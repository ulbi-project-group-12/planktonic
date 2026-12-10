// The app's service worker (UL-360). It makes the site an installable app and shows web push
// (UL-361). There is no fetch handler and no cache: every request goes to the network as without
// a worker.
//
// Not to be confused with mockServiceWorker.js: that is MSW's development-only worker, and the
// app never registers this one while the MSW mocks are on (one worker per scope).

self.addEventListener('install', () => {
  // A new version takes over at once: there is no cache that an old page could still need.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

/** `path` as an absolute URL of this app, or the start page for anything that leaves the origin. */
function sameOriginUrl(path) {
  try {
    const url = new URL(typeof path === 'string' ? path : '/', self.location.origin);
    if (url.origin === self.location.origin) return url.href;
  } catch {
    // An unparsable path: open the start page.
  }
  return new URL('/', self.location.origin).href;
}

/** The title shown when a push carries no usable payload. */
const FALLBACK_TITLE = self.registration.scope ? new URL(self.registration.scope).host : 'New';

/**
 * The api's payload (PushPayload in packages/contracts/src/push.ts): `{ title, body, url, tag? }`.
 * Anything else still shows a notification: every push must, or Safari revokes the permission.
 */
function readPayload(data) {
  try {
    const value = data ? data.json() : null;
    if (value && typeof value === 'object') {
      return {
        title: typeof value.title === 'string' && value.title ? value.title : FALLBACK_TITLE,
        body: typeof value.body === 'string' ? value.body : '',
        url: sameOriginUrl(value.url),
        tag: typeof value.tag === 'string' ? value.tag : undefined,
      };
    }
  } catch {
    // Not JSON: fall through to the plain notification.
  }
  return { title: FALLBACK_TITLE, body: '', url: sameOriginUrl('/'), tag: undefined };
}

self.addEventListener('push', (event) => {
  const { title, body, url, tag } = readPayload(event.data);
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      icon: '/brand/app-icon-square-192.png',
      data: { url },
    }),
  );
});

// Opens the notification's page: focuses an open window of the app and navigates it, or opens a
// new one. Only same-origin URLs are followed: `//host/x` would otherwise leave the app.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(sameOriginUrl(event.notification.data && event.notification.data.url));
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows.find((client) => new URL(client.url).origin === target.origin);
      if (open) {
        try {
          await open.focus();
          // navigate() rejects for a window this worker does not control (opened before it).
          if (open.url !== target.href) await open.navigate(target.href);
          return;
        } catch {
          // Fall through to a new window on the right page.
        }
      }
      await self.clients.openWindow(target.href);
    })(),
  );
});
