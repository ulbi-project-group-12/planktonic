'use client';

import { useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { AlertCircle, Check, FileText, LoaderCircle, RotateCw, X } from 'lucide-react';
import { useApiErrorText } from '@/shared/api';
import { fileSizeParts } from '@/shared/i18n';
import { cn } from '@/shared/lib';
import { Button, Progress } from '@/shared/ui';
import type { ComposerUpload } from '../model/file-uploads';
import { canRetry, type UploadFailure } from '../model/upload-errors';

interface ComposerAttachmentsProps {
  uploads: ComposerUpload[];
  onRemove: (localId: string) => void;
  /** Uploads a failed file again (UL-272); offered only where a retry can help. */
  onRetry?: (localId: string) => void;
  /**
   * Below `desktop-s` the files scroll in a box of limited height, so that they do not push Send
   * off the screen, and a line under them, always in view, names the failed ones (UL-855).
   */
  compact?: boolean;
}

/** Whole seconds until `at`, counting down once a second; 0 when it is past or unset. */
function useSecondsUntil(at: number | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === undefined) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= at) clearInterval(timer);
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [at]);
  return at === undefined ? 0 : Math.max(0, Math.ceil((at - now) / 1000));
}

/** Why a file failed, and the seconds a rate limit still asks to wait. */
function useFailureText(failure: UploadFailure): { text: string; seconds: number } {
  const t = useTranslations('chat.composer');
  const errorText = useApiErrorText();
  const seconds = useSecondsUntil(failure.retryAt);

  switch (failure.reason) {
    case 'network':
      return { text: t('uploadErrors.network'), seconds };
    case 'expired':
      return { text: t('uploadErrors.expired'), seconds };
    case 'rate_limited':
      return {
        text:
          seconds > 0
            ? t('uploadErrors.rateLimited', { seconds })
            : t('uploadErrors.rateLimitedOver'),
        seconds,
      };
    default:
      return {
        text:
          failure.code === undefined
            ? t('uploadErrors.failed')
            : errorText({ code: failure.code, params: failure.params }, 'request.failed'),
        seconds,
      };
  }
}

/**
 * Why a file failed and, where it can help, "Retry" (UL-272). The text sits in a `role="alert"`
 * element that appears with the error, so a screen reader announces it. A rate limit names the
 * wait and enables "Retry" when it is over.
 */
function UploadFailureRow({
  name,
  failure,
  onRetry,
  compact,
}: {
  name: string;
  failure: UploadFailure;
  onRetry?: () => void;
  compact: boolean;
}) {
  const t = useTranslations('chat.composer');
  const { text, seconds } = useFailureText(failure);

  return (
    <div className={cn('flex items-center gap-2 text-caption', compact && 'phone-short:max-w-1/2')}>
      <AlertCircle className="size-4 shrink-0 text-danger" aria-hidden />
      <span
        role="alert"
        className={cn('min-w-0 flex-1 text-danger', compact && 'phone-short:truncate')}
      >
        {text}
      </span>
      {onRetry && canRetry(failure) ? (
        <Button
          type="button"
          size="s"
          variant="secondary"
          disabled={seconds > 0}
          aria-label={t('retryUpload', { name })}
          onClick={onRetry}
        >
          <RotateCw aria-hidden />
          {t('retry')}
        </Button>
      ) : null}
    </div>
  );
}

function FailureText({ failure }: { failure: UploadFailure }) {
  return <span>{useFailureText(failure).text} </span>;
}

/**
 * The failed files and why, each reason once, under the scrolling list of a narrow screen: their
 * rows may be out of sight there, and Send would go without them unnoticed (UL-855). It takes its
 * height from the list, so the composer does not grow and no row moves when it appears. Hidden
 * from screen readers, which hear the alert of each row.
 */
