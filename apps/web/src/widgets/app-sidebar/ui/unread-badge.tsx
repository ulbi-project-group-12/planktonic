import { useTranslations } from 'next-intl';
import { Badge } from '@/shared/ui';

/**
 * The unread counter of a sidebar entry (UL-229): nothing at zero, the UI-kit badge otherwise.
 * The badge shows 99+ past 99, so the exact count is read out to screen readers instead.
 */
export function UnreadBadge({ count }: { count: number }) {
  const t = useTranslations('layout.sidebar');
  if (count <= 0) return null;
  return (
    <>
      <span aria-hidden>
        <Badge count={count} />
      </span>{' '}
      <span className="sr-only">{t('unreadCount', { count })}</span>
    </>
  );
}
