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
//   bytes but that is broken fails here, and so does one of another format than `complete`
//   detected (the object could have been replaced since).
// - Only faults of the input reject the image (ImageRejectedError); other errors are rethrown, so
//   a worker short of memory retries the job instead of rejecting a valid photo.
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
  // failOn is left at sharp's default, 'warning' (its advice for untrusted input): a truncated or
  // corrupt image is refused rather than half-decoded. animated: false: a GIF or WebP animation
  // gives its first frame, and the pixel limit applies to that frame.
  return sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, animated: false });
}

/** The format sharp reports for each image type `complete` accepts. */
const SHARP_FORMAT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/**
 * Errors that come from the input itself: a bad header, an unknown format, the pixel limit, or a
 * libvips loader failing on the data. Anything else (out of memory, an encoder or a libvips
 * problem) is not the image's fault, so it is rethrown and the job retried instead of the file
 * being rejected for good.
 */
const INPUT_FAULT =
  /corrupt|truncat|premature|unsupported image format|pixel limit|bad (?:huffman|marker)|invalid|not a (?:png|jpeg|gif|webp)|libpng|libspng|vipsjpeg|(?:png|jpeg|jpg|gif|webp)load|read error|out of data|decode/i;

export function classifyImageError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (/pixel limit/i.test(message))
    return new ImageRejectedError('too many pixels', { cause: error });
  if (INPUT_FAULT.test(message))
    return new ImageRejectedError('cannot be decoded', { cause: error });
  return error;
}

/**
 * Decodes `input` and renders every preview variant. Throws ImageRejectedError for a bad image
 * (undecodable, over the pixel limit, or of another format than `mime`, the type `complete`
 * detected), and rethrows any other failure unchanged.
 */
export async function renderPreviews(input: Buffer, mime: string): Promise<RenderedPreviews> {
  let meta: Metadata;
  try {
    meta = await open(input).metadata();
  } catch (error) {
    throw classifyImageError(error);
  }
  // The object can be replaced between `complete` and this job (the upload link is still valid):
  // decode only the format `complete` checked, never one it did not (SVG, TIFF...).
  if (meta.format !== SHARP_FORMAT[mime]) {
    throw new ImageRejectedError(`${meta.format} instead of ${mime}`);
  }
  const size = displayedSize(meta);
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
      throw classifyImageError(error);
    }
  }
  return { ...size, files };
}
