'use client';

import { type RefObject, useLayoutEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { LoaderCircle } from 'lucide-react';
import { Button, Spinner, Typography } from '@/shared/ui';
import type { Unconfirmed } from '../model/unconfirmed';

interface UnconfirmedNoticeProps {
  unconfirmed: Unconfirmed;
  loading: string;
  failed: string;
  /** Whether a composer below waits for the content too. */
  holdsSending: boolean;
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
  holdsSending,
  onFocusLost,
}: UnconfirmedNoticeProps) {
  const tCommon = useTranslations('common.actions');
  const tComposer = useTranslations('chat.composer');
  // While nobody has answered yet, Retry gives the read up and asks anew.
  const isBusy = isFailed && isReading;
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
      {/* Not `loading`, which disables it: Chromium takes the focus from a disabled button. */}
      <Button
        type="button"
        size="s"
        variant="secondary"
        aria-disabled={isBusy || undefined}
        aria-busy={isBusy || undefined}
        onClick={isBusy ? undefined : retry}
      >
        {isBusy ? <LoaderCircle className="animate-spin" aria-hidden /> : null}
        {tCommon('retry')}
      </Button>
      {holdsSending ? (
        // A wide composer says it itself, and to a screen reader at any width.
        <Typography
          as="span"
          size="caption"
          color="text-secondary"
          aria-hidden
          className="w-full text-center desktop-s:hidden"
        >
          {tComposer('sendWaitsForPage')}
        </Typography>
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
