import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FILE_MAX_SIZE_BYTES, type FileResponse, type UploadUrlResponse } from '@app/contracts';
import {
  FileTooLargeError,
  FileTypeNotAllowedError,
  fileTypeOf,
  StorageUploadError,
  type UploadTransport,
  uploadErrorCode,
  uploadFile,
  useFileUploads,
} from './file-uploads';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const FILE_ID = '00000000-0000-7000-8000-00000000000f';

const stored: FileResponse = {
  id: FILE_ID,
  channelId: CHANNEL,
  uploaderId: '00000000-0000-7000-8000-000000000002',
  name: 'notes.txt',
  size: 5,
  mime: 'text/plain',
  status: 'READY',
  createdAt: '2026-12-10T10:00:00.000Z',
};

const issued: UploadUrlResponse = {
  file: { ...stored, status: 'PENDING' },
  uploadUrl: 'https://files.example.test/signed',
  uploadHeaders: { 'Content-Type': 'text/plain' },
  expiresAt: '2026-12-10T10:05:00.000Z',
};

function transport(overrides: Partial<UploadTransport> = {}): UploadTransport {
  return {
    createUploadUrl: vi.fn<UploadTransport['createUploadUrl']>().mockResolvedValue(issued),
    put: vi.fn<UploadTransport['put']>().mockResolvedValue(undefined),
    complete: vi.fn<UploadTransport['complete']>().mockResolvedValue(stored),
    ...overrides,
  };
}

/** A File that reports `size` without allocating it. */
function fileOf(name: string, size: number, type = 'text/plain'): File {
  const file = new File(['hello'], name, { type });
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

describe('uploadFile', () => {
  it('asks for a link, PUTs the bytes with the signed headers, then completes', async () => {
    const calls = transport();
    const file = fileOf('notes.txt', 5);

    await expect(uploadFile(CHANNEL, file, calls)).resolves.toEqual(stored);
    expect(calls.createUploadUrl).toHaveBeenCalledWith({
      channelId: CHANNEL,
      name: 'notes.txt',
      size: 5,
      mime: 'text/plain',
    });
    expect(calls.put).toHaveBeenCalledWith(issued.uploadUrl, issued.uploadHeaders, file);
    expect(calls.complete).toHaveBeenCalledWith(FILE_ID);
  });

  it('guesses a text type from the extension when the browser sends none', async () => {
    const calls = transport();
    await uploadFile(CHANNEL, fileOf('README.md', 5, ''), calls);
    expect(calls.createUploadUrl).toHaveBeenCalledWith(
      expect.objectContaining({ mime: 'text/markdown' }),
    );
  });

  it('reads a Windows .csv as text/csv', () => {
    expect(fileTypeOf(fileOf('table.csv', 5, 'application/vnd.ms-excel'))).toBe('text/csv');
  });

  it.each([
    ['blob', ''],
    ['logo.svg', 'image/svg+xml'],
    ['setup.exe', 'application/x-msdownload'],
  ])('refuses %s (%s) before any request', async (name, type) => {
    const calls = transport();
    await expect(uploadFile(CHANNEL, fileOf(name, 5, type), calls)).rejects.toBeInstanceOf(
      FileTypeNotAllowedError,
    );
    expect(calls.createUploadUrl).not.toHaveBeenCalled();
  });

  it('refuses a file over 25 MB before any request', async () => {
    const calls = transport();
    await expect(
      uploadFile(CHANNEL, fileOf('big.bin', FILE_MAX_SIZE_BYTES + 1), calls),
    ).rejects.toBeInstanceOf(FileTooLargeError);
    expect(calls.createUploadUrl).not.toHaveBeenCalled();
  });

  it('does not complete when the PUT fails', async () => {
    const calls = transport({ put: vi.fn().mockRejectedValue(new StorageUploadError(403)) });
    await expect(uploadFile(CHANNEL, fileOf('a.txt', 5), calls)).rejects.toBeInstanceOf(
      StorageUploadError,
    );
    expect(calls.complete).not.toHaveBeenCalled();
  });
});

describe('uploadErrorCode', () => {
  it('reads a failed PUT as request.failed', () => {
    expect(uploadErrorCode(new StorageUploadError(403))).toBe('request.failed');
    expect(uploadErrorCode(new Error('offline'))).toBe('request.failed');
  });
});

describe('useFileUploads', () => {
  it('lists a file as uploading, then as ready', async () => {
    let finish: (file: FileResponse) => void = () => undefined;
    const calls = transport({
      complete: vi.fn(
        () =>
          new Promise<FileResponse>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    const { result } = renderHook(() => useFileUploads(CHANNEL, calls));

    act(() => {
      result.current.add([fileOf('notes.txt', 5)]);
    });
    expect(result.current.uploads).toMatchObject([
      { name: 'notes.txt', size: 5, status: 'uploading' },
    ]);

    await waitFor(() => {
      expect(calls.complete).toHaveBeenCalled();
    });
    act(() => {
      finish(stored);
    });
    await waitFor(() => {
      expect(result.current.uploads).toMatchObject([{ status: 'ready', file: stored }]);
    });
  });

  it('shows file.too_large for a file over the limit, with no request', async () => {
    const calls = transport();
    const { result } = renderHook(() => useFileUploads(CHANNEL, calls));
    act(() => {
      result.current.add([fileOf('big.bin', FILE_MAX_SIZE_BYTES + 1)]);
    });
    await waitFor(() => {
      expect(result.current.uploads).toMatchObject([
        { status: 'error', errorCode: 'file.too_large' },
      ]);
    });
    expect(calls.createUploadUrl).not.toHaveBeenCalled();
  });

  it('removes a file from the list', async () => {
    const { result } = renderHook(() => useFileUploads(CHANNEL, transport()));
    act(() => {
      result.current.add([fileOf('notes.txt', 5)]);
    });
    await waitFor(() => {
      expect(result.current.uploads[0]?.status).toBe('ready');
    });
    act(() => {
      result.current.remove(result.current.uploads[0]!.localId);
    });
    expect(result.current.uploads).toEqual([]);
  });

  it('starts an empty list in another channel', async () => {
    const { result, rerender } = renderHook(({ id }) => useFileUploads(id, transport()), {
      initialProps: { id: CHANNEL },
    });
    act(() => {
      result.current.add([fileOf('notes.txt', 5)]);
    });
    await waitFor(() => {
      expect(result.current.uploads).toHaveLength(1);
    });
    rerender({ id: '00000000-0000-7000-8000-000000000002' });
    expect(result.current.uploads).toEqual([]);
  });
});
