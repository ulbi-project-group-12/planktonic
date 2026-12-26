'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type CreateUploadUrlBody,
  FILE_MAX_SIZE_BYTES,
  type FileResponse,
  isAllowedFileType,
  type UploadUrlResponse,
} from '@app/contracts';
import { filesComplete, filesCreateUploadUrl, getApiErrorCode, isApiError } from '@/shared/api';
import { uuidv7 } from '@/shared/lib';
import { apiUploadFailure, canRetry, type UploadFailure } from './upload-errors';

/**
 * One file the user attached in the composer (UL-261). `uploading` from the pick until
 * `complete` answers, with `progress` 0–100 of the PUT (UL-270); `ready` with the stored file;
 * `error` with why it failed and whether a retry may help (UL-272).
 */
export type ComposerUpload =
  | { localId: string; name: string; size: number; status: 'uploading'; progress: number }
  | { localId: string; name: string; size: number; status: 'ready'; file: FileResponse }
  | { localId: string; name: string; size: number; status: 'error'; failure: UploadFailure };

/**
 * The owner an upload is for (UL-286): a channel, whose messages the file may then be attached
 * to, or the one task it may be attached to. Exactly one of the two, like the api's body.
 */
export type UploadOwner = { channelId: string } | { taskId: string };

/** The id keying the upload list of an owner: the owner's own id either way. */
function ownerKeyOf(owner: UploadOwner): string {
  return 'channelId' in owner ? owner.channelId : owner.taskId;
}

/** The three requests of an upload, injectable for tests. */
export interface UploadTransport {
  createUploadUrl: (body: CreateUploadUrlBody) => Promise<UploadUrlResponse>;
  put: (
    url: string,
    headers: Record<string, string>,
    file: Blob,
    options?: PutOptions,
  ) => Promise<void>;
  complete: (fileId: string) => Promise<FileResponse>;
}

/** Progress and cancellation of the PUT (UL-270). */
export interface PutOptions {
  /** Called with 0–100 as the bytes leave the browser. */
  onProgress?: (percent: number) => void;
  /** Aborts the PUT: the file was removed from the list, or the composer left the channel. */
  signal?: AbortSignal;
}

/** An upload that may continue an earlier attempt of the same file (UL-827). */
export interface UploadOptions extends PutOptions {
  /** The file of an earlier attempt whose bytes the store took: only `complete` is left. */
  uploadedId?: string;
  /** Called once the store took the bytes, with the id to continue from if `complete` fails. */
  onUploaded?: (fileId: string) => void;
}

/** The upload was cancelled by its owner: not an error to show. */
export class UploadAbortedError extends Error {
  constructor() {
    super('upload aborted');
    this.name = 'UploadAbortedError';
  }
}

/** The PUT to S3 failed: the store refused it or the network dropped. */
export class StorageUploadError extends Error {
  readonly status: number | null;

  constructor(status: number | null) {
    super(status === null ? 'upload failed' : `upload failed with ${String(status)}`);
    this.status = status;
    this.name = 'StorageUploadError';
  }
}

/**
 * The PUT straight to S3 with exactly the signed headers: no cookies, no api in between. Through
 * `XMLHttpRequest`, because `fetch` reports no upload progress (a streaming request body would,
 * but it needs HTTP/2 and a length the store would no longer see up front, while the signed
 * Content-Length must match exactly).
 */
export function putWithProgress(
  url: string,
  headers: Record<string, string>,
  file: Blob,
  { onProgress, signal }: PutOptions = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadAbortedError());
      return;
    }
    const request = new XMLHttpRequest();
    request.open('PUT', url);
    request.withCredentials = false;
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress?.(Math.round((event.loaded / event.total) * 100));
      }
    };
    const abort = () => {
      request.abort();
    };
    signal?.addEventListener('abort', abort, { once: true });
    const done = () => {
      signal?.removeEventListener('abort', abort);
    };
    request.onload = () => {
      done();
      if (request.status >= 200 && request.status < 300) {
        onProgress?.(100);
        resolve();
      } else {
        reject(new StorageUploadError(request.status));
      }
    };
    request.onerror = () => {
      done();
      reject(new StorageUploadError(null));
    };
    request.onabort = () => {
      done();
      reject(new UploadAbortedError());
    };
    request.send(file);
  });
}

