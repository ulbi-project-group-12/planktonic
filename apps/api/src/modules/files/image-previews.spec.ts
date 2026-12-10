// Preview rendering (UL-266) against the real sharp: images are made in memory, nothing touches
// S3 or the database.
import { crc32 } from 'node:zlib';
import sharp, { type Sharp } from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  classifyImageError,
  ImageRejectedError,
  isImage,
  MAX_INPUT_PIXELS,
  previewKeyOf,
  renderPreviews,
} from './image-previews.js';

function solid(width: number, height: number): Sharp {
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } } });
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** A tiny PNG whose header claims `width × height` pixels: the "pixel bomb". */
function pngClaiming(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(2, 9); // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('isImage', () => {
  it.each(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])('is true for %s', (mime) => {
    expect(isImage(mime)).toBe(true);
  });

  it.each(['application/pdf', 'image/svg+xml', 'text/plain'])('is false for %s', (mime) => {
    expect(isImage(mime)).toBe(false);
  });
});

describe('previewKeyOf', () => {
  it('puts the preview next to the original, by the file only', () => {
    expect(previewKeyOf('ws/w/ch/c/f/RANDOM', 'thumb_320')).toBe('ws/w/ch/c/f/thumb_320.webp');
    expect(previewKeyOf('ws/w/ch/c/f/RANDOM', 'preview_1280')).toBe(
      'ws/w/ch/c/f/preview_1280.webp',
    );
  });
});

describe('renderPreviews', () => {
  it('fits each variant into its box as WebP, never enlarging', async () => {
    const result = await renderPreviews(await solid(2000, 1000).png().toBuffer(), 'image/png');

    expect(result).toMatchObject({ width: 2000, height: 1000 });
    const thumb = await sharp(result.files.thumb_320).metadata();
    const preview = await sharp(result.files.preview_1280).metadata();
    expect(thumb).toMatchObject({ format: 'webp', width: 320, height: 160 });
    expect(preview).toMatchObject({ format: 'webp', width: 1280, height: 640 });

    const small = await renderPreviews(await solid(100, 50).jpeg().toBuffer(), 'image/jpeg');
    expect(await sharp(small.files.preview_1280).metadata()).toMatchObject({
      width: 100,
      height: 50,
    });
  });

  it('applies the EXIF orientation and records the upright size', async () => {
    // Stored 400×200 with orientation 6 (turn 90° clockwise): shown as 200×400.
    const photo = await solid(400, 200).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    expect((await sharp(photo).metadata()).orientation).toBe(6);

    const result = await renderPreviews(photo, 'image/jpeg');
    expect(result).toMatchObject({ width: 200, height: 400 });
    expect(await sharp(result.files.thumb_320).metadata()).toMatchObject({
      width: 160,
      height: 320,
    });
  });

  it('leaves no EXIF in the previews', async () => {
    const photo = await solid(300, 300)
      .jpeg()
      .withExif({ IFD0: { Copyright: 'secret-owner', Artist: 'someone' } })
      .withMetadata({ orientation: 3 })
      .toBuffer();
    expect((await sharp(photo).metadata()).exif).toBeDefined();

    const result = await renderPreviews(photo, 'image/jpeg');
    for (const file of Object.values(result.files)) {
      const meta = await sharp(file).metadata();
      expect(meta.exif).toBeUndefined();
      expect(meta.xmp).toBeUndefined();
      expect(meta.orientation).toBeUndefined();
      expect(file.includes(Buffer.from('secret-owner'))).toBe(false);
    }
  });

  it('refuses an image whose header claims too many pixels, without decoding it', async () => {
    const bomb = pngClaiming(100_000, 100_000);
    expect(bomb.length).toBeLessThan(100);
    expect(100_000 * 100_000).toBeGreaterThan(MAX_INPUT_PIXELS);

    const failure = await renderPreviews(bomb, 'image/png').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ImageRejectedError);
    expect((failure as Error).message).toContain('too many pixels');
  });

  it.each([
    [
      'garbage after a PNG signature',
      Buffer.concat([pngClaiming(1, 1).subarray(0, 8), Buffer.alloc(64, 7)]),
    ],
    ['a truncated JPEG', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])],
    ['no image at all', Buffer.from('not an image')],
  ])('refuses %s as undecodable', async (_label, input) => {
    await expect(renderPreviews(input, 'image/png')).rejects.toBeInstanceOf(ImageRejectedError);
  });

  it.each([
    ['JPEG', 'image/jpeg', () => solid(800, 800).jpeg().toBuffer()],
    ['PNG', 'image/png', () => solid(800, 800).png({ compressionLevel: 0 }).toBuffer()],
  ] as const)('refuses a %s cut off in the middle of its data', async (_label, mime, make) => {
    const whole = await make();
    const cut = whole.subarray(0, Math.floor(whole.length * 0.6));
    await expect(renderPreviews(cut, mime)).rejects.toBeInstanceOf(ImageRejectedError);
  });

  it('refuses an image of another format than complete detected', async () => {
    const png = await solid(64, 64).png().toBuffer();
    const failure = await renderPreviews(png, 'image/jpeg').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ImageRejectedError);
    expect((failure as Error).message).toContain('png instead of image/jpeg');
  });

  it('gives the same previews for the same input, so a repeated job rewrites the same files', async () => {
    const input = await solid(640, 480).png().toBuffer();
    const first = await renderPreviews(input, 'image/png');
    const second = await renderPreviews(input, 'image/png');
    expect(second.files.thumb_320.equals(first.files.thumb_320)).toBe(true);
    expect(second.files.preview_1280.equals(first.files.preview_1280)).toBe(true);
  });
});

describe('classifyImageError', () => {
  it.each([
    'Input buffer has corrupt header: pngload_buffer: libpng read error',
    'Input buffer contains unsupported image format',
    'VipsJpeg: Premature end of input file',
    'Input image exceeds pixel limit',
  ])('turns an input fault into ImageRejectedError: %s', (message) => {
    expect(classifyImageError(new Error(message))).toBeInstanceOf(ImageRejectedError);
  });

  it.each(['vips_malloc: out of memory', 'ENOMEM', 'webpsave: unable to encode'])(
    'rethrows anything else unchanged, so the job is retried: %s',
    (message) => {
      const error = new Error(message);
      expect(classifyImageError(error)).toBe(error);
    },
  );
});
