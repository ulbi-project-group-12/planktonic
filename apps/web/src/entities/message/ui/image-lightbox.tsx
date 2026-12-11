'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { ImageOff } from 'lucide-react';
import type { MessageAttachment } from '@app/contracts';
import { Modal, Spinner } from '@/shared/ui';
import { useFileLink } from '../api/file-links';

interface ImageLightboxProps {
  /** The image shown; `null` keeps the window closed. */
  attachment: MessageAttachment | null;
  onClose: () => void;
  /** Saves the original (UL-264 with `as=attachment`). */
  onDownload: (attachment: MessageAttachment) => void;
}

/**
 * An image of a message shown large over the feed (UL-269): its `preview_1280` (the original
 * until UL-266 made one), from the same batched, cached link as the preview in the feed (UL-267).
 * Built on `Modal` (Radix Dialog): Escape, a click outside and the close button close it, and the
 * focus goes back to the preview that opened it. The file name is the window's title, for screen
 * readers too. Paging between images and zoom are out of scope.
 */
export function ImageLightbox({ attachment, onClose, onDownload }: ImageLightboxProps) {
  const t = useTranslations('chat.feed');
  return (
    <Modal
      isShown={attachment !== null}
      onClose={onClose}
      title={attachment?.name}
      size="l"
      primaryAction={
        attachment === null
          ? undefined
          : {
              label: t('downloadOriginal'),
              onClick: () => {
                onDownload(attachment);
              },
            }
      }
      secondaryAction={{ label: t('closeImage'), onClick: onClose }}
    >
      {attachment === null ? null : (
        <LightboxImage key={attachment.fileId} attachment={attachment} />
      )}
    </Modal>
  );
}

function LightboxImage({ attachment }: { attachment: MessageAttachment }) {
  const t = useTranslations('chat.feed');
  const link = useFileLink(attachment.fileId);
  const [state, setState] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const signed = link.data?.status === 'signed' ? link.data : undefined;
  const failed = state === 'failed' || link.isError || link.data?.status === 'unavailable';

  return (
    <div
      className="relative flex min-h-48 items-center justify-center overflow-hidden rounded-md bg-sunken"
      aria-busy={!failed && state !== 'loaded'}
    >
      {failed ? (
        <p className="flex flex-col items-center gap-2 p-6 text-center text-body-s text-fg-muted">
          <ImageOff className="size-6" aria-hidden />
          {t('imageLoadFailed')}
        </p>
      ) : (
        <>
          {state === 'loaded' ? null : <Spinner className="absolute" />}
          {signed ? (
            // A presigned link to a private file: next/image would fetch and cache it on the web
            // server, past the per-request access check (UL-264).
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={signed.previewUrl ?? signed.url}
              alt={attachment.name}
              decoding="async"
              className="max-h-[70vh] w-auto max-w-full object-contain"
              onLoad={() => {
                setState('loaded');
              }}
              onError={() => {
                setState('failed');
              }}
            />
          ) : null}
        </>
      )}
    </div>
  );
}