/** The api gives the storage 30 s to copy and check the file, then writes the result. */
const COMPLETE_TIMEOUT_MS = 60_000;

const defaultTransport: UploadTransport = {
  createUploadUrl: (body) => filesCreateUploadUrl(body),
  put: putWithProgress,
  complete: (fileId) => filesComplete(fileId, { timeoutMs: COMPLETE_TIMEOUT_MS }),
};

/** Types browsers leave empty or name oddly, by extension: text formats have no magic bytes. */
const BY_EXTENSION: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
};

/**
 * The type sent for a file: the browser's, unless it is empty or a spreadsheet alias for a
 * .csv (Windows reports `application/vnd.ms-excel`). The api checks the content anyway (UL-262).
 */
export function fileTypeOf(file: File): string {
  const extension = file.name.includes('.') ? file.name.split('.').pop()?.toLowerCase() : undefined;
  const guessed = extension === undefined ? undefined : BY_EXTENSION[extension];
  if (file.type === '' || (extension === 'csv' && file.type === 'application/vnd.ms-excel')) {
    return guessed ?? 'application/octet-stream';
  }
  return file.type;
}

/** A file of a type the api does not accept, refused before any request. */
export class FileTypeNotAllowedError extends Error {
  constructor() {
    super('file type not allowed');
    this.name = 'FileTypeNotAllowedError';
  }
}

/**
 * Uploads one file for its owner: `upload-url`, the PUT straight to S3, then `complete`. A file
 * over the limit is refused here, before any request; the api checks again on both calls.
 *
 * With `uploadedId` it asks for `complete` of that file first: the api answers a file it already
 * finished as it is, so an answer that was lost costs no second copy. Only when the api has no use
 * for that file does the upload start over.
 */
export async function uploadFile(
  owner: UploadOwner,
  file: File,
  transport: UploadTransport = defaultTransport,
  options: UploadOptions = {},
): Promise<FileResponse> {
  if (file.size > FILE_MAX_SIZE_BYTES) {
    throw new FileTooLargeError();
  }
  const mime = fileTypeOf(file);
  if (!isAllowedFileType(mime.toLowerCase())) {
    throw new FileTypeNotAllowedError();
  }
  if (options.uploadedId !== undefined) {
    options.onProgress?.(100);
    try {
      return await transport.complete(options.uploadedId);
    } catch (error) {
      if (!needsNewUpload(error)) throw error;
    }
    if (options.signal?.aborted) throw new UploadAbortedError();
    options.onProgress?.(0);
  }
  const issued = await transport.createUploadUrl({
    ...owner,
    name: file.name,
    size: file.size,
    mime,
  });
  if (options.signal?.aborted) throw new UploadAbortedError();
  await transport.put(issued.uploadUrl, issued.uploadHeaders, file, options);
  if (options.signal?.aborted) throw new UploadAbortedError();
  options.onUploaded?.(issued.file.id);
  return transport.complete(issued.file.id);
}

/** Whether `complete` says that the file is gone, never arrived or was refused for good. */
function needsNewUpload(error: unknown): boolean {
  if (!isApiError(error)) return false;
  const code = getApiErrorCode(error)?.code;
  return error.status === 404 || code === 'file.not_uploaded' || code === 'file.rejected';
}

/** A file over `FILE_MAX_SIZE_BYTES`, refused before any request. */
export class FileTooLargeError extends Error {
  constructor() {
    super('file too large');
    this.name = 'FileTooLargeError';
  }
}

/**
 * Why an upload failed (UL-272). The browser's own checks name their code; a failed PUT is read
 * by its status only (S3 answers XML, not the api's JSON): no answer is the network, 403 an
 * expired or broken signature; the api's errors by status and code.
 */
