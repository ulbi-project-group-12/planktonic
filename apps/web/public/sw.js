// The app's service worker (UL-360). It makes the site an installable app and nothing more:
// no fetch handler and no cache, so every request goes to the network as without a worker.
// Web push (UL-361) adds its `push` and `notificationclick` handlers here.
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
