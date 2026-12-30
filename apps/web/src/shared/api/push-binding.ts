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

/** On sign-out: the limit of the request to the api, and the wait for the answer to the logout. */
const SIGN_OUT_PUSH_TIMEOUT_MS = 2_000;

/**
 * The endpoint this tab sent last. With it a sign-out can tell the api which row to delete without
 * asking the browser's push service, which may not answer.
 */
let savedEndpoint: string | undefined;

/** Every save goes through here (and through `queuePushSave`). */
export function savePushSubscription(request: PushSubscriptionRequest): Promise<void> {
  savedEndpoint = request.endpoint;
  return pushSubscribe(request);
}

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
  holdLaterSaves(result);
  return result;
}

/** Lets the saves asked for from now on run once `work` is over, however it ends. */
function holdLaterSaves(work: Promise<unknown>): void {
  const tail = work.then(
    () => undefined,
    () => undefined,
  );
  lastSave = tail;
  void tail.then(() => {
    if (lastSave === tail) lastSave = undefined;
  });
}

/** Tests only: forget the saves of the test before, a waiting one is not sent any more. */
export function resetPushSavesForTests(): void {
  lastSave = undefined;
  savedEndpoint = undefined;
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
    // Before the push service is asked too: a sign-out must not find the page held up by it.
    if (!isCurrent()) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const subscription = await existingSubscription();
    const request = subscription && subscriptionRequest(subscription);
    if (request && isCurrent()) await savePushSubscription(request);
  } catch {
    // Best effort: the settings page sends it again, and the next session start retries.
  }
}

export interface EndedSession {
  /** The token of the account that leaves. */
  accessToken: string | undefined;
  /** Resolves once the logout request is on its way, or cannot be sent at all. */
  logoutSent: Promise<void>;
  /** Whether the api confirmed the logout. Resolves when the request is over, however it ends. */
  loggedOut: Promise<boolean>;
  /** Whether nobody has signed in in this browser since, in any tab. */
  mayDrop: () => boolean;
}

/**
 * Sign-out: this browser stops getting the pushes of the account that leaves. Nothing waits for it.
 *
 * The logout itself deletes the rows bound to the session it ends (the trigger
 * `push_subscriptions_drop_on_session_revoke`). The row can outlive that when the logout fails or
 * the row is still bound to another session of the same person, so the api is also asked to delete
 * the last endpoint this tab sent, at once and next to the logout.
 *
 * The push service comes last: in WebKit `getSubscription()` was seen to stop the whole page, and
 * whatever has not been sent by then never is.
 */
export function forgetPushSubscription(session: EndedSession): void {
  // A save still waiting would bind the browser to the account that is leaving.
  rebindsAsked += 1;
  const endpoint = savedEndpoint;
  savedEndpoint = undefined;
  // Without the permission the push service is not asked: a revoked permission deactivates the
  // subscriptions (Push API), and the logout deletes the session's row.
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  if (endpoint) deleteRow(endpoint, session.accessToken);
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  // Best effort: a subscription that stays is bound to the next account by its own sign-in.
  dropBrowserSubscription(session, endpoint).catch(() => undefined);
}

/**
 * Asks the api to delete the row of the account that leaves; another person's row stays. The token
 * is given here, so that a 401 is final (`apiFetch`) and the next session's token is never used. If
 * the same person signs in again meanwhile, their save is sent once more after this request.
 */
function deleteRow(endpoint: string, accessToken: string | undefined): void {
  if (!accessToken) return;
  const request = pushUnsubscribe(
    { endpoint },
    {
      keepalive: true,
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs: SIGN_OUT_PUSH_TIMEOUT_MS,
    },
  ).catch(() => undefined);
  holdLaterSaves(Promise.all([lastSave, request]));
}

async function dropBrowserSubscription(
  { accessToken, logoutSent, loggedOut, mayDrop }: EndedSession,
  deletedEndpoint: string | undefined,
): Promise<void> {
  await logoutSent;
  // The answer proves that the request has left. Without one, the time is enough for it to leave.
  const isLoggedOut = await Promise.race([
    loggedOut,
    new Promise<false>((resolve) => {
      setTimeout(() => {
        resolve(false);
      }, SIGN_OUT_PUSH_TIMEOUT_MS);
    }),
  ]);
  if (!mayDrop()) return;
  const subscription = await existingSubscription();
  // Asked again, right before it goes: all tabs and accounts of the browser share the subscription.
  if (!subscription || !mayDrop()) return;
  const { endpoint } = subscription;
  if (!isLoggedOut && endpoint !== deletedEndpoint) deleteRow(endpoint, accessToken);
  await subscription.unsubscribe();
}
