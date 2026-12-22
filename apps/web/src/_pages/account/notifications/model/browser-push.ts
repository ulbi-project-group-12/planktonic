import type { PushSubscriptionRequest } from '@/shared/api';
import { activeAppServiceWorker, isAppleMobile, isStandaloneDisplay } from '@/shared/lib/pwa';

/**
 * What this browser can do with web push (UL-361):
 * - `supported`: service worker, Push API and notifications are all there;
 * - `install`: an iPhone or iPad browser tab; push works only in the app added to the home screen;
 * - `unsupported`: anything else without the APIs (an old browser, an insecure origin).
 */
export type PushSupport = 'supported' | 'install' | 'unsupported';

export function pushSupport(): PushSupport {
  if (typeof window === 'undefined') return 'unsupported';
  if (isAppleMobile(navigator.userAgent, navigator.maxTouchPoints) && !isStandaloneDisplay()) {
    return 'install';
  }
  const supported =
    'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  return supported ? 'supported' : 'unsupported';
}

/** The VAPID key as the Push API wants it: raw bytes from base64url. */
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** The app's own active service worker (see `activeAppServiceWorker`). */
const registration = activeAppServiceWorker;

/** This browser's current subscription, if any. */
export async function currentBrowserSubscription(): Promise<PushSubscription | null> {
  const worker = await registration();
  return (await worker?.pushManager.getSubscription()) ?? null;
}

function sameKey(subscription: PushSubscription, key: Uint8Array): boolean {
  const current = subscription.options.applicationServerKey;
  if (!current) return false;
  const bytes = new Uint8Array(current);
  return bytes.length === key.length && bytes.every((byte, index) => byte === key[index]);
}

/**
 * Subscribes this browser with the server's key and returns what the api stores. A subscription
 * made with another key (the server's pair changed) is replaced, since pushes signed with the new
 * key would be refused. Call only after the notification permission was granted.
 */
export async function subscribeBrowser(publicKey: string): Promise<PushSubscriptionRequest> {
  const worker = await registration();
  if (!worker) throw new Error('The service worker is unavailable');
  const key = base64UrlToBytes(publicKey);
  let subscription = await worker.pushManager.getSubscription();
  if (subscription && !sameKey(subscription, key)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await worker.pushManager.subscribe({
    // Every push shows a notification: Safari allows nothing else and revokes the permission
    // of a site that sends a silent one.
    userVisibleOnly: true,
    applicationServerKey: key,
  });
  const json = subscription.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!json.endpoint || !p256dh || !auth) throw new Error('The push subscription has no keys');
  return { endpoint: json.endpoint, keys: { p256dh, auth } };
}

/**
 * Unsubscribes this browser; returns the endpoint it had, for the api to forget. All tabs and
 * accounts of the browser share one subscription, so `mayDrop` is asked once it has been read,
 * right before it goes: whose it is may have changed during the wait.
 */
export async function unsubscribeBrowser(
  mayDrop: () => boolean = () => true,
): Promise<string | undefined> {
  const subscription = await currentBrowserSubscription();
  if (!subscription || !mayDrop()) return undefined;
  const { endpoint } = subscription;
  await subscription.unsubscribe();
  return endpoint;
}
