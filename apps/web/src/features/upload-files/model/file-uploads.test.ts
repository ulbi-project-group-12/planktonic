import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, RequestTimeoutError } from '@/shared/api';
import { FILE_MAX_SIZE_BYTES, type FileResponse, type UploadUrlResponse } from '@app/contracts';
import {
  FileTooLargeError,
  FileTypeNotAllowedError,
  fileTypeOf,
  putWithProgress,
  StorageUploadError,
  UploadAbortedError,
  type UploadTransport,
  failureOf,
  uploadFile,
  useFileUploads,
} from './file-uploads';
import { canRetry } from './upload-errors';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const FILE_ID = '00000000-0000-7000-8000-00000000000f';

const stored: FileResponse = {
  id: FILE_ID,
  channelId: CHANNEL,
  taskId: null,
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

    await expect(uploadFile({ channelId: CHANNEL }, file, calls)).resolves.toEqual(stored);
    expect(calls.createUploadUrl).toHaveBeenCalledWith({
      channelId: CHANNEL,
      name: 'notes.txt',
      size: 5,
      mime: 'text/plain',
    });
    expect(calls.put).toHaveBeenCalledWith(
      issued.uploadUrl,
      issued.uploadHeaders,
      file,
      expect.any(Object),
    );
    expect(calls.complete).toHaveBeenCalledWith(FILE_ID);
  });

  it('guesses a text type from the extension when the browser sends none', async () => {
    const calls = transport();
    await uploadFile({ channelId: CHANNEL }, fileOf('README.md', 5, ''), calls);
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
    await expect(
      uploadFile({ channelId: CHANNEL }, fileOf(name, 5, type), calls),
    ).rejects.toBeInstanceOf(FileTypeNotAllowedError);
    expect(calls.createUploadUrl).not.toHaveBeenCalled();
  });

  it('refuses a file over 25 MB before any request', async () => {
    const calls = transport();
    await expect(
      uploadFile({ channelId: CHANNEL }, fileOf('big.bin', FILE_MAX_SIZE_BYTES + 1), calls),
    ).rejects.toBeInstanceOf(FileTooLargeError);
    expect(calls.createUploadUrl).not.toHaveBeenCalled();
  });

  it('does not complete when the PUT fails', async () => {
    const calls = transport({ put: vi.fn().mockRejectedValue(new StorageUploadError(403)) });
    await expect(
      uploadFile({ channelId: CHANNEL }, fileOf('a.txt', 5), calls),
    ).rejects.toBeInstanceOf(StorageUploadError);
    expect(calls.complete).not.toHaveBeenCalled();
  });
});

