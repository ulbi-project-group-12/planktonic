// The content check of `complete` (UL-262) on hand-made file starts: a real PNG, a Windows
// executable named like a picture, text, and SVG.
import { describe, expect, it } from 'vitest';
import { canonicalType, looksLikeText, sniffFileType } from './file-sniffer.js';

/** A minimal PNG: the signature and an IHDR chunk header. */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from([0, 0, 0, 13]),
  Buffer.from('IHDR'),
  Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]),
  Buffer.from([0x1f, 0x15, 0xc4, 0x89]),
]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'latin1');
const PDF = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1');
/** A PE executable: MZ header with e_lfanew pointing at a "PE\0\0" signature. */
const EXE = (() => {
  const buffer = Buffer.alloc(256);
  buffer.write('MZ', 0, 'latin1');
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.write('PE\0\0', 0x80, 'latin1');
  return buffer;
})();
const TEXT = Buffer.from('Привет, team!\nline two, with, commas\n', 'utf8');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

describe('sniffFileType', () => {
  it.each([
    ['image/png', PNG],
    ['image/jpeg', JPEG],
    ['image/gif', GIF],
    ['application/pdf', PDF],
  ])('accepts real %s content', async (mime, head) => {
    expect(await sniffFileType(head, mime)).toBe(mime);
  });

  it('rejects an executable named cat.png and declared as image/png', async () => {
    expect(await sniffFileType(EXE, 'image/png')).toBeNull();
  });

  it('rejects a JPEG declared as PNG', async () => {
    expect(await sniffFileType(JPEG, 'image/png')).toBeNull();
  });

  it('rejects a PNG declared as text', async () => {
    expect(await sniffFileType(PNG, 'text/plain')).toBeNull();
  });

  it.each(['text/plain', 'text/markdown', 'text/csv'])('accepts UTF-8 text as %s', async (mime) => {
    expect(await sniffFileType(TEXT, mime)).toBe(mime);
  });

  it('rejects text declared as an image: no signature to match', async () => {
    expect(await sniffFileType(TEXT, 'image/png')).toBeNull();
  });

  it('rejects SVG, whatever it is declared as', async () => {
    expect(await sniffFileType(SVG, 'image/svg+xml')).toBeNull();
    expect(await sniffFileType(SVG, 'image/png')).toBeNull();
  });

  it('reads aliases as their canonical type', async () => {
    expect(await sniffFileType(JPEG, 'image/jpg')).toBe('image/jpeg');
  });

  it('rejects any type outside the allowed list before reading', async () => {
    expect(await sniffFileType(EXE, 'application/x-msdownload')).toBeNull();
  });
});

describe('looksLikeText', () => {
  it('accepts UTF-8 cut in the middle of a character', () => {
    const cut = Buffer.from('ёж', 'utf8').subarray(0, 3);
    expect(looksLikeText(cut)).toBe(true);
  });

  it('refuses NUL bytes and invalid UTF-8', () => {
    expect(looksLikeText(Buffer.from('a\0b'))).toBe(false);
    expect(looksLikeText(Buffer.from([0xff, 0xfe, 0x41]))).toBe(false);
  });
});

describe('canonicalType', () => {
  it('drops parameters and case, and maps aliases', () => {
    expect(canonicalType('Text/Plain; charset=utf-8')).toBe('text/plain');
    expect(canonicalType('image/pjpeg')).toBe('image/jpeg');
  });
});
