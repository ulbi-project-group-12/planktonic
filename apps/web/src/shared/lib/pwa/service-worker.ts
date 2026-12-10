/** Where the app's service worker is served from (public/sw.js). */
export const SERVICE_WORKER_URL = '/sw.js';

/**
 * Registers the app's service worker for the whole origin (UL-360). `updateViaCache: 'none'`
 * makes the browser check the script itself for a new version on every navigation, past the
 * HTTP cache. Resolves to `undefined` where the browser has no service workers (an insecure
 * origin, an old browser) or the registration fails: the app works the same without it.
 */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | undefined> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return undefined;
  try {
    return await navigator.serviceWorker.register(SERVICE_WORKER_URL, {
      scope: '/',
      updateViaCache: 'none',
    });
  } catch {
    return undefined;
  }
}