export function failureOf(error: unknown, now: number = Date.now()): UploadFailure {
  if (error instanceof FileTooLargeError) {
    return {
      reason: 'too_large',
      code: 'file.too_large',
      params: { maximum: FILE_MAX_SIZE_BYTES },
    };
  }
  if (error instanceof FileTypeNotAllowedError) {
    return { reason: 'type', code: 'file.type_not_allowed' };
  }
  if (error instanceof StorageUploadError) {
    if (error.status === null) return { reason: 'network' };
    return { reason: error.status === 403 ? 'expired' : 'failed' };
  }
  // fetch rejects with a TypeError when the api cannot be reached at all; no answer in time is the
  // network's too.
  return apiUploadFailure(error, now) ?? { reason: 'network' };
}

export interface FileUploadsOptions {
  /** The most rows the list holds, failed ones included; no limit by default. */
  max?: number;
}

/** What became of the files given to `add`: `skipped` ones did not fit under `max`. */
export interface AddedFiles {
  added: number;
  skipped: number;
}

/**
 * The files being uploaded for one owner (UL-261, UL-270): a channel's composer or a task's
 * card (UL-286). Not tied to either page. Switching to another owner starts an empty list and
 * aborts the uploads still running for the one left; removing a file aborts its upload.
 * A PENDING row left on the server is never shown and a later cleanup removes it.
 */
