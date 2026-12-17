import { z } from 'zod';

/**
 * Upper bound of one file, in bytes: 25 MiB (UL-261, architecture §3.4). The web app checks it
 * before asking for an upload link, the api checks the declared size on `upload-url` and the
 * stored size on `complete`.
 */
export const FILE_MAX_SIZE_BYTES = 25 * 1024 * 1024;

/** Upper bound of a file name, in characters. */
export const FILE_NAME_MAX_LENGTH = 255;

/** Lifetime of an upload link, in seconds: long enough for 25 MiB on a slow line. */
export const FILE_UPLOAD_URL_TTL_SECONDS = 300;

/**
 * `PENDING` from `upload-url` until `complete`; `READY` once the stored object matched what was
 * declared; `REJECTED` when it did not (too large, another size, other content). A `PENDING` row
 * whose upload never completed stays `PENDING`: it is never shown, and a later cleanup job removes
 * it.
 *
 * Images (UL-266) stay `PENDING` after a successful `complete`: the worker decodes them, writes
 * the previews and only then sets `READY` (or `REJECTED` for an image it cannot decode or one
 * with too many pixels), usually within seconds. `complete` answers 200 with `PENDING` for them.
 */
export const FileStatus = z.enum(['PENDING', 'READY', 'REJECTED']);

export type FileStatus = z.infer<typeof FileStatus>;

/**
 * A file name as the user picked it: no path separators and no control characters, so it can go
 * into a `Content-Disposition` header and a UI label as is. The storage key never contains it.
 */
export const FileName = z
  .string()
  .trim()
  .min(1)
  .max(FILE_NAME_MAX_LENGTH)
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  .regex(/^[^/\\\u0000-\u001f\u007f]+$/);

/**
 * A MIME type as the browser reports it (`image/png`, `application/octet-stream`). It is the
 * client's claim and proves nothing about the content: UL-262 checks the bytes. An empty type
 * (the browser does not know the file) is sent as `application/octet-stream`.
 */
export const FileMime = z
  .string()
  .trim()
  .toLowerCase()
  .max(255)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/);

/**
 * Body of `POST /files/upload-url`: the file the client is about to upload into a channel. The
 * size is checked against `FILE_MAX_SIZE_BYTES` by the api (413 `file.too_large`), not here, so
 * the client gets the dedicated code with the limit in its params.
 */
export const CreateUploadUrlBody = z
  .object({
    /** Upload into a channel (UL-261): the file may then be attached to its messages. */
    channelId: z.uuid().optional(),
    /** Upload for a task (UL-286): the file may then be attached to that task only. */
    taskId: z.uuid().optional(),
    name: FileName,
    size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    mime: FileMime,
  })
  .refine((body) => (body.channelId === undefined) !== (body.taskId === undefined), {
    message: 'exactly one of channelId and taskId',
  });

export type CreateUploadUrlBody = z.infer<typeof CreateUploadUrlBody>;

/** A file as the api returns it. The storage key stays on the server. */
export const FileResponse = z.object({
  id: z.uuid(),
  /** The channel the file was uploaded into, `null` for a file uploaded for a task (UL-286). */
  channelId: z.uuid().nullable(),
  /** The task the file was uploaded for, `null` for a channel upload (UL-286). */
  taskId: z.uuid().nullable(),
  uploaderId: z.uuid(),
  name: z.string(),
  /** Bytes: declared while `PENDING`, the stored size once `READY`. */
  size: z.number().int().nonnegative(),
  mime: z.string(),
  status: FileStatus,
  createdAt: z.iso.datetime(),
});

export type FileResponse = z.infer<typeof FileResponse>;

/**
 * Answer of `POST /files/upload-url`. The client PUTs the file's bytes to `uploadUrl` with exactly
 * `uploadHeaders` (the signed `Content-Type`) before `expiresAt`; the store refuses another
 * length or type. Then it calls `POST /files/:fileId/complete`.
 */
export const UploadUrlResponse = z.object({
  file: FileResponse,
  uploadUrl: z.url(),
  uploadHeaders: z.object({ 'Content-Type': z.string() }),
  expiresAt: z.iso.datetime(),
});

export type UploadUrlResponse = z.infer<typeof UploadUrlResponse>;

/** Path params of `/files/:fileId/...`. */
export const FileIdParams = z.object({ fileId: z.uuid() });

export type FileIdParams = z.infer<typeof FileIdParams>;

/**
 * Default lifetime of a download link, in seconds (UL-264). A presigned GET is a pass without a
 * name: it cannot be revoked, so it lives only as long as a click needs, and the rights are checked
 * on every `GET /files/:fileId/download`, never baked into a long link. The api's
 * `FILE_DOWNLOAD_URL_TTL_SECONDS` setting may shorten it (the e2e stand does, UL-273).
 */
export const FILE_DOWNLOAD_URL_TTL_SECONDS = 120;

