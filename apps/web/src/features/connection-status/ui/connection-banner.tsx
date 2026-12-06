'use client';

import { useTranslations } from 'next-intl';
import { useConnectionStore, type ConnectionState } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Alert, type AlertPalette } from '@/shared/ui';

const PALETTE: Record<ConnectionState, AlertPalette> = {
  connecting: 'warning',
  connected: 'success',
  syncing: 'info',
  reconnecting: 'warning',
  offline: 'danger',
};

interface ConnectionBannerProps {
  className?: string;
}

/**
 * The shell's realtime connection banner (UL-186). It appears while the tab is connecting,
 * reconnecting, offline or catching up after a reconnect, and disappears once the transport is
 * fully connected. The component only reads `useConnectionStore`; socket lifecycle listeners are
 * the store's writers. `role=status` makes the state change polite for screen readers.
 */
export function ConnectionBanner({ className }: ConnectionBannerProps) {
  const t = useTranslations('chat.connection.banner');
  const state = useConnectionStore((store) => store.state);

  if (state === 'connected') return null;

  return (
    <Alert
      role="status"
      palette={PALETTE[state]}
      title={t(`${state}.title`)}
      description={t(`${state}.description`)}
      className={cn('rounded-none border-x-0 border-t-0', className)}
    />
  );
}