describe('failureOf (UL-272)', () => {
  const now = Date.parse('2026-12-10T10:00:00.000Z');

  it.each([
    ['too large, before any request', new FileTooLargeError(), 'too_large', false],
    ['a type not allowed, before any request', new FileTypeNotAllowedError(), 'type', false],
    ['no answer from S3', new StorageUploadError(null), 'network', true],
    ['S3 refusing an expired link', new StorageUploadError(403), 'expired', true],
    ['another S3 status', new StorageUploadError(500), 'failed', true],
    ['the api unreachable', new TypeError('Failed to fetch'), 'network', true],
    ['the api: 413', new ApiError(413, { code: 'file.too_large' }), 'too_large', false],
    ['the api: 415', new ApiError(415, { code: 'file.type_mismatch' }), 'type', false],
    ['the api: 403', new ApiError(403, { code: 'file.upload_forbidden' }), 'forbidden', false],
    ['the api: 409', new ApiError(409, { code: 'file.size_mismatch' }), 'failed', true],
  ])('reads %s', (_name, error, reason, retry) => {
    const failure = failureOf(error, now);
    expect(failure.reason).toBe(reason);
    expect(canRetry(failure)).toBe(retry);
  });

  it('keeps the api code and the limit for the text', () => {
    expect(failureOf(new FileTooLargeError())).toEqual({
      reason: 'too_large',
      code: 'file.too_large',
      params: { maximum: FILE_MAX_SIZE_BYTES },
    });
    expect(failureOf(new ApiError(415, { code: 'file.type_mismatch' }))).toMatchObject({
      code: 'file.type_mismatch',
    });
  });

  it('reads the wait of RATE_LIMITED from retryAfterMs or retryAfterSeconds', () => {
    expect(
      failureOf(new ApiError(429, { code: 'request.too_many', retryAfterMs: 30_000 }), now),
    ).toEqual({ reason: 'rate_limited', code: 'request.too_many', retryAt: now + 30_000 });
    expect(failureOf(new ApiError(429, { retryAfterSeconds: 5 }), now).retryAt).toBe(now + 5000);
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
    const { result } = renderHook(() => useFileUploads({ channelId: CHANNEL }, calls));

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
    const { result } = renderHook(() => useFileUploads({ channelId: CHANNEL }, calls));
    act(() => {
      result.current.add([fileOf('big.bin', FILE_MAX_SIZE_BYTES + 1)]);
    });
    await waitFor(() => {
      expect(result.current.uploads).toMatchObject([
        { status: 'error', failure: { reason: 'too_large', code: 'file.too_large' } },
      ]);
    });
    expect(calls.createUploadUrl).not.toHaveBeenCalled();
  });

  it('removes a file from the list', async () => {
    const { result } = renderHook(() => useFileUploads({ channelId: CHANNEL }, transport()));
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
    const { result, rerender } = renderHook(
      ({ id }) => useFileUploads({ channelId: id }, transport()),
      {
        initialProps: { id: CHANNEL },
      },
    );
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

/** A stand-in for XMLHttpRequest that the test drives by hand (UL-270). */
class FakeXhr {
  static last: FakeXhr | undefined;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  withCredentials = true;
  status = 0;
  body: unknown;
  aborted = false;
  upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  constructor() {
    FakeXhr.last = this;
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }

  send(body: unknown) {
    this.body = body;
  }

  abort() {
    this.aborted = true;
    this.onabort?.();
  }

  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total } as ProgressEvent);
  }

  finish(status: number) {
    this.status = status;
    this.onload?.();
  }
}

function lastXhr(): FakeXhr {
  if (!FakeXhr.last) throw new Error('no request was sent');
  return FakeXhr.last;
}

describe('putWithProgress (UL-270)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    FakeXhr.last = undefined;
  });

  it('PUTs the file with the signed headers, no cookies, and reports the percent', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const onProgress = vi.fn<(percent: number) => void>();
    const file = fileOf('notes.txt', 5);

    const done = putWithProgress(issued.uploadUrl, issued.uploadHeaders, file, { onProgress });
    const request = lastXhr();
    expect([request.method, request.url, request.withCredentials]).toEqual([
      'PUT',
      issued.uploadUrl,
      false,
    ]);
    expect(request.headers).toEqual({ 'Content-Type': 'text/plain' });
    expect(request.body).toBe(file);

    request.progress(1, 4);
    request.progress(3, 4);
    request.finish(200);
    await expect(done).resolves.toBeUndefined();
    expect(onProgress.mock.calls.map(([percent]) => percent)).toEqual([25, 75, 100]);
  });

  it('rejects with StorageUploadError when the store refuses the PUT', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const done = putWithProgress(issued.uploadUrl, {}, fileOf('a.txt', 1));
    lastXhr().finish(403);
    await expect(done).rejects.toMatchObject({ name: 'StorageUploadError', status: 403 });
  });

  it('aborts the request when the signal fires', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const controller = new AbortController();
    const done = putWithProgress(issued.uploadUrl, {}, fileOf('a.txt', 1), {
      signal: controller.signal,
    });
    controller.abort();
    await expect(done).rejects.toBeInstanceOf(UploadAbortedError);
    expect(lastXhr().aborted).toBe(true);
  });
});

describe('uploadFile and the time limit of requests (UL-827)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    FakeXhr.last = undefined;
  });

  it('cuts neither a long upload nor a slow check of the file after it', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (url === '/api/files/upload-url') return Promise.resolve(Response.json(issued));
      return new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason as Error);
        });
        setTimeout(() => {
          resolve(Response.json(stored));
        }, 45_000);
      });
    });
    const settled = vi.fn();
    void uploadFile({ channelId: CHANNEL }, fileOf('notes.txt', 5)).then(settled, settled);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(lastXhr().aborted).toBe(false);
    lastXhr().finish(200);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(settled).toHaveBeenCalledExactlyOnceWith(stored);
  });
});