export function useFileUploads(
  owner: UploadOwner,
  transport: UploadTransport = defaultTransport,
  { max = Infinity }: FileUploadsOptions = {},
) {
  const ownerKey = ownerKeyOf(owner);
  // The list belongs to the owner it was made for: another owner reads as empty, and a late
  // result for an owner the ui has left changes nothing.
  const [state, setState] = useState<{ ownerKey: string; items: ComposerUpload[] }>({
    ownerKey,
    items: [],
  });
  const uploads = state.ownerKey === ownerKey ? state.items : [];
  // Forget the rows of the owner left: their files are gone, so coming back must not show them.
  if (state.ownerKey !== ownerKey) setState({ ownerKey, items: [] });
  // The running uploads by localId, to abort one on remove and all of them on a channel switch.
  const runningRef = useRef(new Map<string, AbortController>());
  // The picked files by localId, so "Retry" can send the same File again (UL-272).
  const filesRef = useRef(new Map<string, File>());
  // The rows whose failure a retry can fix, with when it may start: read by `retry` and
  // `retryAll` without depending on the list.
  const retryableRef = useRef(new Map<string, number | undefined>());
  // The rows of the list, ahead of the next render: two `add` calls in a row must not pass `max`.
  const listedRef = useRef(new Set<string>());

  // The api's ids of the files whose bytes the store took, by localId: "Retry" only completes them.
  const uploadedRef = useRef(new Map<string, string>());

  useEffect(() => {
    const uploaded = uploadedRef.current;
    const controllers = runningRef.current;
    const files = filesRef.current;
    const retryable = retryableRef.current;
    const listed = listedRef.current;
    return () => {
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
      files.clear();
      retryable.clear();
      uploaded.clear();
      listed.clear();
    };
  }, [ownerKey]);

  // The current owner object for the uploads started later: `ownerKey` alone cannot rebuild it.
  const ownerRef = useRef(owner);
  ownerRef.current = owner;

  const change = useCallback(
    (forOwner: string, next: (items: ComposerUpload[]) => ComposerUpload[]) => {
      setState((current) => {
        const items = current.ownerKey === forOwner ? current.items : [];
        return { ownerKey: forOwner, items: next(items) };
      });
    },
    [],
  );

  /** Runs one upload of `file` as the row `localId` of `startedFor`, from where it got to. */
  const start = useCallback(
    (startedFor: string, localId: string, file: File) => {
      const base = { localId, name: file.name, size: file.size };
      const update = (next: (item: ComposerUpload) => ComposerUpload) => {
        setState((current) =>
          current.ownerKey === startedFor
            ? {
                ownerKey: startedFor,
                items: current.items.map((item) => (item.localId === localId ? next(item) : item)),
              }
            : current,
        );
      };
      const controller = new AbortController();
      runningRef.current.set(localId, controller);
      const onProgress = (percent: number) => {
        update((item) => (item.status === 'uploading' ? { ...item, progress: percent } : item));
      };
      uploadFile(ownerRef.current, file, transport, {
        onProgress,
        signal: controller.signal,
        uploadedId: uploadedRef.current.get(localId),
        onUploaded: (fileId) => {
          uploadedRef.current.set(localId, fileId);
        },
      })
        .then(
          (stored) => {
            filesRef.current.delete(localId);
            uploadedRef.current.delete(localId);
            update(() => ({ ...base, status: 'ready', file: stored }));
          },
          (error: unknown) => {
            // A removed file or a left owner: nothing to show.
            if (error instanceof UploadAbortedError) return;
            const failure = failureOf(error);
            if (canRetry(failure)) retryableRef.current.set(localId, failure.retryAt);
            update(() => ({ ...base, status: 'error', failure }));
          },
        )
        .finally(() => {
          if (runningRef.current.get(localId) === controller) runningRef.current.delete(localId);
        });
    },
    [transport],
  );

  const add = useCallback(
    (files: Iterable<File>): AddedFiles => {
      const picked = [...files];
      const accepted = picked.slice(0, Math.max(0, max - listedRef.current.size));
      for (const file of accepted) {
        const localId = uuidv7();
        listedRef.current.add(localId);
        filesRef.current.set(localId, file);
        change(ownerKey, (items) => [
          ...items,
          { localId, name: file.name, size: file.size, status: 'uploading', progress: 0 },
        ]);
        start(ownerKey, localId, file);
      }
      return { added: accepted.length, skipped: picked.length - accepted.length };
    },
    [change, max, ownerKey, start],
  );

  /** Puts the rows back to `uploading` in one update and starts their uploads. */
  const restart = useCallback(
    (localIds: string[]) => {
      const files = new Map<string, File>();
      for (const localId of localIds) {
        const file = filesRef.current.get(localId);
        if (!file || !retryableRef.current.delete(localId)) continue;
        files.set(localId, file);
      }
      if (files.size === 0) return;
      change(ownerKey, (items) =>
        items.map((item) =>
          files.has(item.localId)
            ? {
                localId: item.localId,
                name: item.name,
                size: item.size,
                status: 'uploading',
                progress: 0,
              }
            : item,
        ),
      );
      for (const [localId, file] of files) start(ownerKey, localId, file);
    },
    [change, ownerKey, start],
  );

  /**
   * Uploads a failed file again: a new upload-url (the old link may have expired), the same File.
   * If the store already took its bytes, only `complete` is asked again (UL-827). Nothing happens for a failure a retry cannot fix (size, type).
   */
  const retry = useCallback(
    (localId: string) => {
      restart([localId]);
    },
    [restart],
  );

  /** Uploads every failed file a retry can help again, except those a rate limit still holds. */
  const retryAll = useCallback(() => {
    const now = Date.now();
    restart(
      [...retryableRef.current]
        .filter(([, retryAt]) => retryAt === undefined || retryAt <= now)
        .map(([localId]) => localId),
    );
  }, [restart]);

  const remove = useCallback(
    (localId: string) => {
      runningRef.current.get(localId)?.abort();
      runningRef.current.delete(localId);
      filesRef.current.delete(localId);
      retryableRef.current.delete(localId);
      uploadedRef.current.delete(localId);
      listedRef.current.delete(localId);
      change(ownerKey, (items) => items.filter((item) => item.localId !== localId));
    },
    [change, ownerKey],
  );

  /** Empties the list after the files went out with a message (UL-263). */
  const clear = useCallback(() => {
    filesRef.current.clear();
    retryableRef.current.clear();
    uploadedRef.current.clear();
    listedRef.current.clear();
    change(ownerKey, () => []);
  }, [change, ownerKey]);

  return { uploads, add, remove, retry, retryAll, clear };
}
