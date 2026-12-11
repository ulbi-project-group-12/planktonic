'use client';

import type { CSSProperties } from 'react';
import { useTranslations } from 'next-intl';
import { ImageOff, LoaderCircle } from 'lucide-react';
import type { MessageAttachment } from '@app/contracts';
import { cn } from '@/shared/lib';
import { useFileLink, useSettledFile } from '../api/file-links';

/** The largest box an image takes in the feed, in CSS pixels. */
export const IMAGE_MAX_WIDTH = 360;
export const IMAGE_MAX_HEIGHT = 320;
/** The box of an image whose size is not known yet (no previews made): 4:3, the most common. */
const UNKNOWN_SIZE = { width: 240, height: 180 };

/**
 * The box an image takes, from the original's pixel size (UL-267, architecture §4.8): scaled
 * down to fit `IMAGE_MAX_WIDTH` × `IMAGE_MAX_HEIGHT`, never up. `aspect-ratio` keeps the height
 * tied to the width when the column is narrower, so the box is final before a single byte of the
 * picture arrives and the feed never moves when it does.
 */
export function imageBox(width: number | null, height: number | null): CSSProperties {
  const known = width !== null && height !== null && width > 0 && height > 0;
  const w = known ? width : UNKNOWN_SIZE.width;
  const h = known ? height : UNKNOWN_SIZE.height;
  const scale = Math.min(1, IMAGE_MAX_WIDTH / w, IMAGE_MAX_HEIGHT / h);
  return {
    width: `${String(Math.max(1, Math.round(w * scale)))}px`,
    maxWidth: '100%',
    aspectRatio: `${String(w)} / ${String(h)}`,
  };
}

interface MessageImageProps {
  attachment: MessageAttachment;
  /** Opens the image large, in the lightbox (UL-269). */
  onOpen: (preview: HTMLButtonElement) => void;
}

/**
 * An image attached to a message, as its preview (UL-267). Its box is reserved from `width` and
 * `height` up front; inside it a placeholder of the same size shows while the file is not READY
 * or the link is on its way, then the picture fills the box without changing it. A PENDING image
 * turns READY (or unavailable) live on `file:ready` (UL-268); its box then takes the real size. The link comes
 * from one batched `POST /files/sign` for all images of the rows on screen.
 */
export function MessageImage({ attachment: cached, onOpen }: MessageImageProps) {
  const t = useTranslations('chat.feed');
  // `file:ready` (UL-268) may have come before the row did, or the row may be an older copy.
  const settled = useSettledFile(cached.fileId);
  const attachment: MessageAttachment =
    settled && cached.status === 'PENDING' ? { ...cached, ...settled } : cached;
  const isReady = attachment.status === 'READY';
  const link = useFileLink(attachment.fileId, isReady);
  const style = imageBox(attachment.width, attachment.height);
  const signed = link.data?.status === 'signed' ? link.data : undefined;

  if (attachment.status === 'REJECTED' || link.data?.status === 'unavailable') {
    return (
      <div
        style={style}
        className="flex flex-col items-center justify-center gap-1 rounded-md border border-line bg-sunken p-2 text-center text-caption text-fg-muted"
        data-testid="message-image-box"
      >
        <ImageOff className="size-5" aria-hidden />
        <span>{t('imageUnavailable', { name: attachment.name })}</span>
      </div>
    );
  }

  return (
    <button
      type="button"
      style={style}
      // Nothing to open while the previews are being made: the download answers only READY files.
      disabled={!isReady}
      onClick={(event) => {
        onOpen(event.currentTarget);
      }}
      aria-label={t('openImage', { name: attachment.name })}
      className="relative block overflow-hidden rounded-md border border-line bg-sunken focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
      data-testid="message-image-box"
    >
      {signed ? (
        // A presigned link to a private file: next/image would fetch and cache it on the web
        // server, past the per-request access check (UL-264) and the link's short life.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={signed.thumbUrl ?? signed.url}
          srcSet={
            signed.thumbUrl !== null && signed.previewUrl !== null
              ? `${signed.thumbUrl} 320w, ${signed.previewUrl} 1280w`
              : undefined
          }
          sizes={style.width as string}
          alt={attachment.name}
          loading="lazy"
          decoding="async"
          className="absolute inset-0 size-full object-cover"
          onError={() => {
            // Most likely the link expired while the row stayed mounted: ask for a new one.
            if (!link.isFetching) void link.refetch();
          }}
        />
      ) : (
        <span
          className={cn(
            'absolute inset-0 flex items-center justify-center text-fg-muted',
            isReady ? '' : 'flex-col gap-1 text-caption',
          )}
        >
          <LoaderCircle className="size-5 animate-spin" aria-hidden />
          {isReady ? null : <span>{t('imageProcessing')}</span>}
        </span>
      )}
    </button>
  );
}
