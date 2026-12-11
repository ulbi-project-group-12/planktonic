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

/** How long a page waits for its service worker to become active before giving up. */
const READY_TIMEOUT_MS = 10_000;

/**
 * The app's own service worker once it is active, registering it if needed (UL-361). Push needs
 * an active worker (`pushManager.subscribe` throws on one still installing), and it must be this
 * app's worker: under the MSW dev mocks the scope holds mockServiceWorker.js, which has no `push`
 * handler, and a push it cannot show makes Safari revoke the permission. Undefined otherwise.
 */
export async function activeAppServiceWorker(): Promise<ServiceWorkerRegistration | undefined> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return undefined;
  const existing = await navigator.serviceWorker.getRegistration('/');
  if (!existing && !(await registerServiceWorker())) return undefined;
  const ready = await Promise.race([
    navigator.serviceWorker.ready,
    new Promise<undefined>((resolve) =>
      setTimeout(() => {
        resolve(undefined);
      }, READY_TIMEOUT_MS),
    ),
  ]);
  const scriptUrl = ready?.active?.scriptURL;
  if (!ready || !scriptUrl || new URL(scriptUrl).pathname !== SERVICE_WORKER_URL) return undefined;
  return ready;
}

/**
 * Drops this browser's push subscription, without asking the api (sign-out, UL-361). The push
 * service invalidates the endpoint at once, so the next user of a shared browser gets none of
 * the previous user's notifications; the api deletes the row when its next push gets 410.
 * Never throws and gives up after a short wait: sign-out must not hang on it.
 */
export async function dropBrowserPushSubscription(timeoutMs = 2_000): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  const drop = (async () => {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const subscription = await registration?.pushManager.getSubscription();
    await subscription?.unsubscribe();
  })().catch(() => undefined);
  await Promise.race([drop, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
}
