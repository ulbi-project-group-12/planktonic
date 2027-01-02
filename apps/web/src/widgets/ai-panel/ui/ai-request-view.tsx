'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useRef } from 'react';
import { AiAnswer, type RateLimitWait, useSendFailure } from '@/entities/ai-request';
import { type AiRequest, type Unconfirmed, useApiErrorText } from '@/shared/api';
import { Button, Spinner } from '@/shared/ui';
import { Conceal } from '@/shared/ui/conceal';
import { UnconfirmedNotice } from '@/shared/ui/unconfirmed-notice';
import { CatchUpCoverage, CatchUpHeading } from './catch-up';
import { PanelScroll } from './panel-scroll';
import { focusIfLost } from '../model/focus-if-lost';
import { isRetryable } from '../model/retryable';

const MINUTE_MS = 60_000;

interface AiRequestViewProps {
  /** `null`: nothing asked yet; only the (empty) live region is rendered. */
  requestId: string | null;
  /** Not there until the first read of a reopened panel answers. */
  request: AiRequest | undefined;
  /** Set while the answer is kept out of view, until a read has confirmed it. */
  unconfirmed: Unconfirmed | null;
  /** The answer so far, while it is being written; `null` when there is none to show. */
  preview: string | null;
  /** Several reads in a row have failed; the polling goes on. */
  unreachable: boolean;
  cancelling: boolean;
  cancelError: unknown;
  onCancel: () => void;
  onNewQuestion: () => void;
  /** The failed question is being asked again. */
  retrying: boolean;
  /** Why asking it again was refused. */
  retryError: unknown;
  /** Set while the rate limit lasts. */
  wait: RateLimitWait | null;
  onRetry: () => void;
  /** Drops a question whose state cannot be read, for good. */
  onForget: () => void;
  /** A source of the answer was opened in this tab. */
  onOpenSource?: () => void;
}

