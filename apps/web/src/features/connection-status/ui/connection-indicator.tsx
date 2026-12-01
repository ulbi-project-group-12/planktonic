'use client';

import { useTranslations } from 'next-intl';
import { useConnectionStore, type ConnectionState } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Badge, Typography, type BadgeVariant } from '@/shared/ui';

const DOT: Record<ConnectionState, BadgeVariant> = {
  connecting: 'warning',
  connected: 'success',
  syncing: 'info',
  reconnecting: 'warning',
  offline: 'danger',
};

interface ConnectionIndicatorProps {
  /** Below `desktop-s` only the dot is drawn; the text stays for screen readers. */
  compact?: boolean;
  className?: string;
}

/**
 * The tab's connection state as a dot and text (UL-129, UL-184). It only reads
 * `useConnectionStore`; the socket's lifecycle listeners in `@/shared/api` are the store's only
 * writers. A plain, temporary indicator: the banner with actions is UL-186.
 */
export function ConnectionIndicator({ compact = false, className }: ConnectionIndicatorProps) {
  const t = useTranslations('chat.connection');
  const state = useConnectionStore((store) => store.state);
  return (
    <div role="status" className={cn('flex items-center gap-2', className)} data-state={state}>
      <Badge dot variant={DOT[state]} />
      <Typography
        size="body-s"
        color="text-secondary"
        className={compact ? 'sr-only desktop-s:not-sr-only' : undefined}
      >
        {t('status', { state: t(`states.${state}`) })}
      </Typography>
    </div>
  );
}
