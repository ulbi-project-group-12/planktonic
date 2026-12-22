'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useRef } from 'react';
import { useApiErrorText, type AiRequest } from '@/shared/api';
import { Button, Markdown, Spinner } from '@/shared/ui';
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

  // The form that had the focus is gone once the question is accepted, and Cancel loses it while
  // it is loading. A panel opened on a stored question is left to the dialog.
  const buttonRef = useRef<HTMLButtonElement>(null);
  const previousRef = useRef({ requestId, cancelling });
  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = { requestId, cancelling };
    const accepted = previous.requestId === null && requestId !== null;
    if (accepted || (previous.cancelling && !cancelling)) focusIfLost(buttonRef.current);
  }, [requestId, cancelling]);

  return (
    <>
      {request?.question ? (
        <p className="border-l-2 border-line-strong pl-3 break-words whitespace-pre-wrap text-fg-primary">
          {request.question}
        </p>
      ) : null}
      {/* Always mounted, so that a screen reader hears each change. */}
      <div role="status" aria-live="polite" className="empty:hidden">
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
      {status === 'DONE' && request?.result ? (
        <Markdown content={request.result.text} className="break-words text-fg-primary" />
      ) : null}
      {cancelError && waiting ? (
        <p role="alert" className="text-danger">
          {t('cancelNotSent')}
        </p>
      ) : null}
      {waiting ? (
        <Button
          ref={buttonRef}
          variant="secondary"
          className="self-end"
          loading={cancelling}
          onClick={onCancel}
        >
          {t('cancel')}
        </Button>
      ) : requestId !== null ? (
        // Also while nothing has loaded yet, so an unreachable request never traps the panel.
        <Button ref={buttonRef} variant="secondary" className="self-end" onClick={onNewQuestion}>
          {t('newQuestion')}
        </Button>
      ) : null}
    </>
  );
}
