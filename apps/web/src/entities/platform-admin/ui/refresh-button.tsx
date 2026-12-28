'use client';

import { useTranslations } from 'next-intl';
import { Button } from '@/shared/ui';

/**
 * Reads a screen again. The button stays enabled so that the keyboard focus does not fall off it,
 * and two quick presses can both land before it shows as busy: `onRefresh` itself must not send a
 * second request while one is under way (it would be a second journal record).
 */
export function RefreshButton({
  busy,
  onRefresh,
}: Readonly<{ busy: boolean; onRefresh: () => void }>) {
  const t = useTranslations('admin.common');
  return (
    <Button variant="secondary" size="s" aria-busy={busy} onClick={onRefresh}>
      {t('refresh')}
    </Button>
  );
}
