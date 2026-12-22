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

/**
 * Why a file failed and, where it can help, "Retry" (UL-272). The text sits in a `role="alert"`
 * element that appears with the error, so a screen reader announces it. A rate limit names the
 * wait and enables "Retry" when it is over.
 */
function UploadFailureRow({
  name,
  failure,
  onRetry,
}: {
  name: string;
  failure: UploadFailure;
  onRetry?: () => void;
}) {
  const t = useTranslations('chat.composer');
  const errorText = useApiErrorText();
  const seconds = useSecondsUntil(failure.retryAt);

  let text: string;
  switch (failure.reason) {
    case 'network':
      text = t('uploadErrors.network');
      break;
    case 'expired':
      text = t('uploadErrors.expired');
      break;
    case 'rate_limited':
      text =
        seconds > 0
          ? t('uploadErrors.rateLimited', { seconds })
          : t('uploadErrors.rateLimitedOver');
      break;
    default:
      text =
        failure.code === undefined
          ? t('uploadErrors.failed')
          : errorText({ code: failure.code, params: failure.params }, 'request.failed');
  }

  return (
    <div className="flex items-center gap-2 text-caption">
      <AlertCircle className="size-4 shrink-0 text-danger" aria-hidden />
      <span role="alert" className="min-w-0 flex-1 text-danger">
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

/** The files attached in the composer, under the input: name, size and upload state (UL-261). */
export function ComposerAttachments({ uploads, onRemove, onRetry }: ComposerAttachmentsProps) {
  const t = useTranslations('chat.composer');
  const format = useFormatter();
  if (uploads.length === 0) return null;

  return (
    <ul
      aria-label={t('attachments')}
      // Below `desktop-s` several files scroll here, so that they do not push Send off (UL-855).
      className="flex flex-col gap-1 px-3 pb-2 max-desktop-s:max-h-32 max-desktop-s:overflow-y-auto phone-short:max-h-16"
    >
      {uploads.map((upload) => (
        <li
          key={upload.localId}
          className={cn(
            'flex flex-col gap-1 rounded-md border px-2 py-1.5 text-body-s',
            upload.status === 'error' ? 'border-danger' : 'border-line',
          )}
        >
          <div className="flex items-center gap-2">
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
  );
}
