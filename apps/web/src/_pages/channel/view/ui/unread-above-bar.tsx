import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowUp, CheckCheck } from 'lucide-react';
import { Button, Typography } from '@/shared/ui';

interface UnreadAboveBarProps {
  /** Foreign unread messages above the first visible row; zero hides the bar. */
  count: number;
  markPending: boolean;
  /** The last explicit mark failed; the bar stays and its button becomes Retry. */
  markError: unknown;
  /** The explicit mark succeeded; focus returns to the feed before the bar disappears. */
  markSucceeded: boolean;
  onGo: () => void;
  onMarkAllRead: () => void;
  onFocusFeed: () => void;
}

/**
 * The escape hatch of contiguous reading (UL-788): while unread messages lie above the viewport,
 * offers an explicit jump to the first one and an explicit mark of the whole channel. The visible
 * count is not a live region (a busy channel would chatter); a separate polite status announces
 * only the bar's appearance and the outcome of its explicit mark action.
 */
export function UnreadAboveBar({
  count,
  markPending,
  markError,
  markSucceeded,
  onGo,
  onMarkAllRead,
  onFocusFeed,
}: UnreadAboveBarProps) {
  const t = useTranslations('chat.feed.unreadAbove');
  const tCommon = useTranslations('common.actions');
  const [announcement, setAnnouncement] = useState<{ id: number; text: string } | null>(null);
  const visibleRef = useRef(false);
  const errorId = useId();

  const announce = useCallback((text: string) => {
    setAnnouncement((current) => ({ id: (current?.id ?? 0) + 1, text }));
  }, []);

  useEffect(() => {
    const appeared = count > 0 && !visibleRef.current;
    visibleRef.current = count > 0;
    if (!appeared) return undefined;
    // A live region update is posted after the render that made the bar visible, so the
    // announcement is not swallowed with the region's own appearance.
    const frame = requestAnimationFrame(() => {
      announce(t('status'));
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [count, t, announce]);

  useEffect(() => {
    if (markError == null) return undefined;
    const frame = requestAnimationFrame(() => {
      announce(t('markFailed'));
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [markError, t, announce]);

  useEffect(() => {
    if (!markSucceeded) return undefined;
    onFocusFeed();
    const frame = requestAnimationFrame(() => {
      announce(t('marked'));
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [markSucceeded, onFocusFeed, t, announce]);

  return (
    <>
      <p role="status" aria-label={t('statusRegion')} className="sr-only">
        {announcement ? <span key={announcement.id}>{announcement.text}</span> : null}
      </p>
      {count > 0 ? (
        <div
          role="region"
          className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-button border border-line bg-surface px-3 py-2 shadow-sm"
          aria-label={t('region')}
        >
          <Typography size="body-s" className="min-w-40 flex-1">
            {t('title', { count })}
          </Typography>
          {markError != null ? (
            <Typography as="p" size="caption" color="danger" id={errorId} className="w-full">
              {t('markFailed')}
            </Typography>
          ) : null}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button type="button" size="s" variant="secondary" onClick={onGo}>
              <ArrowUp className="size-3.5" aria-hidden />
              {t('go')}
            </Button>
            <Button
              type="button"
              size="s"
              loading={markPending}
              aria-describedby={markError != null ? errorId : undefined}
              onClick={onMarkAllRead}
            >
              <CheckCheck className="size-3.5" aria-hidden />
              {markError != null ? tCommon('retry') : t('markAll')}
            </Button>
          </div>
        </div>
      ) : null}
    </>
  );
}
