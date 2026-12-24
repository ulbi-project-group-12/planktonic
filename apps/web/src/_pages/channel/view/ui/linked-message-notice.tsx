import { useTranslations } from 'next-intl';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { Button, Typography } from '@/shared/ui';

interface LinkedMessageNoticeProps {
  /** `null`: nothing to say. */
  notice: 'failed' | 'notFound' | null;
  offline: boolean;
  retrying: boolean;
  onRetry: () => void;
  onDismiss: () => void;
  /** The notice took this many pixels more from the feed below (less, if negative), before paint. */
  onHeightChange: (delta: number) => void;
}

/**
 * Why a link to a message did not open on it (UL-861), above the feed like the unread bar. The feed
 * status region announces the same text: a live region that appears already filled is not reliably
 * announced.
 */
export function LinkedMessageNotice({
  notice,
  offline,
  retrying,
  onRetry,
  onDismiss,
  onHeightChange,
}: LinkedMessageNoticeProps) {
  const t = useTranslations('chat.feed');
  const tCommon = useTranslations('common.actions');
  const textRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const heightRef = useRef(0);
  const reportRef = useRef(onHeightChange);
  reportRef.current = onHeightChange;
  useLayoutEffect(() => {
    const box = boxRef.current;
    // With the gap that comes and goes with it.
    const gap = box?.parentElement ? parseFloat(getComputedStyle(box.parentElement).rowGap) : 0;
    const height = box ? box.offsetHeight + (gap || 0) : 0;
    const delta = height - heightRef.current;
    heightRef.current = height;
    if (delta !== 0) reportRef.current(delta);
  }, [notice, offline]);
  // Nothing to press offline: the request goes on by itself once the network is back.
  const hasRetry = notice === 'failed' && !offline;
  const hadRetryRef = useRef(hasRetry);
  useEffect(() => {
    // The pressed Retry goes away with a "not found" or a lost network: the text takes its focus.
    const lostRetry = hadRetryRef.current && !hasRetry;
    hadRetryRef.current = hasRetry;
    if (lostRetry && document.activeElement === document.body) textRef.current?.focus();
  }, [hasRetry]);
  if (notice === null) return null;
  return (
    <div
      ref={boxRef}
      data-link-notice
      className="flex shrink-0 items-center gap-2 rounded-button border border-line bg-surface px-3 py-2 shadow-sm max-desktop-s:py-1"
    >
      <div ref={textRef} tabIndex={-1} className="min-w-0 flex-1">
        <Typography size="caption" color="text-secondary">
          {notice === 'notFound' ? t('linkNotFound') : t(offline ? 'offlineHint' : 'loadFailed')}
        </Typography>
      </div>
      {hasRetry ? (
        <Button type="button" size="s" variant="secondary" loading={retrying} onClick={onRetry}>
          {tCommon('retry')}
        </Button>
      ) : null}
      <Button type="button" size="s" variant="subtle" onClick={onDismiss}>
        {t('linkNotFoundDismiss')}
      </Button>
    </div>
  );
}
