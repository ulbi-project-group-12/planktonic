'use client';

import type { PushSubscriptionRequest } from '@app/contracts';
import { pushSubscribe, pushUnsubscribe } from './generated/api';

/**
 * Web push follows the account signed in on this browser (UL-361). The api stores one row per
 * push endpoint, and saving it again rebinds the row to whoever sends it. So the subscription is
 * sent again every time a session starts: after a sign-in, and on load with a restored session.
 * Without that, a session that expired silently (no sign-out) would leave the browser getting the
 * previous person's notifications after someone else signs in.
 */

const SIGN_OUT_PUSH_TIMEOUT_MS = 2_000;

async function existingSubscription(): Promise<PushSubscription | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  const registration = await navigator.serviceWorker.getRegistration('/');
  return (await registration?.pushManager.getSubscription()) ?? null;
}

function subscriptionRequest(subscription: PushSubscription): PushSubscriptionRequest | undefined {
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys.auth) return undefined;
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** The saves under way and waiting; undefined when there is none. */
let lastSave: Promise<unknown> | undefined;
let rebindsAsked = 0;

/**
 * Runs a save of this browser's subscription after the ones asked for before it (UL-818): the api
 * binds the browser to the session of the save that arrives last, so two at once could leave it
 * with the older session. Every save goes through here. `save` runs after a wait, so it checks that
 * its session has not ended before it sends.
 */
export function queuePushSave<T>(save: () => Promise<T>): Promise<T> {
  const result = (lastSave ?? Promise.resolve()).then(save);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  lastSave = tail;
  void tail.then(() => {
    if (lastSave === tail) lastSave = undefined;
  });
  return result;
}

/** Tests only: forget the saves of the test before, a waiting one is not sent any more. */
export function resetPushSavesForTests(): void {
  lastSave = undefined;
  rebindsAsked += 1;
}

/**
 * Sends this browser's existing subscription for the signed-in account. Does nothing without the
 * notification permission or a subscription: it never asks for permission or subscribes.
 *
 * While an earlier save has no answer, this one is sent twice: at once, because until then the
 * browser may still get the previous account's push, and again after the earlier one, which may
 * have reached the api last. Neither is sent once a newer session has asked for its own or the
 * person has signed out. A sign-in that is only tried changes nothing: if it fails, the session
 * stays and still needs its save.
 */
export function rebindPushSubscription(): Promise<void> {
  rebindsAsked += 1;
  const turn = rebindsAsked;
  const send = () => saveSubscription(() => turn === rebindsAsked);
  if (lastSave) lastSave = Promise.all([lastSave, send()]);
  return queuePushSave(send);
}

async function saveSubscription(isCurrent: () => boolean): Promise<void> {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const subscription = await existingSubscription();
    const request = subscription && subscriptionRequest(subscription);
    if (request && isCurrent()) await pushSubscribe(request);
  } catch {
    // Best effort: the settings page sends it again, and the next session start retries.
  }
}

/**
 * Sign-out: the api forgets this browser's subscription first (while the session can still
 * authenticate the request), then the browser drops it. Bounded, so a slow push service or api
 * never holds up signing out.
 */
export function forgetPushSubscription(
  timeoutMs = SIGN_OUT_PUSH_TIMEOUT_MS,
): Promise<void> | undefined {
  // A save still waiting would bind the browser to the account that is leaving.
  rebindsAsked += 1;
  // Without the permission there is nothing to forget, and the push service is not asked: a revoked
  // permission deactivates the subscriptions (Push API), and the api drops their rows on a 404/410.
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted')
    return undefined;
  // No service worker, nothing to forget: undefined lets sign-out go on without waiting a tick.
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return undefined;
  const forget = (async () => {
    const subscription = await existingSubscription();
    if (!subscription) return;
    try {
      await pushUnsubscribe(
        { endpoint: subscription.endpoint },
        { signal: AbortSignal.timeout(timeoutMs) },
      );
    } catch {
      // The browser still unsubscribes below; the api drops the row on the next 404/410 send.
    }
    await subscription.unsubscribe();
  })().catch(() => undefined);
  return Promise.race([forget, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))]);
}
