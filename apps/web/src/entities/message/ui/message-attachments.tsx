import { useEffect, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import {
  Download,
  File,
  FileArchive,
  FileAudio,
  FileImage,
  FileText,
  FileVideo,
} from 'lucide-react';
import { isInlineFileType, type MessageAttachment } from '@app/contracts';
import { isApiError, useApiErrorText } from '@/shared/api';
import { fileSizeParts } from '@/shared/i18n';
import { useIsConcealed } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import {
  type DownloadEnvironment,
  downloadAttachment,
  downloadOriginal,
} from '../api/download-attachment';
import { ImageLightbox } from './image-lightbox';
import { MessageImage } from './message-image';

/** The icon of a file by its type (UL-263). */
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

interface MessageAttachmentsProps {
  attachments: MessageAttachment[];
  /** The browser and the api for a download; tests pass a fake. */
  downloadEnvironment?: DownloadEnvironment;
}

/**
 * The files of a message in the feed (UL-263): type icon, name and size, one block each. A click
 * downloads the file through a short link the api signs after checking the rights (UL-264).
 */
export function MessageAttachments({ attachments, downloadEnvironment }: MessageAttachmentsProps) {
  const t = useTranslations('chat.feed');
  const tCommon = useTranslations('common');
  const format = useFormatter();
  const errorText = useApiErrorText();

  // The image shown large (UL-269); the lightbox lives with the attachments of one message.
  const [opened, setOpened] = useState<MessageAttachment | null>(null);
  // Over the page, it would outlive the feed that is taken off the screen (UL-1120).
  if (useIsConcealed() && opened) setOpened(null);
  // The preview that opened the lightbox. The kit's Modal has no Dialog.Trigger, so Radix has
  // nothing to give the focus back to on close: it is returned here, once the window is closed
  // and its focus trap released.
  const openerRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (opened !== null) return;
    openerRef.current?.focus();
    openerRef.current = null;
  }, [opened]);

  const failed = (error: unknown) => {
    toast({
      palette: 'danger',
      title: isApiError(error) ? errorText(error) : tCommon('errors.network'),
    });
  };
  const download = (attachment: MessageAttachment) => {
    downloadAttachment(attachment, downloadEnvironment).catch(failed);
  };
  const saveOriginal = (attachment: MessageAttachment) => {
    downloadOriginal(attachment.fileId, downloadEnvironment).catch(failed);
  };

  return (
    <>
      <ul aria-label={t('attachments')} className="mt-1 flex flex-col gap-1">
        {attachments.map((attachment) =>
          // A raster image shows as its preview in a reserved box (UL-267); any other file, SVG
          // included, as a block with its name and size.
          isInlineFileType(attachment.mime) ? (
            <li key={attachment.fileId}>
              <MessageImage
                attachment={attachment}
                onOpen={(preview) => {
                  openerRef.current = preview;
                  setOpened(attachment);
                }}
              />
            </li>
          ) : (
            <li key={attachment.fileId} className="max-w-sm">
              <button
                type="button"
                aria-label={t('download', { name: attachment.name })}
                onClick={() => {
                  download(attachment);
                }}
                className="group flex w-full items-center gap-2 rounded-md border border-line bg-surface px-2.5 py-2 text-left hover:bg-sunken focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
              >
                <AttachmentIcon mime={attachment.mime} />
                <span className="min-w-0 flex-1 truncate text-body-s text-fg-primary">
                  {attachment.name}
                </span>
                <span className="shrink-0 text-caption text-fg-muted">
                  {format.number(...fileSizeParts(attachment.size))}
                </span>
                <Download
                  className="size-4 shrink-0 text-fg-muted opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
                  aria-hidden
                />
              </button>
            </li>
          ),
        )}
      </ul>
      <ImageLightbox
        attachment={opened}
        onClose={() => {
          setOpened(null);
        }}
        onDownload={saveOriginal}
      />
    </>
  );
}
