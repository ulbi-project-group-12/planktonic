// The type of an uploaded file by its content (UL-262, architecture §9 "Files"). The browser's
// Content-Type is a claim; this decides what the file is before it is READY.
//
// - Binary formats: `file-type` reads the magic bytes. It is a hint about the format, not a proof
//   that the file is well-formed: images get decoded and re-encoded by sharp later (UL-266).
// - Text formats (.txt, .md, .csv) have no magic bytes. They pass when the content is UTF-8 text
//   without NUL bytes and no binary signature is found; SVG is not allowed at all.
// - Office documents are ZIP containers: a short read may only reveal `application/zip`, which is
//   accepted for a declared OOXML type (the declared one is kept).
//
// Only the first `SNIFF_BYTES` are read, so the detector never sees more than that: a hostile
// file cannot make it walk 25 MiB.
import {
  isAllowedFileType,
  OOXML_FILE_TYPES,
  TEXT_FILE_TYPES,
  type AllowedFileType,
} from '@app/contracts';
import { fileTypeFromBuffer } from 'file-type';

/** How much of an object is read for detection: file-type needs ~4 KiB, ZIP entries more. */
export const SNIFF_BYTES = 64 * 1024;

const textTypes: readonly string[] = TEXT_FILE_TYPES;
const ooxmlTypes: readonly string[] = OOXML_FILE_TYPES;

/** Aliases browsers still send for a type `file-type` names differently. */
const ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'audio/mp3': 'audio/mpeg',
  'application/x-zip-compressed': 'application/zip',
};

/** The canonical form of a declared type. */
export function canonicalType(mime: string): string {
  const bare = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  return ALIASES[bare] ?? bare;
}

/** UTF-8 text without NUL bytes. A multi-byte character cut by the read is not an error. */
export function looksLikeText(head: Uint8Array): boolean {
  if (head.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The type the server records for a file whose content starts with `head` and which was declared
 * as `declared`, or null when the content does not match the declared type (or no allowed type).
 */
export async function sniffFileType(
  head: Uint8Array,
  declared: string,
): Promise<AllowedFileType | null> {
  const claimed = canonicalType(declared);
  if (!isAllowedFileType(claimed)) return null;

  const detected = await fileTypeFromBuffer(head.subarray(0, SNIFF_BYTES));
  if (detected === undefined) {
    return textTypes.includes(claimed) && looksLikeText(head) ? claimed : null;
  }
  const found = canonicalType(detected.mime);
  if (found === claimed) return claimed;
  if (ooxmlTypes.includes(claimed) && found === 'application/zip') return claimed;
  return null;
}
