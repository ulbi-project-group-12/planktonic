'use client';

import type { PushSubscriptionRequest } from '@app/contracts';
import { pushSubscribe, pushUnsubscribe } from './generated/api';
import { getSessionGeneration } from './session-generation';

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

let lastSave: Promise<unknown> = Promise.resolve();
let rebindsAsked = 0;

/**
 * Runs a save of this browser's subscription after the ones asked for before it, one at a time
 * (UL-818): the api binds the browser to the session of the save that arrives last, so two at once
 * could leave it with the older session. Every save goes through here. `save` runs after a wait, so
 * it checks that its session has not ended before it sends.
 */
export function queuePushSave<T>(save: () => Promise<T>): Promise<T> {
  const result = lastSave.then(save);
  lastSave = result.catch(() => undefined);
  return result;
}

/** Tests only: forget the saves of the test before, a waiting one is not sent any more. */
export function resetPushSavesForTests(): void {
  lastSave = Promise.resolve();
  rebindsAsked += 1;
}

/**
 * Sends this browser's existing subscription for the signed-in account. Does nothing without the
 * notification permission or a subscription: it never asks for permission or subscribes.
 *
 * One that waited (`queuePushSave`) is not sent once a newer one is asked for (a session can change
 * without a new generation, through a refresh after a sign-in in a neighbour tab), nor after a
 * sign-out or another sign-in here.
 */
export function rebindPushSubscription(): Promise<void> {
  rebindsAsked += 1;
  const turn = rebindsAsked;
  const generation = getSessionGeneration();
  const isCurrent = () => turn === rebindsAsked && generation === getSessionGeneration();
  return queuePushSave(() => saveSubscription(isCurrent));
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
