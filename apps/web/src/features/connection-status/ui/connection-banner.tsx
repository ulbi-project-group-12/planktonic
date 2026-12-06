'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useConnectionStore, type ConnectionState } from '@/shared/api';
import { Alert, type AlertPalette } from '@/shared/ui';

const PALETTE: Record<ConnectionState, AlertPalette> = {
  connecting: 'warning',
  connected: 'success',
  syncing: 'info',
  reconnecting: 'warning',
  offline: 'danger',
};

/**
 * How long the start of a session (`connecting`, then the `syncing` of its first `connect`) may
 * last before the banner shows it. A normal page load connects well within this: no banner.
 */
export const CONNECTING_GRACE_MS = 1200;

/**
 * How long a syncing banner the reader can see stays up at least. A catch-up on a fast network
 * settles in ~17 ms, too fast to read. Only the presentation waits; the transport state does not
 * (UL-479).
 */
export const SYNCING_MIN_VISIBLE_MS = 800;

interface ConnectionBannerProps {
  className?: string;
}

/** Whether the current session start has outlasted `CONNECTING_GRACE_MS`. */
function useGraceOver(startup: boolean): boolean {
  const [over, setOver] = useState(false);
  const [wasStartup, setWasStartup] = useState(startup);
  if (wasStartup !== startup) {
    setWasStartup(startup);
    setOver(false);
  }
  useEffect(() => {
    if (!startup) return;
    const timer = setTimeout(() => {
      setOver(true);
    }, CONNECTING_GRACE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [startup]);
  return over;
}

/**
 * Whether a shown `syncing` is still held on screen after the transport is already `connected`.
 * A newly shown syncing starts the hold; `reconnecting`, `offline` or `connecting` end it at once,
 * so a later `connected` cannot bring back a stale syncing.
 */
function useSyncingHold(syncingShown: boolean, state: ConnectionState): boolean {
  const [held, setHeld] = useState(syncingShown);
  const [wasShown, setWasShown] = useState(syncingShown);
  if (wasShown !== syncingShown) {
    setWasShown(syncingShown);
    if (syncingShown) setHeld(true);
  }
  if (held && (state === 'reconnecting' || state === 'offline' || state === 'connecting')) {
    setHeld(false);
  }
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => {
      setHeld(false);
    }, SYNCING_MIN_VISIBLE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [held]);
  return held;
}

/**
 * The shell's realtime connection banner (UL-186). It appears while the tab is reconnecting,
 * offline or catching up after a reconnect, and disappears once the transport is fully
 * connected. The start of a session (connecting and its first catch-up, `sessionStarting`) shows
 * only when it lasts longer than `CONNECTING_GRACE_MS` after the banner mounted or the start
 * began, so a page load does not flash it, even when the banner first sees its `syncing`. The component only reads
 * `useConnectionStore`; socket lifecycle listeners are the store's writers.
 *
 * A syncing banner the reader can see stays at least `SYNCING_MIN_VISIBLE_MS` even when the
 * catch-up settles sooner; `reconnecting`, `offline` and `connecting` end that hold at once.
 *
 * The `role=status` region is always mounted and empty while there is nothing to say: some
 * screen readers do not announce a live region that appears already filled, but do announce a
 * change of its content (politely).
 */
export function ConnectionBanner({ className }: ConnectionBannerProps) {
  const t = useTranslations('chat.connection.banner');
  const state = useConnectionStore((store) => store.state);
  // The transport knows whether a `syncing` belongs to the session's first connect or to a
  // reconnect; the shell may mount only after that first connect, so the banner cannot tell.
  const startup = useConnectionStore((store) => store.sessionStarting);
  const graceOver = useGraceOver(startup);

  const syncingShown = state === 'syncing' && (!startup || graceOver);
  const held = useSyncingHold(syncingShown, state);
  const shown: ConnectionState = state === 'connected' && held ? 'syncing' : state;

  const visible = shown !== 'connected' && (!startup || graceOver);

  return (
    <div role="status" data-slot="connection-banner" className={className}>
      {visible ? (
        <Alert
          role={null}
          palette={PALETTE[shown]}
          title={t(`${shown}.title`)}
          description={t(`${shown}.description`)}
          className="rounded-none border-x-0 border-t-0"
        />
      ) : null}
    </div>
  );
}