describe('useFileUploads progress and cancel (UL-270)', () => {
  /** A transport whose PUT stays open: the test reports progress and finishes it by hand. */
  function heldPut() {
    let report: ((percent: number) => void) | undefined;
    let release: (() => void) | undefined;
    let signal: AbortSignal | undefined;
    const calls = transport({
      put: vi.fn<UploadTransport['put']>(
        (_url, _headers, _file, options) =>
          new Promise<void>((resolve, reject) => {
            report = options?.onProgress;
            signal = options?.signal;
            release = resolve;
            options?.signal?.addEventListener('abort', () => {
              reject(new UploadAbortedError());
            });
          }),
      ),
    });
    return {
      calls,
      report: (percent: number) => report?.(percent),
      release: () => release?.(),
      signal: () => signal,
    };
  }

  it('shows the percent of a running upload, then the ready file', async () => {
    const held = heldPut();
    const { result } = renderHook(() => useFileUploads({ channelId: CHANNEL }, held.calls));
    act(() => {
      result.current.add([fileOf('notes.txt', 5)]);
    });
    expect(result.current.uploads).toMatchObject([{ status: 'uploading', progress: 0 }]);
    await waitFor(() => {
      expect(held.calls.put).toHaveBeenCalled();
    });

    act(() => {
      held.report(40);
    });
    expect(result.current.uploads).toMatchObject([{ status: 'uploading', progress: 40 }]);

    act(() => {
      held.release();
    });
    await waitFor(() => {
      expect(result.current.uploads).toMatchObject([{ status: 'ready', file: stored }]);
    });
  });

  it('aborts the upload of a removed file and completes nothing', async () => {
    const held = heldPut();
    const { result } = renderHook(() => useFileUploads({ channelId: CHANNEL }, held.calls));
    act(() => {
      result.current.add([fileOf('notes.txt', 5)]);
    });
    await waitFor(() => {
      expect(held.calls.put).toHaveBeenCalled();
    });

    act(() => {
      result.current.remove(result.current.uploads[0]!.localId);
    });
    expect(result.current.uploads).toEqual([]);
    expect(held.signal()?.aborted).toBe(true);
    await Promise.resolve();
    expect(held.calls.complete).not.toHaveBeenCalled();
  });

  it('aborts the uploads of a channel the composer left', async () => {
    const held = heldPut();
    const { result, rerender } = renderHook(
      ({ id }) => useFileUploads({ channelId: id }, held.calls),
      {
        initialProps: { id: CHANNEL },
      },
    );
    act(() => {
      result.current.add([fileOf('notes.txt', 5)]);
    });
    await waitFor(() => {
      expect(held.calls.put).toHaveBeenCalled();
    });

    rerender({ id: '00000000-0000-7000-8000-000000000002' });
    expect(held.signal()?.aborted).toBe(true);
    expect(result.current.uploads).toEqual([]);
  });
});

describe('useFileUploads retry after a lost answer of complete (UL-827)', () => {
  async function failedComplete(complete: UploadTransport['complete']) {
    const calls = transport({ complete });
    const { result } = renderHook(() => useFileUploads({ channelId: CHANNEL }, calls));
    act(() => {
      result.current.add([fileOf('notes.txt', 5)]);
    });
    await waitFor(() => {
      expect(result.current.uploads).toMatchObject([{ status: 'error' }]);
    });
    const retry = () => {
      act(() => {
        result.current.retry(result.current.uploads[0]!.localId);
      });
    };
    return { calls, result, retry };
  }

  it.each([
    ['no answer in time', new RequestTimeoutError()],
    ['a dropped connection', new TypeError('Failed to fetch')],
    ['another check of the file still running', new ApiError(409, { code: 'file.completing' })],
  ])('completes the same file after %s, without a second copy', async (_case, error) => {
    const complete = vi
      .fn<UploadTransport['complete']>()
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error)
      .mockResolvedValue(stored);
    const { calls, result, retry } = await failedComplete(complete);

    retry();
    await waitFor(() => {
      expect(complete).toHaveBeenCalledTimes(2);
      expect(result.current.uploads).toMatchObject([{ status: 'error' }]);
    });
    retry();
    await waitFor(() => {
      expect(result.current.uploads).toMatchObject([{ status: 'ready', file: stored }]);
    });

    expect(complete.mock.calls).toEqual([[FILE_ID], [FILE_ID], [FILE_ID]]);
    expect(calls.createUploadUrl).toHaveBeenCalledOnce();
    expect(calls.put).toHaveBeenCalledOnce();
  });

  it.each([
    ['is gone', new ApiError(404, { code: 'file.not_found' })],
    ['never arrived', new ApiError(409, { code: 'file.not_uploaded' })],
    ['was refused', new ApiError(409, { code: 'file.rejected' })],
  ])('uploads the file again when the api says it %s', async (_case, error) => {
    const complete = vi
      .fn<UploadTransport['complete']>()
      .mockRejectedValueOnce(new RequestTimeoutError())
      .mockRejectedValueOnce(error)
      .mockResolvedValue(stored);
    const { calls, result, retry } = await failedComplete(complete);

    retry();
    await waitFor(() => {
      expect(result.current.uploads).toMatchObject([{ status: 'ready', file: stored }]);
    });
    expect(calls.createUploadUrl).toHaveBeenCalledTimes(2);
    expect(calls.put).toHaveBeenCalledTimes(2);
  });

  it('starts nothing again for a file removed while it is completed', async () => {
    let refuse: ((error: Error) => void) | undefined;
    const complete = vi
      .fn<UploadTransport['complete']>()
      .mockRejectedValueOnce(new RequestTimeoutError())
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            refuse = reject;
          }),
      );
    const { calls, result, retry } = await failedComplete(complete);
    retry();
    await waitFor(() => {
      expect(refuse).toBeDefined();
    });
    act(() => {
      result.current.remove(result.current.uploads[0]!.localId);
    });
    await act(async () => {
      refuse?.(new ApiError(404, { code: 'file.not_found' }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.createUploadUrl).toHaveBeenCalledOnce();
    expect(result.current.uploads).toEqual([]);
  });
});

