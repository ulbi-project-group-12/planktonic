'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { AlertCircle, Check, FileText, LoaderCircle, X } from 'lucide-react';
import { useApiErrorText } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Button } from '@/shared/ui';
import type { ComposerUpload } from '../model/file-uploads';

interface ComposerAttachmentsProps {
  uploads: ComposerUpload[];
  onRemove: (localId: string) => void;
}

/** A byte count as a localized `1.5 MB` / `340 KB`: the arguments of `format.number`. */
export function sizeParts(bytes: number): [number, Intl.NumberFormatOptions] {
  const megabytes = bytes / 1024 / 1024;
  return megabytes >= 1
    ? [megabytes, { style: 'unit', unit: 'megabyte', maximumFractionDigits: 1 }]
    : [Math.max(bytes / 1024, 0.1), { style: 'unit', unit: 'kilobyte', maximumFractionDigits: 1 }];
}

/** The files attached in the composer, under the input: name, size and upload state (UL-261). */
export function ComposerAttachments({ uploads, onRemove }: ComposerAttachmentsProps) {
  const t = useTranslations('chat.composer');
  const format = useFormatter();
  const errorText = useApiErrorText();
  if (uploads.length === 0) return null;

  return (
    <ul aria-label={t('attachments')} className="flex flex-col gap-1 px-3 pb-2">
      {uploads.map((upload) => (
        <li
          key={upload.localId}
          className={cn(
            'flex items-center gap-2 rounded-md border px-2 py-1.5 text-body-s',
            upload.status === 'error' ? 'border-danger' : 'border-line',
          )}
        >
          <FileText className="size-4 shrink-0 text-fg-muted" aria-hidden />
          <span className="min-w-0 truncate text-fg-primary">{upload.name}</span>
          <span className="shrink-0 text-caption text-fg-muted">
            {format.number(...sizeParts(upload.size))}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1 text-caption" role="status">
            {upload.status === 'uploading' ? (
              <>
                <LoaderCircle className="size-4 animate-spin text-fg-muted" aria-hidden />
                <span className="text-fg-muted">{t('uploading')}</span>
              </>
            ) : null}
            {upload.status === 'ready' ? (
              <>
                <Check className="size-4 text-fg-muted" aria-hidden />
                <span className="text-fg-muted">{t('uploaded')}</span>
              </>
            ) : null}
            {upload.status === 'error' ? (
              <>
                <AlertCircle className="size-4 text-danger" aria-hidden />
                <span className="text-danger">{errorText({ code: upload.errorCode })}</span>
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
        </li>
      ))}
    </ul>
  );
}
