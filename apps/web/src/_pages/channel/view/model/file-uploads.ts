'use client';

import { useCallback, useState } from 'react';
import {
  FILE_MAX_SIZE_BYTES,
  type FileResponse,
  isAllowedFileType,
  type UploadUrlResponse,
} from '@app/contracts';
import { filesComplete, filesCreateUploadUrl, getApiErrorCode } from '@/shared/api';
import { uuidv7 } from '@/shared/lib';

/**
 * One file the user attached in the composer (UL-261). `uploading` from the pick until
 * `complete` answers; `ready` with the stored file; `error` with the api error code (or
 * `file.too_large` from the check before any request, `request.failed` for a network error).
 */
export type ComposerUpload =
  | { localId: string; name: string; size: number; status: 'uploading' }
  | { localId: string; name: string; size: number; status: 'ready'; file: FileResponse }
  | { localId: string; name: string; size: number; status: 'error'; errorCode: string };

/** The three requests of an upload, injectable for tests. */
export interface UploadTransport {
  createUploadUrl: (body: {
    channelId: string;
    name: string;
    size: number;
    mime: string;
  }) => Promise<UploadUrlResponse>;
  put: (url: string, headers: Record<string, string>, file: Blob) => Promise<void>;
  complete: (fileId: string) => Promise<FileResponse>;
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

const defaultTransport: UploadTransport = {
  createUploadUrl: (body) => filesCreateUploadUrl(body),
  put: async (url, headers, file) => {
    let response: Response;
    try {
      // Straight to S3 with exactly the signed headers: no cookies, no api in between.
      response = await fetch(url, { method: 'PUT', headers, body: file, credentials: 'omit' });
    } catch {
      throw new StorageUploadError(null);
    }
    if (!response.ok) throw new StorageUploadError(response.status);
  },
  complete: (fileId) => filesComplete(fileId),
};

/** The code the composer shows for a failed upload. */
export function uploadErrorCode(error: unknown): string {
  if (error instanceof StorageUploadError) return 'request.failed';
  return getApiErrorCode(error)?.code ?? 'request.failed';
}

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
  await transport.put(issued.uploadUrl, issued.uploadHeaders, file);
  return transport.complete(issued.file.id);
}

/** A file over `FILE_MAX_SIZE_BYTES`, refused before any request. */
export class FileTooLargeError extends Error {
  constructor() {
    super('file too large');
    this.name = 'FileTooLargeError';
  }
}

function errorCodeOf(error: unknown): string {
  if (error instanceof FileTooLargeError) return 'file.too_large';
  if (error instanceof FileTypeNotAllowedError) return 'file.type_not_allowed';
  return uploadErrorCode(error);
}

/**
 * The composer's attached files for one channel. Switching channels starts an empty list; an
 * upload that finishes after the switch is dropped. Removing a file only hides it: a PENDING row
 * left on the server is never shown and a later cleanup removes it.
 */
export function useFileUploads(channelId: string, transport: UploadTransport = defaultTransport) {
  // The list belongs to the channel it was made in: another channel reads as empty, and a late
  // result for a channel the composer has left changes nothing.
  const [state, setState] = useState<{ channelId: string; items: ComposerUpload[] }>({
    channelId,
    items: [],
  });
  const uploads = state.channelId === channelId ? state.items : [];

  const change = useCallback(
    (inChannel: string, next: (items: ComposerUpload[]) => ComposerUpload[]) => {
      setState((current) => {
        const items = current.channelId === inChannel ? current.items : [];
        return { channelId: inChannel, items: next(items) };
      });
    },
    [],
  );

  const add = useCallback(
    (files: Iterable<File>) => {
      for (const file of files) {
        const localId = uuidv7();
        const base = { localId, name: file.name, size: file.size };
        const startedIn = channelId;
        change(startedIn, (items) => [...items, { ...base, status: 'uploading' }]);
        const settle = (next: ComposerUpload) => {
          setState((current) =>
            current.channelId === startedIn
              ? {
                  channelId: startedIn,
                  items: current.items.map((item) => (item.localId === localId ? next : item)),
                }
              : current,
          );
        };
        uploadFile(startedIn, file, transport).then(
          (stored) => {
            settle({ ...base, status: 'ready', file: stored });
          },
          (error: unknown) => {
            settle({ ...base, status: 'error', errorCode: errorCodeOf(error) });
          },
        );
      }
    },
    [change, channelId, transport],
  );

  const remove = useCallback(
    (localId: string) => {
      change(channelId, (items) => items.filter((item) => item.localId !== localId));
    },
    [change, channelId],
  );

  /** Empties the list after the files went out with a message (UL-263). */
  const clear = useCallback(() => {
    change(channelId, () => []);
  }, [change, channelId]);

  return { uploads, add, remove, clear };
}