function FailedFilesLine({ uploads }: { uploads: ComposerUpload[] }) {
  const t = useTranslations('chat.composer');
  const failed = uploads.filter((upload) => upload.status === 'error');
  if (failed.length === 0) return null;
  const reasons = new Map<string, UploadFailure>();
  for (const { failure } of failed) {
    const key = failure.code ?? failure.reason;
    const kept = reasons.get(key);
    // Of several rate limits the longest wait: "you can retry now" has to be true for each file.
    if (!kept || (failure.retryAt ?? 0) > (kept.retryAt ?? 0)) reasons.set(key, failure);
  }

  return (
    <div
      aria-hidden
      data-testid="failed-files"
      className={cn(
        'flex shrink-0 items-start gap-2 px-3 py-0.5 text-caption text-danger desktop-s:hidden',
        // The row of a single file fits in the box, except on a low screen.
        uploads.length === 1 && 'max-desktop-s:hidden phone-short:flex',
      )}
    >
      <AlertCircle className="size-4 shrink-0" />
      <div className="min-w-0 flex-1 phone-short:flex phone-short:gap-2">
        <p className="min-w-0 truncate">
          {t('filesFailed', {
            failed: failed.length,
            total: uploads.length,
            names: failed.map((upload) => upload.name).join(', '),
          })}
        </p>
        <p className="line-clamp-2 phone-short:line-clamp-1 phone-short:max-w-3/5 phone-short:shrink-0">
          {[...reasons].map(([key, failure]) => (
            <FailureText key={key} failure={failure} />
          ))}
        </p>
      </div>
    </div>
  );
}

/** The files attached in the composer, under the input: name, size and upload state (UL-261). */
export function ComposerAttachments({
  uploads,
  onRemove,
  onRetry,
  compact = false,
}: ComposerAttachmentsProps) {
  const t = useTranslations('chat.composer');
  const format = useFormatter();
  if (uploads.length === 0) return null;

  return (
    <div
      className={cn(
        compact &&
          'max-desktop-s:flex max-desktop-s:max-h-32 max-desktop-s:flex-col phone-short:max-h-16',
      )}
    >
      <ul
        aria-label={t('attachments')}
        className={cn(
          'flex flex-col gap-1 px-3 pb-2',
          compact && 'max-desktop-s:min-h-0 max-desktop-s:overflow-y-auto phone-short:pb-1',
        )}
      >
        {uploads.map((upload) => (
          <li
            key={upload.localId}
            className={cn(
              'flex flex-col gap-1 rounded-md border px-2 py-1.5 text-body-s',
              upload.status === 'error' ? 'border-danger' : 'border-line',
              // One line on a low screen: a higher row hides its Remove at the end of the scroll.
              compact &&
                upload.status === 'error' &&
                'phone-short:flex-row phone-short:items-center',
            )}
          >
            <div
              className={cn(
                'flex items-center gap-2',
                compact && 'phone-short:min-w-0 phone-short:flex-1',
              )}
            >
              <FileText className="size-4 shrink-0 text-fg-muted" aria-hidden />
              <span className="min-w-0 truncate text-fg-primary">{upload.name}</span>
              <span className="shrink-0 text-caption text-fg-muted">
                {format.number(...fileSizeParts(upload.size))}
              </span>
              <span className="ml-auto flex shrink-0 items-center gap-1 text-caption" role="status">
                {upload.status === 'uploading' ? (
                  <>
                    <LoaderCircle className="size-4 animate-spin text-fg-muted" aria-hidden />
                    <span className="text-fg-muted tabular-nums">
                      {t('uploadingPercent', { percent: upload.progress })}
                    </span>
                  </>
                ) : null}
                {upload.status === 'ready' ? (
                  <>
                    <Check className="size-4 text-fg-muted" aria-hidden />
                    <span className="text-fg-muted">{t('uploaded')}</span>
                  </>
                ) : null}
              </span>
              <Button
                type="button"
                size="icon"
                variant="secondary"
                aria-label={t('removeFile', { name: upload.name })}
                onClick={() => {
                  onRemove(upload.localId);
                }}
              >
                <X />
              </Button>
            </div>
            {upload.status === 'error' ? (
              <UploadFailureRow
                name={upload.name}
                failure={upload.failure}
                compact={compact}
                onRetry={
                  onRetry
                    ? () => {
                        onRetry(upload.localId);
                      }
                    : undefined
                }
              />
            ) : null}
            {upload.status === 'uploading' ? (
              <Progress
                value={upload.progress}
                aria-label={t('uploadProgress', { name: upload.name })}
                className="h-1"
              />
            ) : null}
          </li>
        ))}
      </ul>
      {compact ? <FailedFilesLine uploads={uploads} /> : null}
    </div>
  );
}
