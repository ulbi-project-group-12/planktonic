'use client';

import { type RefObject, useLayoutEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { cn } from '@/shared/lib';
import { Button } from '../button';
import { Spinner } from '../spinner';
import { Typography } from '../typography';

interface UnconfirmedNoticeProps {
  /** `useUnconfirmed` of `shared/api`. */
  unconfirmed: { isFailed: boolean; isReading: boolean; retry: () => void };
  loading: string;
  failed: string;
  /** What waits for the content too. Not read out: the page's live region or the field says it. */
  waits?: string;
  waitsClassName?: string;
  /** The background of the place it is in: it can cover something there. */
  className: string;
  /** Takes the focus that Retry had when the content is back and the notice goes. */
  onFocusLost: () => void;
  /** Retry: what can take the focus while the content is hidden, for a window that closes over it. */
  retryRef?: RefObject<HTMLButtonElement | null>;
}

/**
 * Says why content is not in view (UL-1120), next to a `Conceal`. In the channel below the list, whose
 * rows then keep their place, and not over it: an open editor and the person's unsent messages are
 * still shown there.
 */
export function UnconfirmedNotice({
  unconfirmed: { isFailed, isReading, retry },
  loading,
  failed,
  waits,
  waitsClassName,
  className,
  onFocusLost,
  retryRef,
}: UnconfirmedNoticeProps) {
  const tCommon = useTranslations('common.actions');
  const isBusy = isFailed && isReading;
  const isLoading = !isFailed || isReading;
  const ref = useRef<HTMLDivElement>(null);
  useFocusLost(ref, onFocusLost);
  return (
    // It takes its room from the hidden content and never moves what is below. Without that room
    // (large text on a small screen) it covers what is above by the height of Retry and scrolls,
    // from the bottom: Retry is what shows first.
    <div
      ref={ref}
      data-testid="unconfirmed-notice"
      className={cn('visible relative flex min-h-9 flex-col-reverse overflow-y-auto', className)}
    >
      <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-center gap-x-2 gap-y-1 desktop-s:min-h-11">
        {/* The spinner has its place also when it is not shown, and the text the width of the longer
            one: Retry does not move under the pointer. */}
        <div className="flex min-w-0 items-center gap-2">
          <Spinner size="s" aria-hidden className={cn('shrink-0', !isLoading && 'invisible')} />
          <Typography
            as="span"
            size="body-s"
            color="text-secondary"
            data-other={isFailed ? loading : failed}
            className="min-w-0 after:invisible after:block after:h-0 after:overflow-hidden after:content-[attr(data-other)]"
          >
            {isFailed ? failed : loading}
          </Typography>
        </div>
        {waits ? (
          <Typography
            as="span"
            size="caption"
            color="text-secondary"
            aria-hidden
            className={cn('w-full text-center', waitsClassName)}
          >
            {waits}
          </Typography>
        ) : null}
        {/* Also during a read, which it gives up and asks anew. Not `loading`: that disables it, and
            Chromium takes the focus from a disabled button. */}
        <Button
          ref={retryRef}
          data-slot="unconfirmed-retry"
          type="button"
          size="s"
          variant="secondary"
          // Inside: the scrolling box would cut it off.
          className="focus-visible:ring-inset"
          aria-busy={isBusy || undefined}
          onClick={retry}
        >
          {tCommon('retry')}
        </Button>
      </div>
    </div>
  );
}

function useFocusLost(ref: RefObject<HTMLElement | null>, onFocusLost: () => void) {
  const latestRef = useRef(onFocusLost);
  useLayoutEffect(() => {
    latestRef.current = onFocusLost;
  });
  useLayoutEffect(() => {
    const element = ref.current;
    return () => {
      if (!element?.contains(document.activeElement)) return;
      // After the whole update: what is to take the focus is still hidden now.
      queueMicrotask(() => {
        if (document.activeElement === document.body) latestRef.current();
      });
    };
  }, [ref]);
}