describe('useFileUploads with a limit, and retryAll (UL-867)', () => {
  const OTHER = '00000000-0000-7000-8000-000000000002';
  const files = (count: number) =>
    Array.from({ length: count }, (_, index) => fileOf(`f${String(index)}.txt`, 5));
  const setUp = (calls: UploadTransport, max?: number) =>
    renderHook(({ id }) => useFileUploads({ channelId: id }, calls, { max }), {
      initialProps: { id: CHANNEL },
    });
  const never = () => new Promise<never>(() => undefined);

  it('takes files up to the limit, also from two calls in a row', () => {
    const calls = transport({ createUploadUrl: vi.fn(never) });
    const { result } = setUp(calls, 10);
    const answers: unknown[] = [];
    act(() => {
      answers.push(result.current.add(files(6)), result.current.add(files(6)));
    });
    expect(answers).toEqual([
      { added: 6, skipped: 0 },
      { added: 4, skipped: 2 },
    ]);
    expect(result.current.uploads).toHaveLength(10);
    expect(calls.createUploadUrl).toHaveBeenCalledTimes(10);
  });

  it('frees a place on remove, clear and a switch of the channel', () => {
    const { result, rerender } = setUp(transport({ createUploadUrl: vi.fn(never) }), 2);
    const add = (count: number) => {
      let answer: unknown;
      act(() => {
        answer = result.current.add(files(count));
      });
      return answer;
    };
    expect(add(3)).toEqual({ added: 2, skipped: 1 });
    act(() => {
      result.current.remove(result.current.uploads[0]!.localId);
    });
    expect(add(2)).toEqual({ added: 1, skipped: 1 });
    act(() => {
      result.current.clear();
    });
    expect(add(2)).toEqual({ added: 2, skipped: 0 });
    rerender({ id: OTHER });
    expect(result.current.uploads).toEqual([]);
    expect(add(2)).toEqual({ added: 2, skipped: 0 });
  });

  it('does not bring the rows of a channel back with it', () => {
    const { result, rerender } = setUp(transport({ createUploadUrl: vi.fn(never) }), 2);
    act(() => {
      result.current.add(files(2));
    });
    rerender({ id: OTHER });
    rerender({ id: CHANNEL });
    expect(result.current.uploads).toEqual([]);
    act(() => {
      result.current.add(files(3));
    });
    expect(result.current.uploads).toHaveLength(2);
  });

  it('has no limit by default', () => {
    const { result } = setUp(transport({ createUploadUrl: vi.fn(never) }));
    act(() => {
      expect(result.current.add(files(12))).toEqual({ added: 12, skipped: 0 });
    });
    expect(result.current.uploads).toHaveLength(12);
  });

  it('shows a late answer for the channel left in no other one', async () => {
    let answer: ((file: FileResponse) => void) | undefined;
    const complete = vi.fn<UploadTransport['complete']>(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const { result, rerender } = setUp(transport({ complete }), 10);
    act(() => {
      result.current.add(files(1));
    });
    await waitFor(() => {
      expect(answer).toBeDefined();
    });
    rerender({ id: OTHER });
    await act(async () => {
      answer?.(stored);
      await Promise.resolve();
    });
    expect(result.current.uploads).toEqual([]);
  });

  it('retries all files a retry can help, but none still held by a rate limit', async () => {
    const attempts: string[] = [];
    let broken = true;
    const calls = transport({
      createUploadUrl: vi.fn<UploadTransport['createUploadUrl']>(({ name }) => {
        attempts.push(name);
        if (!broken) return Promise.resolve(issued);
        return Promise.reject(
          name === 'held.txt'
            ? new ApiError(429, { code: 'request.too_many', retryAfterMs: 60_000 })
            : new TypeError('Failed to fetch'),
        );
      }),
    });
    const { result } = setUp(calls, 10);
    act(() => {
      result.current.add([
        fileOf('a.txt', 5),
        fileOf('held.txt', 5),
        fileOf('huge.txt', FILE_MAX_SIZE_BYTES + 1),
        fileOf('b.txt', 5),
      ]);
    });
    await waitFor(() => {
      expect(result.current.uploads.every(({ status }) => status === 'error')).toBe(true);
    });
    broken = false;
    attempts.length = 0;
    act(() => {
      result.current.retryAll();
      // A second press finds nothing left to retry.
      result.current.retryAll();
    });
    expect(attempts).toEqual(['a.txt', 'b.txt']);
    await waitFor(() => {
      expect(result.current.uploads.map(({ status }) => status)).toEqual([
        'ready',
        'error',
        'error',
        'ready',
      ]);
    });
  });
});
