'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import {
  assertNotedSession,
  getSessionStamp,
  isBrowserSignedOut,
  noteSessionStamp,
  queuePushSave,
  savePushSubscription,
  usePushConfig,
  usePushSubscribe,
  usePushTest,
  usePushUnsubscribe,
} from '@/shared/api';
import type { PushTestResponse } from '@/shared/api';
import {
  currentBrowserSubscription,
  pushSupport,
  subscribeBrowser,
  unsubscribeBrowser,
} from './browser-push';

/**
 * Where web push stands for this browser and user (UL-361):
 * - `loading`: still reading the browser and the server;
 * - `error`: the server's push settings could not be read;
 * - `unsupported` / `install`: see `PushSupport`;
 * - `not-configured`: the server has no VAPID keys;
 * - `denied`: the visitor blocked notifications for the site; only the browser settings undo it;
 * - `off` / `on`: whether this browser is subscribed.
 */
export type PushState =
  'loading' | 'error' | 'unsupported' | 'install' | 'not-configured' | 'denied' | 'off' | 'on';

/** The outcome of an action, for the section to tell the visitor. */
export type PushActionResult =
  | { kind: 'enabled' }
  | { kind: 'disabled' }
  | { kind: 'denied' }
  | { kind: 'tested'; result: PushTestResponse }
  | { kind: 'failed'; error: unknown }
  /** The session ended while the action ran: there is nobody to tell. */
  | { kind: 'stale' };

const BROWSER_STATE_KEY = ['push', 'browser-state'] as const;

interface BrowserState {
  support: ReturnType<typeof pushSupport>;
  permission: NotificationPermission | undefined;
  subscribed: boolean;
}

async function readBrowserState(): Promise<BrowserState> {
  const support = pushSupport();
  if (support !== 'supported') return { support, permission: undefined, subscribed: false };
  // Without the permission no subscription is active (Push API): the push service is not asked.
  const subscription =
    Notification.permission === 'granted'
      ? await currentBrowserSubscription().catch(() => null)
      : null;
  return { support, permission: Notification.permission, subscribed: subscription !== null };
}

/**
 * The session an action started in. When it has ended, the browser's subscription may already
 * serve the next account (here or in another tab), so the action drops it only while nobody is
 * signed in in this browser: the next account must not inherit one it never asked for. After an
 * expired session it stays: the api sends nothing for an ended session, and the next sign-in
 * takes the subscription over (`ensurePushBinding`).
 */
function currentSession() {
  const session = getSessionStamp();
  const isStale = () => session !== getSessionStamp();
  return { isStale, mayDrop: () => !isStale() || isBrowserSignedOut() };
}

