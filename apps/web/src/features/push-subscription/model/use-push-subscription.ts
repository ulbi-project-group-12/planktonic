'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { usePushConfig, usePushSubscribe, usePushTest, usePushUnsubscribe } from '@/shared/api';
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
 * - `unsupported` / `install`: see `PushSupport`;
 * - `not-configured`: the server has no VAPID keys;
 * - `denied`: the visitor blocked notifications for the site; only the browser settings undo it;
 * - `off` / `on`: whether this browser is subscribed.
 */
export type PushState =
  'loading' | 'unsupported' | 'install' | 'not-configured' | 'denied' | 'off' | 'on';

/** The outcome of an action, for the section to tell the visitor. */
export type PushActionResult =
  | { kind: 'enabled' }
  | { kind: 'disabled' }
  | { kind: 'denied' }
  | { kind: 'tested'; result: PushTestResponse }
  | { kind: 'failed'; error: unknown };

const BROWSER_STATE_KEY = ['push', 'browser-state'] as const;

interface BrowserState {
  support: ReturnType<typeof pushSupport>;
  permission: NotificationPermission | undefined;
  subscribed: boolean;
}

async function readBrowserState(): Promise<BrowserState> {
  const support = pushSupport();
  if (support !== 'supported') return { support, permission: undefined, subscribed: false };
  const subscription = await currentBrowserSubscription().catch(() => null);
  return { support, permission: Notification.permission, subscribed: subscription !== null };
}

export function usePushSubscription() {
  const queryClient = useQueryClient();
  const browser = useQuery({
    queryKey: BROWSER_STATE_KEY,
    queryFn: readBrowserState,
    retry: false,
  });
  const config = usePushConfig({ query: { enabled: browser.data?.support === 'supported' } });
  const subscribe = usePushSubscribe();
  const unsubscribe = usePushUnsubscribe();
  const test = usePushTest();
  const [busy, setBusy] = useState(false);

  const state: PushState = (() => {
    if (!browser.data) return 'loading';
    if (browser.data.support !== 'supported') return browser.data.support;
    if (!config.data) return 'loading';
    if (config.data.publicKey === null) return 'not-configured';
    if (browser.data.permission === 'denied') return 'denied';
    return browser.data.subscribed ? 'on' : 'off';
  })();

  const refresh = () => queryClient.invalidateQueries({ queryKey: BROWSER_STATE_KEY });

  /**
   * Asks for the permission and subscribes. Must run straight from the click: Safari grants the
   * prompt only to a user gesture, so `requestPermission` is the first thing awaited.
   */
  async function enable(): Promise<PushActionResult> {
    const publicKey = config.data?.publicKey;
    if (!publicKey) return { kind: 'failed', error: new Error('Web push is not configured') };
    setBusy(true);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') return { kind: 'denied' };
      const data = await subscribeBrowser(publicKey);
      await subscribe.mutateAsync({ data });
      return { kind: 'enabled' };
    } catch (error) {
      return { kind: 'failed', error };
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  /** Unsubscribes the browser first: once it is, no push can reach it whatever the api holds. */
  async function disable(): Promise<PushActionResult> {
    setBusy(true);
    try {
      const endpoint = await unsubscribeBrowser();
      if (endpoint) await unsubscribe.mutateAsync({ data: { endpoint } });
      return { kind: 'disabled' };
    } catch (error) {
      return { kind: 'failed', error };
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  async function sendTest(): Promise<PushActionResult> {
    try {
      return { kind: 'tested', result: await test.mutateAsync() };
    } catch (error) {
      return { kind: 'failed', error };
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
