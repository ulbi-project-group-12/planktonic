import { RequestTimeoutError } from './http-client';

/**
 * Ends the wait for `request` after `limitMs`, whatever it waits for. The limit of `apiFetch` covers
 * each attempt but not the token refresh between them, and that may wait for another tab without an
 * end. An abandoned request sends nothing more: its signal is aborted.
 */
export async function withinTime<T>(
  limitMs: number,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const timeout = new RequestTimeoutError();
      reject(timeout);
      controller.abort(timeout);
    }, limitMs);
  });
  try {
    return await Promise.race([request(controller.signal), limit]);
  } finally {
    clearTimeout(timer);
  }
}
