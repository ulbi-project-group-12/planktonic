'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FILE_MAX_SIZE_BYTES,
  type FileResponse,
  isAllowedFileType,
  type UploadUrlResponse,
} from '@app/contracts';
import { filesComplete, filesCreateUploadUrl } from '@/shared/api';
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

/** The three requests of an upload, injectable for tests. */
export interface UploadTransport {
  createUploadUrl: (body: {
    channelId: string;
    name: string;
    size: number;
    mime: string;
  }) => Promise<UploadUrlResponse>;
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

const defaultTransport: UploadTransport = {
  createUploadUrl: (body) => filesCreateUploadUrl(body),
  put: putWithProgress,
  complete: (fileId) => filesComplete(fileId),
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
 * Uploads one file into a channel: `upload-url`, the PUT straight to S3, then `complete`. A file
 * over the limit is refused here, before any request; the api checks again on both calls.
 */
export async function uploadFile(
  channelId: string,
  file: File,
  transport: UploadTransport = defaultTransport,
  options: PutOptions = {},
): Promise<FileResponse> {
  if (file.size > FILE_MAX_SIZE_BYTES) {
    throw new FileTooLargeError();
  }
  const mime = fileTypeOf(file);
  if (!isAllowedFileType(mime.toLowerCase())) {
    throw new FileTypeNotAllowedError();
  }
  const issued = await transport.createUploadUrl({
    channelId,
    name: file.name,
    size: file.size,
    mime,
  });
  if (options.signal?.aborted) throw new UploadAbortedError();
  await transport.put(issued.uploadUrl, issued.uploadHeaders, file, options);
  if (options.signal?.aborted) throw new UploadAbortedError();
  return transport.complete(issued.file.id);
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
  // fetch rejects with a TypeError when the api cannot be reached at all.
  return apiUploadFailure(error, now) ?? { reason: 'network' };
}

/**
 * The attached files of one upload target, a channel today (UL-261, UL-270). Not tied to the
 * channel page: the task card reuses it in phase 8. Switching to another channel starts an empty
 * list and aborts the uploads still running for the one left; removing a file aborts its upload.
 * A PENDING row left on the server is never shown and a later cleanup removes it.
 */
export function useFileUploads(channelId: string, transport: UploadTransport = defaultTransport) {
  // The list belongs to the channel it was made in: another channel reads as empty, and a late
  // result for a channel the composer has left changes nothing.
  const [state, setState] = useState<{ channelId: string; items: ComposerUpload[] }>({
    channelId,
    items: [],
  });
  const uploads = state.channelId === channelId ? state.items : [];
  // The running uploads by localId, to abort one on remove and all of them on a channel switch.
  const runningRef = useRef(new Map<string, AbortController>());
  // The picked files by localId, so "Retry" can send the same File again (UL-272).
  const filesRef = useRef(new Map<string, File>());
  // The rows whose failure a retry can fix: read by `retry` without depending on the list.
  const retryableRef = useRef(new Set<string>());

  useEffect(() => {
    const controllers = runningRef.current;
    const files = filesRef.current;
    const retryable = retryableRef.current;
    return () => {
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
      files.clear();
      retryable.clear();
    };
  }, [channelId]);

  const change = useCallback(
    (inChannel: string, next: (items: ComposerUpload[]) => ComposerUpload[]) => {
      setState((current) => {
        const items = current.channelId === inChannel ? current.items : [];
        return { channelId: inChannel, items: next(items) };
      });
    },
    [],
  );

  /** Runs one upload of `file` as the row `localId` of `startedIn`, from upload-url on. */
  const start = useCallback(
    (startedIn: string, localId: string, file: File) => {
      const base = { localId, name: file.name, size: file.size };
      const update = (next: (item: ComposerUpload) => ComposerUpload) => {
        setState((current) =>
          current.channelId === startedIn
            ? {
                channelId: startedIn,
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
      uploadFile(startedIn, file, transport, { onProgress, signal: controller.signal })
        .then(
          (stored) => {
            filesRef.current.delete(localId);
            update(() => ({ ...base, status: 'ready', file: stored }));
          },
          (error: unknown) => {
            // A removed file or a left channel: nothing to show.
            if (error instanceof UploadAbortedError) return;
            const failure = failureOf(error);
            if (canRetry(failure)) retryableRef.current.add(localId);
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
    (files: Iterable<File>) => {
      for (const file of files) {
        const localId = uuidv7();
        filesRef.current.set(localId, file);
        change(channelId, (items) => [
          ...items,
          { localId, name: file.name, size: file.size, status: 'uploading', progress: 0 },
        ]);
        start(channelId, localId, file);
      }
    },
    [change, channelId, start],
  );

  /**
   * Uploads a failed file again from the start: a new upload-url (the old link may have
   * expired), the same File. Nothing happens for a failure a retry cannot fix (size, type).
   */
  const retry = useCallback(
    (localId: string) => {
      const file = filesRef.current.get(localId);
      if (!file || !retryableRef.current.has(localId)) return;
      retryableRef.current.delete(localId);
      change(channelId, (items) =>
        items.map((upload) =>
          upload.localId === localId
            ? { localId, name: file.name, size: file.size, status: 'uploading', progress: 0 }
            : upload,
        ),
      );
      start(channelId, localId, file);
    },
    [change, channelId, start],
  );

  const remove = useCallback(
    (localId: string) => {
      runningRef.current.get(localId)?.abort();
      runningRef.current.delete(localId);
      filesRef.current.delete(localId);
      retryableRef.current.delete(localId);
      change(channelId, (items) => items.filter((item) => item.localId !== localId));
    },
    [change, channelId],
  );

  /** Empties the list after the files went out with a message (UL-263). */
  const clear = useCallback(() => {
    filesRef.current.clear();
    retryableRef.current.clear();
    change(channelId, () => []);
  }, [change, channelId]);

  return { uploads, add, remove, retry, clear };
}
