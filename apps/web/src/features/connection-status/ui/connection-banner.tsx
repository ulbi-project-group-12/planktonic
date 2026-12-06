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

interface ConnectionBannerProps {
  className?: string;
}

/**
 * Whether the tab is still starting its session: `connecting` after a sign-in or a page load,
 * and the `syncing` of that first `connect`. A `syncing` after a reconnect is not.
 */
function useStartup(state: ConnectionState): boolean {
  const [previous, setPrevious] = useState(state);
  const [startup, setStartup] = useState(state === 'connecting');
  if (previous !== state) {
    setPrevious(state);
    setStartup(state === 'connecting' || (state === 'syncing' && startup));
  }
  return startup;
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
 * The shell's realtime connection banner (UL-186). It appears while the tab is reconnecting,
 * offline or catching up after a reconnect, and disappears once the transport is fully
 * connected. The start of a session (connecting and its first catch-up) shows only when it takes
 * longer than `CONNECTING_GRACE_MS`, so a page load does not flash it. The component only reads
 * `useConnectionStore`; socket lifecycle listeners are the store's writers.
 *
 * The `role=status` region is always mounted and empty while there is nothing to say: some
 * screen readers do not announce a live region that appears already filled, but do announce a
 * change of its content (politely).
 */
export function ConnectionBanner({ className }: ConnectionBannerProps) {
  const t = useTranslations('chat.connection.banner');
  const state = useConnectionStore((store) => store.state);
  const startup = useStartup(state);
  const graceOver = useGraceOver(startup);

  const visible = state !== 'connected' && (!startup || graceOver);

  return (
    <div role="status" data-slot="connection-banner" className={className}>
      {visible ? (
        <Alert
          role={null}
          palette={PALETTE[state]}
          title={t(`${state}.title`)}
          description={t(`${state}.description`)}
          className="rounded-none border-x-0 border-t-0"
        />
      ) : null}
    </div>
  );
}