/**
 * Types the browser may show inline (UL-264): raster images only. Everything else, SVG included
 * (it can carry scripts), is sent as `Content-Disposition: attachment`, so it is saved, not opened.
 */
export const INLINE_FILE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

export function isInlineFileType(mime: string): boolean {
  return (INLINE_FILE_TYPES as readonly string[]).includes(mime);
}

/**
 * Answer of `GET /files/:fileId/download`: a short presigned GET of the file. A JSON answer, not a
 * redirect, because the web client authenticates with an `Authorization` header that a plain
 * `<a href>` would not send: it fetches this, then navigates to `url` before `expiresAt`.
 */
export const FileDownloadResponse = z.object({
  url: z.url(),
  expiresAt: z.iso.datetime(),
});

export type FileDownloadResponse = z.infer<typeof FileDownloadResponse>;

/**
 * Query of `GET /files/:fileId/download`. `as=attachment` asks for the save dialog even for a
 * raster image that otherwise opens inline: the lightbox's "Download original" (UL-269). An
 * `<a download>` would not do it, since browsers ignore `download` on another origin (S3).
 */
export const FileDownloadQuery = z.object({
  // A named schema, not an inline enum: the Kotlin generator escapes the keyword `as` into the
  // name of an inline enum class it cannot compile (the mobile clients get a model enum instead).
  as: z.enum(['attachment']).meta({ id: 'FileDownloadDisposition' }).optional(),
});

export type FileDownloadQuery = z.infer<typeof FileDownloadQuery>;

/** Most file ids one `POST /files/sign` may ask for (UL-265): a feed page's worth of images. */
export const FILE_SIGN_MAX_IDS = 100;

/** Lifetime of a link from `POST /files/sign`, in seconds: about ten minutes of scrolling. */
export const FILE_SIGN_URL_TTL_SECONDS = 600;

/** Body of `POST /files/sign`: the files whose links the feed needs, at most `FILE_SIGN_MAX_IDS`. */
export const SignFilesBody = z.object({
  ids: z.array(z.uuid()).min(1).max(FILE_SIGN_MAX_IDS),
});

export type SignFilesBody = z.infer<typeof SignFilesBody>;

/**
 * One file of a `POST /files/sign` answer. `signed`: `url` is the file itself (inline for a raster
 * image, an attachment otherwise, as in UL-264); for an image `thumbUrl` (320 px) and `previewUrl`
 * (1280 px) are its previews once the worker made them (UL-266), the original until then; null for
 * other files. `unavailable`: no such file, not attached to a live message, not READY, or the
 * caller may not read its channel. One answer for all of these, so it never tells whether a
 * foreign file exists.
 */
export const SignedFile = z.discriminatedUnion('status', [
  z.object({
    id: z.uuid(),
    status: z.literal('signed'),
    url: z.url(),
    thumbUrl: z.url().nullable(),
    previewUrl: z.url().nullable(),
  }),
  z.object({ id: z.uuid(), status: z.literal('unavailable') }),
]);

export type SignedFile = z.infer<typeof SignedFile>;

/** Answer of `POST /files/sign`: one entry per distinct requested id, in the requested order. */
export const SignFilesResponse = z.object({
  files: z.array(SignedFile),
  expiresAt: z.iso.datetime(),
});

export type SignFilesResponse = z.infer<typeof SignFilesResponse>;

/**
 * Text formats: `file-type` cannot tell them by magic bytes, so the api accepts them when the
 * content reads as UTF-8 text without NUL bytes (UL-262). SVG is not among them: it is markup that
 * can carry scripts, so it is refused rather than sanitized.
 */
export const TEXT_FILE_TYPES = ['text/plain', 'text/markdown', 'text/csv'] as const;

/** Office Open XML documents: ZIP containers, which a short read may only see as `application/zip`. */
export const OOXML_FILE_TYPES = [
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
] as const;

/** Images the preview worker (UL-266) processes. */
export const IMAGE_FILE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

/**
 * Every type a file may have (UL-262). `upload-url` refuses any other declared type (415
 * `file.type_not_allowed`); `complete` reads the start of the object and refuses content of
 * another type than declared (415 `file.type_mismatch`).
 */
export const ALLOWED_FILE_TYPES = [
  ...IMAGE_FILE_TYPES,
  'application/pdf',
  'application/zip',
  ...OOXML_FILE_TYPES,
  'video/mp4',
  'audio/mpeg',
  ...TEXT_FILE_TYPES,
] as const;

export type AllowedFileType = (typeof ALLOWED_FILE_TYPES)[number];

/** Whether `mime` (lowercase, without parameters) is one of `ALLOWED_FILE_TYPES`. */
export function isAllowedFileType(mime: string): mime is AllowedFileType {
  return (ALLOWED_FILE_TYPES as readonly string[]).includes(mime);
}
