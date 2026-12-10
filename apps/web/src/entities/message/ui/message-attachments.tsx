import { useFormatter, useTranslations } from 'next-intl';
import { File, FileArchive, FileAudio, FileImage, FileText, FileVideo } from 'lucide-react';
import type { MessageAttachment } from '@app/contracts';

/** The icon of a file by its type (UL-263): an image keeps this block until previews (UL-267). */
export function AttachmentIcon({ mime }: { mime: string }) {
  const className = 'size-5 shrink-0 text-fg-muted';
  if (mime.startsWith('image/')) return <FileImage className={className} aria-hidden />;
  if (mime.startsWith('video/')) return <FileVideo className={className} aria-hidden />;
  if (mime.startsWith('audio/')) return <FileAudio className={className} aria-hidden />;
  if (mime === 'application/zip') return <FileArchive className={className} aria-hidden />;
  if (mime.startsWith('text/') || mime === 'application/pdf' || mime.includes('officedocument')) {
    return <FileText className={className} aria-hidden />;
  }
  return <File className={className} aria-hidden />;
}

/** A byte count as a localized `1.5 MB` / `340 KB`: the arguments of `format.number`. */
export function attachmentSizeParts(bytes: number): [number, Intl.NumberFormatOptions] {
  const megabytes = bytes / 1024 / 1024;
  return megabytes >= 1
    ? [megabytes, { style: 'unit', unit: 'megabyte', maximumFractionDigits: 1 }]
    : [Math.max(bytes / 1024, 0.1), { style: 'unit', unit: 'kilobyte', maximumFractionDigits: 1 }];
}

/** The files of a message in the feed (UL-263): type icon, name and size, one block each. */
export function MessageAttachments({ attachments }: { attachments: MessageAttachment[] }) {
  const t = useTranslations('chat.feed');
  const format = useFormatter();
  return (
    <ul aria-label={t('attachments')} className="mt-1 flex flex-col gap-1">
      {attachments.map((attachment) => (
        <li
          key={attachment.fileId}
          className="flex max-w-sm items-center gap-2 rounded-md border border-line bg-surface px-2.5 py-2"
        >
          <AttachmentIcon mime={attachment.mime} />
          <span className="min-w-0 flex-1 truncate text-body-s text-fg-primary">
            {attachment.name}
          </span>
          <span className="shrink-0 text-caption text-fg-muted">
            {format.number(...attachmentSizeParts(attachment.size))}
          </span>
        </li>
      ))}
    </ul>
  );
}
