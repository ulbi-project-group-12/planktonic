// Object storage (UL-260, architecture §9 "Files" → "Store"): the one place that talks to S3.
// Upload, download, previews and the worker all go through this service.
//
// Two clients, one per address (env.ts): `internal` calls S3_ENDPOINT for the api's and the
// worker's own requests (HeadObject, GetObject, PutObject); `signer` never sends a request, it
// only signs links for S3_PUBLIC_ENDPOINT. A SigV4 signature covers the Host header, so a link
// signed for the internal address and rewritten to the public one afterwards would be refused.
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';

/** Default lifetime of a presigned link, seconds: the SDK's own default. */
export const DEFAULT_LINK_TTL_SECONDS = 900;
/** SigV4 refuses links that live a week or longer. */
export const MAX_LINK_TTL_SECONDS = 7 * 24 * 60 * 60 - 1;

export interface PresignPutInput {
  key: string;
  contentType: string;
  /** Signed into the link: the store refuses a body of any other length. */
  contentLength: number;
  expiresIn?: number;
}

export interface PresignGetInput {
  key: string;
  expiresIn?: number;
  /** When the life starts, cut to a whole second; the moment of signing by default. */
  signingDate?: Date;
  /** Sent back as `Content-Disposition: attachment; filename*=…` when set. */
  downloadName?: string;
  /** `inline` for a file the browser may show; `attachment` (the default) saves it. */
  disposition?: 'attachment' | 'inline';
  /** Sent back as `Content-Type`, so the response says what the api checked, not what was PUT. */
  contentType?: string;
}

export interface ObjectHead {
  size: number;
  contentType: string | undefined;
}

export interface S3Settings {
  endpoint: string;
  publicEndpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

/** The S3 settings from the validated env. */
export function s3SettingsFrom(config: ConfigService<Env, true>): S3Settings {
  return {
    endpoint: config.get('S3_ENDPOINT', { infer: true }),
    publicEndpoint: config.get('S3_PUBLIC_ENDPOINT', { infer: true }),
    region: config.get('S3_REGION', { infer: true }),
    bucket: config.get('S3_BUCKET', { infer: true }),
    accessKeyId: config.get('S3_ACCESS_KEY_ID', { infer: true }),
    secretAccessKey: config.get('S3_SECRET_ACCESS_KEY', { infer: true }),
    forcePathStyle: config.get('S3_FORCE_PATH_STYLE', { infer: true }),
  };
}

function clientFor(settings: S3Settings, endpoint: string): S3Client {
  return new S3Client({
    endpoint,
    region: settings.region,
    forcePathStyle: settings.forcePathStyle,
    credentials: {
      accessKeyId: settings.accessKeyId,
      secretAccessKey: settings.secretAccessKey,
    },
    // SDK 3.729+ adds CRC32 checksums to every PutObject, including presigned ones, which a
    // browser PUT cannot compute and S3-compatible stores do not all accept: only when required.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

function ttl(expiresIn: number | undefined): number {
  const seconds = expiresIn ?? DEFAULT_LINK_TTL_SECONDS;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_LINK_TTL_SECONDS) {
    throw new RangeError(
      `expiresIn must be a whole number of seconds, 1..${String(MAX_LINK_TTL_SECONDS)}`,
    );
  }
  return seconds;
}

/** RFC 6266 / RFC 5987: an ASCII fallback plus the UTF-8 name, so any file name survives. */
export function attachmentDisposition(name: string): string {
  return contentDisposition('attachment', name);
}

/** `attachment` saves the file, `inline` lets the browser show it; the name as in RFC 6266. */
export function contentDisposition(kind: 'attachment' | 'inline', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function isNotFound(error: unknown): boolean {
  if (error instanceof NotFound) return true;
  return error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404;
}

@Injectable()
export class StorageService implements OnModuleDestroy {
  readonly bucket: string;
  private readonly internal: S3Client;
  private readonly signer: S3Client;

  constructor(config: ConfigService<Env, true>) {
    const settings = s3SettingsFrom(config);
    this.bucket = settings.bucket;
    this.internal = clientFor(settings, settings.endpoint);
    this.signer = clientFor(settings, settings.publicEndpoint);
  }

  /** A link the browser PUTs the file to; the store refuses another length or content type. */
  presignPut(input: PresignPutInput): Promise<string> {
    if (!Number.isSafeInteger(input.contentLength) || input.contentLength < 0) {
      throw new RangeError('contentLength must be a non-negative whole number of bytes');
    }
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: input.key,
      ContentType: input.contentType,
      ContentLength: input.contentLength,
    });
    return getSignedUrl(this.signer, command, {
      expiresIn: ttl(input.expiresIn),
      // Without this the SDK hoists the headers into the query string, where any value passes:
      // signed as headers, the store checks them against the request it receives.
      signableHeaders: new Set(['content-type', 'content-length']),
    });
  }

  /** A link the browser GETs the object from. */
  presignGet(input: PresignGetInput): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: input.key,
      ...(input.downloadName === undefined
        ? {}
        : {
            ResponseContentDisposition: contentDisposition(
              input.disposition ?? 'attachment',
              input.downloadName,
            ),
          }),
      ...(input.contentType === undefined ? {} : { ResponseContentType: input.contentType }),
    });
    return getSignedUrl(this.signer, command, {
      expiresIn: ttl(input.expiresIn),
      ...(input.signingDate === undefined ? {} : { signingDate: input.signingDate }),
    });
  }

  /**
   * Size and type of a stored object, or null when there is none under `key`. `signal`, here and
   * below, aborts the request (`complete` bounds its storage calls by it, UL-261).
   */
  async head(key: string, signal?: AbortSignal): Promise<ObjectHead | null> {
    try {
      const head = await this.internal.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
        { abortSignal: signal },
      );
      return { size: head.ContentLength ?? 0, contentType: head.ContentType };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /** The whole object in memory (the worker reads images for previews). */
  async read(key: string): Promise<Buffer> {
    const object = await this.internal.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!object.Body) throw new Error(`S3 returned no body for an object`);
    return Buffer.from(await object.Body.transformToByteArray());
  }

  /**
   * The first `bytes` of an object (a range GET), or all of it when it is shorter: enough to read
   * a file's magic bytes without downloading 25 MiB.
   */
  async readStart(key: string, bytes: number, signal?: AbortSignal): Promise<Buffer> {
    if (!Number.isSafeInteger(bytes) || bytes < 1) {
      throw new RangeError('bytes must be a positive whole number');
    }
    const object = await this.internal.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Range: `bytes=0-${String(bytes - 1)}`,
      }),
      { abortSignal: signal },
    );
    if (!object.Body) throw new Error(`S3 returned no body for an object`);
    return Buffer.from(await object.Body.transformToByteArray()).subarray(0, bytes);
  }

  /** Stores `body` under `key`, replacing any object there (the worker writes previews). */
  async write(key: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.internal.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ContentLength: body.byteLength,
      }),
    );
  }

  /**
   * Copies the object under `from` to `to` inside the store (no bytes through the api). False
   * when there is nothing under `from`.
   */
  async copy(from: string, to: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.internal.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          Key: to,
          CopySource: `${this.bucket}/${from.split('/').map(encodeURIComponent).join('/')}`,
        }),
        { abortSignal: signal },
      );
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  /** Deletes the object under `key`; nothing there is not an error. */
  async remove(key: string, signal?: AbortSignal): Promise<void> {
    await this.internal.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
      abortSignal: signal,
    });
  }

  onModuleDestroy(): void {
    this.internal.destroy();
    this.signer.destroy();
  }
}
