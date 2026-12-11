import { useTranslations } from 'next-intl';
import { Badge } from '@/shared/ui';

/**
 * The counters of a sidebar entry: unread messages (UL-229) and, apart from them, unread mentions
 * of the user (UL-236, the UI-kit "@N" badge, in front). Nothing at zero. The badges show 99+ past
 * 99, so the exact counts are read out to screen readers instead.
 */
export function UnreadBadge({ count, mentionCount = 0 }: { count: number; mentionCount?: number }) {
  const t = useTranslations('layout.sidebar');
  if (count <= 0 && mentionCount <= 0) return null;
  // A fragment, as before UL-236: the entry lays the badges out (its gap), and the text spaces keep
  // the read-out name apart ("busy 120 unread messages"), which a wrapping element would trim.
  return (
    <>
      {mentionCount > 0 ? (
        <>
          <span aria-hidden>
            <Badge count={mentionCount} mention />
          </span>{' '}
          <span className="sr-only">{t('mentionCount', { count: mentionCount })}</span>{' '}
        </>
      ) : null}
      {count > 0 ? (
        <>
          <span aria-hidden>
            <Badge count={count} />
          </span>{' '}
          <span className="sr-only">{t('unreadCount', { count })}</span>
        </>
      ) : null}
    </>
  );
}
