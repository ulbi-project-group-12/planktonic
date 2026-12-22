'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useRef } from 'react';
import { useApiErrorText, type AiRequest } from '@/shared/api';
import { Button, Markdown, Spinner } from '@/shared/ui';
import { PanelScroll } from './panel-scroll';
import { focusIfLost } from '../model/focus-if-lost';

interface AiRequestViewProps {
  /** `null`: nothing asked yet; only the (empty) live region is rendered. */
  requestId: string | null;
  /** Not there until the first read of a reopened panel answers. */
  request: AiRequest | undefined;
  /** Several reads in a row have failed; the polling goes on. */
  unreachable: boolean;
  cancelling: boolean;
  cancelError: unknown;
  onCancel: () => void;
  onNewQuestion: () => void;
}

export function AiRequestView({
  requestId,
  request,
  unreachable,
  cancelling,
  cancelError,
  onCancel,
  onNewQuestion,
}: AiRequestViewProps) {
  const t = useTranslations('ai.request');
  const errorText = useApiErrorText();
  const status = request?.status;
  const waiting = status === 'QUEUED' || status === 'RUNNING';

  // The form is gone once the question is accepted, Cancel is disabled while it is loading and gone
  // once the question ends: each takes the focus with it. It goes to the state and never to a
  // button: an Enter pressed twice or held would press that one too.
  const statusRef = useRef<HTMLDivElement>(null);
  const previousRef = useRef({ requestId, cancelling, waiting });
  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = { requestId, cancelling, waiting };
    if (requestId === null) return;
    const accepted = previous.requestId === null;
    const cancelEnded = previous.cancelling && !cancelling;
    const questionEnded = previous.waiting && !waiting;
    if (accepted || cancelEnded || questionEnded) focusIfLost(statusRef.current);
  }, [requestId, cancelling, waiting]);

  return (
    <>
      {/* Always mounted, so that a screen reader hears each change. */}
      <div
        ref={statusRef}
        role="status"
        aria-live="polite"
        tabIndex={-1}
        className="outline-none empty:hidden"
      >
        {requestId !== null && !request && !unreachable ? (
          <p className="flex items-center gap-2">
            <Spinner size="s" aria-hidden />
            {t('loading')}
          </p>
        ) : null}
        {unreachable ? <p>{t('unreachable')}</p> : null}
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
        {status === 'DONE' ? <p className="sr-only">{t('done')}</p> : null}
        {status === 'CANCELLED' ? <p>{t('cancelled')}</p> : null}
        {status === 'ERROR' ? (
          <p className="text-danger">{errorText(request?.error, 'ai.generation_failed')}</p>
        ) : null}
      </div>
      {requestId !== null ? (
        <PanelScroll label={status === 'DONE' ? t('content') : undefined}>
          {request?.question ? (
            <p className="border-l-2 border-line-strong pl-3 break-words whitespace-pre-wrap text-fg-primary">
              {request.question}
            </p>
          ) : null}
          {status === 'DONE' && request?.result ? (
            <Markdown content={request.result.text} className="break-words text-fg-primary" />
          ) : null}
        </PanelScroll>
      ) : null}
      {cancelError && waiting ? (
        <p role="alert" className="text-danger">
          {t('cancelNotSent')}
        </p>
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
        <Button key="new" variant="secondary" className="self-end" onClick={onNewQuestion}>
          {t('newQuestion')}
        </Button>
      ) : null}
    </>
  );
}
