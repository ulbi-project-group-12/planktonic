'use client';

import { type RefObject, useLayoutEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { Button, Spinner, Typography } from '@/shared/ui';
import type { Unconfirmed } from '../model/unconfirmed';

interface UnconfirmedNoticeProps {
  unconfirmed: Unconfirmed;
  loading: string;
  failed: string;
  /** Takes the focus that Retry had when the content is back and the notice goes. */
  onFocusLost: () => void;
}

/**
 * Says why the list above it is not in view (UL-1120). Below the list, whose rows then keep their
 * place, and not over it: an open editor and the person's unsent messages are still shown there.
 */
export function UnconfirmedNotice({
  unconfirmed: { isFailed, isReading, retry },
  loading,
  failed,
  onFocusLost,
}: UnconfirmedNoticeProps) {
  const tCommon = useTranslations('common.actions');
  const ref = useRef<HTMLDivElement>(null);
  useFocusLost(ref, onFocusLost);
  return (
    <div
      ref={ref}
      data-testid="unconfirmed-notice"
      className="flex min-h-11 shrink-0 flex-wrap items-center justify-center gap-2"
    >
      {isFailed ? null : <Spinner size="s" aria-hidden />}
      <Typography as="span" size="body-s" color="text-secondary">
        {isFailed ? failed : loading}
      </Typography>
      {isFailed ? (
        // Busy and not gone during the next read: the focus stays on it.
        <Button type="button" size="s" variant="secondary" loading={isReading} onClick={retry}>
          {tCommon('retry')}
        </Button>
      ) : null}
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
