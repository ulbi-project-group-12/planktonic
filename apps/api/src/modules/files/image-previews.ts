// Image previews (UL-266, architecture §9 "Files" → "Thumbnails"): what the worker makes from an
// uploaded image. Pure: bytes in, two WebP files and the displayed size out.
//
// - `.rotate()` without an angle applies the EXIF orientation, so a phone photo is upright in the
//   preview, and the recorded width and height are those of the upright image.
// - The output carries no metadata: sharp drops EXIF, XMP and ICC unless asked to keep them, so
//   a photo's GPS position never reaches a preview.
// - `limitInputPixels` refuses an image whose header claims more pixels than that before any
//   decoding, so a small file that would expand to gigabytes (a "pixel bomb") cannot exhaust the
//   worker. Decoding also checks the image for real: one that `file-type` accepted by its magic
//   bytes but that is broken fails here.
import { posix } from 'node:path';
import { IMAGE_FILE_TYPES } from '@app/contracts';
import sharp, { type Metadata, type Sharp } from 'sharp';

const imageTypes: readonly string[] = IMAGE_FILE_TYPES;

/** Whether the worker makes previews for a file of this (detected) type. */
export function isImage(mime: string): boolean {
  return imageTypes.includes(mime);
}

/** The preview variants: name → the bounding box the image is fitted into. */
export const PREVIEW_VARIANTS = {
  thumb_320: 320,
  preview_1280: 1280,
} as const;

export type PreviewVariant = keyof typeof PREVIEW_VARIANTS;

/** Images over this many pixels are refused (40 MP: a large camera photo fits). */
export const MAX_INPUT_PIXELS = 40_000_000;

export const PREVIEW_CONTENT_TYPE = 'image/webp';

/**
 * Where a preview is stored: next to the original, under the file's own prefix
 * (`ws/{ws}/ch/{ch}/{fileId}/thumb_320.webp`). It depends only on the file, so a repeated job
 * writes the same objects again instead of new ones.
 */
export function previewKeyOf(storageKey: string, variant: PreviewVariant): string {
  return `${posix.dirname(storageKey)}/${variant}.webp`;
}

/** An image the worker refuses for good: undecodable, or too many pixels. */
export class ImageRejectedError extends Error {
  constructor(reason: string, options?: { cause?: unknown }) {
    super(`Image rejected: ${reason}`, options);
    this.name = 'ImageRejectedError';
  }
}

export interface RenderedPreviews {
  /** Displayed size of the original, after its EXIF orientation. */
  width: number;
  height: number;
  files: Record<PreviewVariant, Buffer>;
}

/** EXIF orientations 5–8 turn the image by 90°, swapping width and height. */
function displayedSize(meta: Metadata): { width: number; height: number } {
  const { width, height } = meta;
  if (!(width >= 1 && height >= 1)) {
    throw new ImageRejectedError('no dimensions');
  }
  return (meta.orientation ?? 1) >= 5 ? { width: height, height: width } : { width, height };
}

function open(input: Buffer): Sharp {
  // failOn 'error': a truncated or corrupt image is refused rather than half-decoded.
  // animated: false: a GIF or WebP animation gives its first frame.
  return sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error', animated: false });
}

function rejected(error: unknown): ImageRejectedError {
  const message = error instanceof Error ? error.message : String(error);
  return new ImageRejectedError(
    /pixel limit/i.test(message) ? 'too many pixels' : 'cannot be decoded',
    { cause: error },
  );
}

/** Decodes `input` and renders every preview variant. Throws ImageRejectedError for a bad image. */
export async function renderPreviews(input: Buffer): Promise<RenderedPreviews> {
  let size: { width: number; height: number };
  try {
    size = displayedSize(await open(input).metadata());
  } catch (error) {
    throw error instanceof ImageRejectedError ? error : rejected(error);
  }
  if (size.width * size.height > MAX_INPUT_PIXELS) throw new ImageRejectedError('too many pixels');

  const files = {} as Record<PreviewVariant, Buffer>;
  for (const [variant, box] of Object.entries(PREVIEW_VARIANTS) as [PreviewVariant, number][]) {
    try {
      files[variant] = await open(input)
        .rotate()
        .resize({ width: box, height: box, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer();
    } catch (error) {
      throw rejected(error);
    }
  }
  return { ...size, files };
}