export function AiRequestView({
  requestId,
  request,
  unconfirmed,
  preview,
  unreachable,
  cancelling,
  cancelError,
  onCancel,
  onNewQuestion,
  retrying,
  retryError,
  wait,
  onRetry,
  onForget,
  onOpenSource,
}: AiRequestViewProps) {
  const t = useTranslations('ai.request');
  const tCatchUp = useTranslations('ai.catchUp');
  const errorText = useApiErrorText();
  const status = request?.status;
  const answer = status === 'DONE' ? request?.result : undefined;
  const waiting = status === 'QUEUED' || status === 'RUNNING';
  const retryable = isRetryable(request);
  const failure = useSendFailure(retryError, retryable ? wait : null);
  const isCatchUp = request?.kind === 'CATCHUP';
  const label = isCatchUp
    ? tCatchUp('title')
    : answer || preview !== null
      ? t('content')
      : t('question');
  const eta = status === 'QUEUED' ? etaText(t, request?.etaMs) : undefined;

  // The form is gone once the question is accepted, Cancel is disabled while it is loading and gone
  // once the question ends: each takes the focus with it. It goes to the state and never to a
  // button: an Enter pressed twice or held would press that one too.
  const statusRef = useRef<HTMLDivElement>(null);
  const isAnswered = Boolean(answer);
  const previousRef = useRef({
    requestId,
    cancelling,
    retrying,
    waiting,
    unreachable,
    isAnswered,
  });
  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = { requestId, cancelling, retrying, waiting, unreachable, isAnswered };
    if (requestId === null) return;
    const accepted = previous.requestId === null;
    const cancelEnded = previous.cancelling && !cancelling;
    // "Retry" is disabled while it is loading and gone once it is accepted.
    const retryEnded = previous.retrying && !retrying;
    // Cancel and "New question" take each other's place.
    const waitingChanged = previous.waiting !== waiting;
    // "Forget" goes once the question can be read again.
    const readAgain = previous.unreachable && !unreachable;
    // Lost access takes the answer away, with a source that had the focus.
    const answerGone = previous.isAnswered && !isAnswered;
    if (accepted || cancelEnded || retryEnded || waitingChanged || readAgain || answerGone)
      focusIfLost(statusRef.current);
  }, [requestId, cancelling, retrying, waiting, unreachable, isAnswered]);

  // Below a long question the message would be out of sight.
  const cancelErrorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (cancelError) cancelErrorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [cancelError]);
  const retryFailureRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (retryError) retryFailureRef.current?.scrollIntoView({ block: 'nearest' });
  }, [retryError]);

  return (
    <>
      {/* Always mounted, so that a screen reader hears each change. */}
      <div
        ref={statusRef}
        role="status"
        aria-live="polite"
        tabIndex={-1}
        // Empty but still in the tree: it takes back the gap below it.
        className="outline-none empty:-mb-3"
      >
        {requestId !== null && !request && !unreachable ? (
          <p className="flex items-center gap-2">
            <Spinner size="s" aria-hidden />
            {t('loading')}
          </p>
        ) : null}
        {/* Not above an answer: it would move the links in it, and the reads go on by themselves. */}
        {unreachable && answer === undefined ? <p>{t('unreachable')}</p> : null}
        {status === 'QUEUED' ? (
          <>
            <p>{t('queued')}</p>
            {request?.position != null ? (
              <p>{t('position', { position: request.position })}</p>
            ) : null}
          </>
        ) : null}
        {status === 'RUNNING' ? (
          <p className="flex items-center gap-2">
            <Spinner size="s" aria-hidden />
            {t('running')}
          </p>
        ) : null}
        {/* The notice by the answer shows the same in sight. */}
        {answer ? (
          <p className="sr-only">
            {unconfirmed ? t(unconfirmed.isFailed ? 'unreachable' : 'loading') : t('done')}
          </p>
        ) : null}
        {answer === null ? <p>{t('hidden')}</p> : null}
        {status === 'CANCELLED' ? <p>{t('cancelled')}</p> : null}
        {status === 'ERROR' ? (
          <p className="text-danger">{errorText(request?.error, 'ai.generation_failed')}</p>
        ) : null}
      </div>
      {/*
       * Outside the status, which is read out whole at every change. It keeps its line while the
       * estimate is absent.
       */}
      {status === 'QUEUED' ? (
        <p className={eta ? '-mt-3' : 'invisible -mt-3'} aria-hidden={!eta}>
          {eta ?? '\u00a0'}
        </p>
      ) : null}
      {requestId !== null ? (
        <PanelScroll label={request ? label : undefined}>
          {isCatchUp ? <CatchUpHeading /> : null}
          {request?.question ? (
            <p className="border-l-2 border-line-strong pl-3 break-words whitespace-pre-wrap text-fg-primary">
              {request.question}
            </p>
          ) : null}
          {answer ? (
            <Conceal isConcealed={unconfirmed !== null} className="flex flex-col gap-3">
              {answer.catchup ? <CatchUpCoverage {...answer.catchup} /> : null}
              <AiAnswer result={answer} onNavigate={onOpenSource} className="text-fg-primary" />
            </Conceal>
          ) : null}
          {cancelError && waiting ? (
            <p ref={cancelErrorRef} role="alert" className="text-danger">
              {t('cancelNotSent')}
            </p>
          ) : null}
          {/*
           * One block, so that the scroll shows the wait with its refusal. Mounted before there is
           * one to tell, and never `display: none`, so that a screen reader hears its first text.
           * Empty, it takes back the gap above it.
           */}
          {retryable ? (
            <div ref={retryFailureRef} className={failure.errorMessage ? undefined : '-mt-3'}>
              {failure.errorMessage ? (
                <p role="alert" className="text-danger">
                  {failure.errorMessage}
                </p>
              ) : null}
              <p role="status" className="mt-1 empty:mt-0">
                {failure.waitMessage}
              </p>
            </div>
          ) : null}
          {preview !== null ? (
            // Last, so that it grows away from what is above. Plain text, since half a Markdown
            // document would jump with every piece; and never read out piece by piece.
            <p
              aria-live="off"
              data-slot="ai-answer-preview"
              className="break-words whitespace-pre-wrap text-fg-primary"
            >
              {preview}
            </p>
          ) : null}
        </PanelScroll>
      ) : null}
      {/* Above the buttons: it takes its room from the scroll, so that none of them moves. With large
          text on a small screen there is not enough of it, and the notice scrolls instead. */}
      {unconfirmed ? (
        <UnconfirmedNotice
          unconfirmed={unconfirmed}
          loading={t('loading')}
          failed={t('unreachable')}
          className="min-h-0"
          onFocusLost={() => {
            focusIfLost(statusRef.current);
          }}
        />
      ) : null}
      {waiting ? (
        <Button
          // Apart from "New question": the one must not turn into the other under the focus.
          key="cancel"
          variant="secondary"
          className="self-end"
          loading={cancelling}
          onClick={onCancel}
        >
          {t('cancel')}
        </Button>
      ) : requestId !== null ? (
        // Also while nothing has loaded yet, so an unreachable request never traps the panel.
        <div key="new" className="flex justify-end gap-2">
          {unreachable && !request ? (
            <Button variant="secondary" onClick={onForget}>
              {t('forget')}
            </Button>
          ) : null}
          {retryable ? (
            <Button
              variant="secondary"
              loading={retrying}
              disabled={failure.waiting}
              onClick={onRetry}
            >
              {t('retry')}
            </Button>
          ) : null}
          {/* Not while the retry is on its way: its answer takes the screen over. */}
          <Button variant="secondary" disabled={retrying} onClick={onNewQuestion}>
            {t('newQuestion')}
          </Button>
        </div>
      ) : null}
    </>
  );
}

/** The estimate in words, rounded up; nothing while the server has none. */
function etaText(t: ReturnType<typeof useTranslations<'ai.request'>>, etaMs: number | undefined) {
  if (etaMs === undefined) return undefined;
  if (etaMs < MINUTE_MS) return t('etaSoon');
  const minutes = Math.ceil(etaMs / MINUTE_MS);
  return minutes <= 60
    ? t('etaMinutes', { minutes })
    : t('etaHours', { hours: Math.ceil(minutes / 60) });
}
