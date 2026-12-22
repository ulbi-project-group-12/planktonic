import { useCallback, useEffect, useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowUp, CheckCheck } from 'lucide-react';
import { cn } from '@/shared/lib';
import { Button, Typography } from '@/shared/ui';

const MARKED_TEXT = { all: 'marked', part: 'markedPart', unknown: 'markedUnknown' } as const;

interface UnreadAboveBarProps {
  /** Foreign unread messages above the first visible row; zero hides the bar. */
  count: number;
  markPending: boolean;
  /** The last explicit mark failed; the bar stays and its button becomes Retry. */
  markError: unknown;
  /**
   * The explicit mark succeeded: announced, since the bar is usually gone by then. `part`: newer
   * messages are still unread. `unknown`: the server did not say whether any are.
   */
  marked?: 'all' | 'part' | 'unknown';
  onGo: () => void;
  onMarkAllRead: () => void;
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
  marked,
  onGo,
  onMarkAllRead,
}: UnreadAboveBarProps) {
  const t = useTranslations('chat.feed.unreadAbove');
  const tCommon = useTranslations('common.actions');
  const [announcement, setAnnouncement] = useState<{ id: number; text: string } | null>(null);
  const errorId = useId();

  const announce = useCallback((text: string) => {
    setAnnouncement((current) => ({ id: (current?.id ?? 0) + 1, text }));
  }, []);

  const shown = count > 0;
  useEffect(() => {
    if (!shown) return undefined;
    // A live region update is posted after the render that made the bar visible, so the
    // announcement is not swallowed with the region's own appearance.
    const frame = requestAnimationFrame(() => {
      announce(t('status'));
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [shown, t, announce]);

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
    if (!marked) return undefined;
    const frame = requestAnimationFrame(() => {
      announce(t(MARKED_TEXT[marked]));
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [marked, t, announce]);

  return (
    <>
      <p role="status" aria-label={t('statusRegion')} className="sr-only">
        {announcement ? <span key={announcement.id}>{announcement.text}</span> : null}
      </p>
      {shown ? (
        <div
          role="region"
          // One row on a narrow screen (UL-853); a failed mark needs a row of its own.
          className={cn(
            'flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-button border border-line bg-surface px-3 py-2 shadow-sm max-desktop-s:py-0.5',
            markError == null && 'max-desktop-s:flex-nowrap',
          )}
          aria-label={t('region')}
        >
          <Typography
            size="body-s"
            className="min-w-40 flex-1 max-desktop-s:line-clamp-2 max-desktop-s:min-w-0 max-desktop-s:text-caption"
          >
            {t('title', { count })}
          </Typography>
          {markError != null ? (
            <Typography as="p" size="caption" color="danger" id={errorId} className="w-full">
              {t('markFailed')}
            </Typography>
          ) : null}
          {/* Narrow: Mark all read is drawn left of the jump. At the right edge it would come to
              where the header's call summary button was when a call ends, and a tap meant for
              that button would mark the channel read (UL-855). */}
          <div className="ml-auto flex flex-wrap items-center gap-2 max-desktop-s:flex-row-reverse">
            <Button
              type="button"
              size="s"
              variant="secondary"
              className="max-desktop-s:relative max-desktop-s:size-11 max-desktop-s:px-0"
              onClick={onGo}
            >
              <ArrowUp className="size-5 desktop-s:size-3.5" aria-hidden />
              <span className="max-desktop-s:sr-only">{t('go')}</span>
            </Button>
            <Button
              type="button"
              size="s"
              loading={markPending}
              aria-describedby={markError != null ? errorId : undefined}
              // "Retry" stays in words.
              className={cn(
                'max-desktop-s:h-11',
                markError == null && 'max-desktop-s:relative max-desktop-s:w-11 max-desktop-s:px-0',
              )}
              onClick={onMarkAllRead}
            >
              {/* While loading the spinner takes the icon's place in the square button. */}
              <CheckCheck
                className={cn('size-5 desktop-s:size-3.5', markPending && 'max-desktop-s:hidden')}
                aria-hidden
              />
              <span className={cn(markError == null && 'max-desktop-s:sr-only')}>
                {markError != null ? tCommon('retry') : t('markAll')}
              </span>
            </Button>
          </div>
        </div>
      ) : null}
    </>
  );
}