export function usePushSubscription() {
  const queryClient = useQueryClient();
  const browser = useQuery({
    queryKey: BROWSER_STATE_KEY,
    queryFn: readBrowserState,
    retry: false,
    // Asks only the browser: offline too, the switch shows what an action has left there.
    networkMode: 'always',
  });
  const config = usePushConfig({ query: { enabled: browser.data?.support === 'supported' } });
  // In one queue with the saves of a session start (`rebindPushSubscription`). The wait can outlive
  // the session, and the request would then bind this browser to the next account.
  const subscribe = usePushSubscribe({
    mutation: {
      onMutate: (variables) => {
        noteSessionStamp(variables);
      },
      mutationFn: (variables) =>
        queuePushSave(() => {
          assertNotedSession(variables);
          return savePushSubscription(variables.data);
        }),
    },
  });
  // The save nobody pressed for: there is nobody to tell that it failed, so without a network it waits.
  // The browser may have been turned off meanwhile, or subscribed anew: then it is not sent.
  const rebind = usePushSubscribe({
    mutation: {
      networkMode: 'online',
      onMutate: (variables) => {
        noteSessionStamp(variables);
      },
      mutationFn: (variables) =>
        queuePushSave(async () => {
          // Before the push service is asked too, which may hold up the sign-out that ended it.
          assertNotedSession(variables);
          const subscription = await currentBrowserSubscription();
          if (subscription?.endpoint !== variables.data.endpoint) return;
          assertNotedSession(variables);
          await savePushSubscription(variables.data);
        }),
    },
  });
  const unsubscribe = usePushUnsubscribe();
  const test = usePushTest();
  const [busy, setBusy] = useState(false);

  const state: PushState = (() => {
    if (browser.isError) return 'unsupported';
    if (!browser.data) return 'loading';
    if (browser.data.support !== 'supported') return browser.data.support;
    if (config.isError) return 'error';
    if (!config.data) return 'loading';
    if (config.data.publicKey === null) return 'not-configured';
    if (browser.data.permission === 'denied') return 'denied';
    return browser.data.subscribed ? 'on' : 'off';
  })();

  const refresh = () => queryClient.invalidateQueries({ queryKey: BROWSER_STATE_KEY });

  // The browser's subscription is the source of "on", so the api is told about it once per visit:
  // the row may have been dropped (a 410, another user's sign-out) or belong to the user who used
  // this browser before. The PUT is idempotent and moves the row to the current user.
  const publicKey = config.data?.publicKey;
  const syncedRef = useRef(false);
  const { mutate: saveSubscription } = rebind;
  useEffect(() => {
    if (state !== 'on' || !publicKey || syncedRef.current) return;
    syncedRef.current = true;
    const session = getSessionStamp();
    void subscribeBrowser(publicKey).then(
      (data) => {
        if (session === getSessionStamp()) saveSubscription({ data });
      },
      () => undefined,
    );
  }, [state, publicKey, saveSubscription]);

  /**
   * Asks for the permission and subscribes. Must run straight from the click: Safari grants the
   * prompt only to a user gesture, so `requestPermission` is the first thing awaited.
   */
  async function enable(): Promise<PushActionResult> {
    const publicKey = config.data?.publicKey;
    if (!publicKey) return { kind: 'failed', error: new Error('Web push is not configured') };
    setBusy(true);
    const { isStale, mayDrop } = currentSession();
    try {
      const permission = await Notification.requestPermission();
      if (isStale()) return { kind: 'stale' };
      if (permission !== 'granted') return { kind: 'denied' };
      const data = await subscribeBrowser(publicKey);
      if (isStale()) {
        await unsubscribeBrowser(mayDrop).catch(() => undefined);
        return { kind: 'stale' };
      }
      try {
        await subscribe.mutateAsync({ data });
      } catch (error) {
        // A browser subscription the api does not know would show "on" and never get a push.
        await unsubscribeBrowser(mayDrop).catch(() => undefined);
        throw error;
      }
      if (isStale()) return { kind: 'stale' };
      syncedRef.current = true;
      return { kind: 'enabled' };
    } catch (error) {
      return isStale() ? { kind: 'stale' } : { kind: 'failed', error };
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  /** Unsubscribes the browser first: once it is, no push can reach it whatever the api holds. */
  async function disable(): Promise<PushActionResult> {
    setBusy(true);
    const { isStale, mayDrop } = currentSession();
    try {
      const endpoint = await unsubscribeBrowser(mayDrop);
      // The request would go out as the next account; the api drops the ended session's row itself.
      if (isStale()) return { kind: 'stale' };
      syncedRef.current = false;
      if (endpoint) await unsubscribe.mutateAsync({ data: { endpoint } });
      return isStale() ? { kind: 'stale' } : { kind: 'disabled' };
    } catch (error) {
      return isStale() ? { kind: 'stale' } : { kind: 'failed', error };
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  async function sendTest(): Promise<PushActionResult> {
    const session = getSessionStamp();
    try {
      const result = await test.mutateAsync();
      return session === getSessionStamp() ? { kind: 'tested', result } : { kind: 'stale' };
    } catch (error) {
      return session === getSessionStamp() ? { kind: 'failed', error } : { kind: 'stale' };
    }
  }

  return {
    state,
    busy: busy || test.isPending,
    enable,
    disable,
    sendTest,
  };
}
