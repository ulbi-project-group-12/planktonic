'use client';

import { useTranslations } from 'next-intl';
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { remainingWaitMs, useSecondsLeft } from '@/shared/lib';
import { Button, Typography } from '@/shared/ui';
import {
  isRepeatedRefusal,
  type OutgoingMessage,
  type OutgoingMessageFailure,
  type SendAnnouncement,
  sendAnnouncement,
} from '../model/outgoing-messages';

interface FailedSendNoticeProps {
  failure: OutgoingMessageFailure;
  /** The id of the row's "Not sent: …" caption. */
  captionId: string;
  /** Retry is off for another reason than a rate limit. */
  disabled: boolean;
  onRetry: () => void;
  /** In the place of "Retry" when a retry cannot help. */
  instead: ReactNode;
  /** The other buttons of the row. */
  children: ReactNode;
}

/**
 * The buttons of a failed send. A rate limit keeps "Retry" off and counts the seconds down; the
 * count stands after the buttons, so none of them moves when it goes.
 */
export function FailedSendNotice({
  failure,
  captionId,
  disabled,
  onRetry,
  instead,
  children,
}: FailedSendNoticeProps) {
  const t = useTranslations('common');
  const countdownId = useId();
  const seconds = useSecondsLeft(failure.wait ?? null);

  return (
    <div className="flex items-center gap-2">
      {failure.retryable ? (
        <Button
          type="button"
          variant="secondary"
          size="s"
          disabled={disabled || seconds > 0}
          aria-describedby={seconds > 0 ? `${captionId} ${countdownId}` : captionId}
          onClick={onRetry}
        >
          {t('actions.retry')}
        </Button>
      ) : (
        instead
      )}
      {children}
      {seconds > 0 ? (
        // Not live, also inside a log: a screen reader would read out every second.
        <Typography
          as="span"
          size="caption"
          color="text-muted"
          id={countdownId}
          aria-live="off"
          className="min-w-0"
        >
          {t('rateLimit.retryIn', { seconds })}
        </Typography>
      ) : null}
    </div>
  );
}

/** Calls `onReady` once, when the last of the rows' rate limits is over. `onReady` must be stable. */
export function useRetryReady(rows: readonly OutgoingMessage[], onReady: () => void): void {
  const last = rows
    .flatMap((row) => (row.status === 'failed' && row.failure.wait ? [row.failure.wait] : []))
    .toSorted((a, b) => a.wallEnd - b.wallEnd)
    .at(-1);

  useEffect(() => {
    if (last === undefined || remainingWaitMs(last) === 0) return undefined;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const left = remainingWaitMs(last);
      if (left === 0) onReady();
      else timer = setTimeout(check, Math.min(left, 1000));
    };
    timer = setTimeout(check, Math.min(remainingWaitMs(last), 1000));
    return () => {
      clearTimeout(timer);
    };
  }, [last, onReady]);
}

/**
 * What a screen reader is told of the rate limits of a thread's replies: the refusal with its wait,
 * and that the wait is over. The channel feed says the same in its own send status.
 */
export function useWaitStatus(rows: readonly OutgoingMessage[]): string {
  const t = useTranslations('chat.feed');
  const tWait = useTranslations('common.rateLimit');
  const previousRef = useRef(rows);
  const [said, setSaid] = useState<SendAnnouncement | null>(null);

  useEffect(() => {
    const next = sendAnnouncement(previousRef.current, rows, []);
    previousRef.current = rows;
    if (next === null) return;
    // Every other news empties the status, so that the next refusal is heard again.
    setSaid((current) => {
      if (next.kind !== 'failed' || next.failure.wait === undefined) return null;
      return isRepeatedRefusal(current, next) ? current : next;
    });
  }, [rows]);
  useRetryReady(
    rows,
    useCallback(() => {
      setSaid({ kind: 'ready' });
    }, []),
  );

  if (said?.kind === 'ready') return tWait('ready');
  if (said?.kind !== 'failed' || said.failure.wait === undefined) return '';
  return t('announce.failedWaiting', {
    reason: t('failure.rate_limited'),
    seconds: Math.ceil(said.failure.wait.ms / 1000),
  });
}
