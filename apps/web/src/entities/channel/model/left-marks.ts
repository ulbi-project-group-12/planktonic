import type { QueryClient } from '@tanstack/react-query';
import { getSessionGeneration, getSocket, isApiError, sessionStore } from '@/shared/api';
import { findChannelUnread } from './unread-cache';

/** The pause before the next attempt: doubled by each failure, up to the longest one. */
const RETRY_MS = 2_000;
const LONGEST_RETRY_MS = 30_000;
/** An attempt without an answer for this long has failed: the others do not wait for it. */
const ATTEMPT_MS = 20_000;

/**
 * A refusal stays one: no access, no channel, a bad request. A full queue or a timeout passes, and
 * so does a 401 with the session still there: a token refresh that did not get through.
 */
export function canRetryMark(error: unknown): boolean {
  return !isApiError(error) || error.status >= 500 || [401, 408, 429].includes(error.status);
}

export interface LeftMarks {
  /** The last mark of a visit failed with `error`: it is sent again later, if it can succeed. */
  keep: (channelId: string, seq: string, error: unknown) => void;
}

/**
 * Read marks that failed while the reader was leaving their channel (UL-808). The visit is over, so
 * its tracker cannot repeat them; they are repeated here until the server has them. Each is exactly
 * the position that was read, and only the furthest one of a channel is kept. They go one at a time,
 * and the first failure pauses all of them: however many channels were left during an outage, it
 * costs one request per pause. A new connection sends them at once. They belong to the session that
 * read them: after a sign-out or an account switch nothing is sent.
 *
 * The queue ends with the page, so a page that goes away hands every kept mark to `sendLast` at once
 * (UL-837). A mark only moves forward on the server, so one that arrives twice changes nothing.
 */
export function createLeftMarks(
  queryClient: QueryClient,
  send: (channelId: string, seq: string, signal: AbortSignal) => Promise<unknown>,
  sendLast: (channelId: string, seq: string) => Promise<unknown>,
): LeftMarks {
  const marks = new Map<string, bigint>();
  let generation = getSessionGeneration();
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending = false;

  const isSameSession = () =>
    getSessionGeneration() === generation && sessionStore.getState().accessToken !== undefined;
  const isStored = (channelId: string, seq: bigint) =>
    BigInt(findChannelUnread(queryClient, channelId)?.lastReadSeq ?? 0) >= seq;
  const forget = (channelId: string, seq: bigint) => {
    if (marks.get(channelId) === seq) marks.delete(channelId);
  };

  const attempt = async (channelId: string, seq: bigint) => {
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        send(channelId, seq.toString(), controller.signal),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            reject(new Error('The read mark timed out'));
            controller.abort();
          }, ATTEMPT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };

  /** Sends the kept marks until one fails, or until another session has marks of its own. */
  const sendAll = async () => {
    const mine = generation;
    for (const [channelId, seq] of [...marks]) {
      if (generation !== mine || !isSameSession()) return;
      // Replaced by a further mark, or dropped with its session, while another one was under way.
      if (marks.get(channelId) !== seq) continue;
      if (!isStored(channelId, seq)) {
        const error = await attempt(channelId, seq).then(
          () => undefined,
          (reason: unknown) => reason,
        );
        // Another session has marks of its own by now: this answer says nothing about them.
        if (generation !== mine) return;
        if (error !== undefined && canRetryMark(error)) {
          // Last in the next round: a channel that always fails does not hold up the others.
          const kept = marks.get(channelId);
          marks.delete(channelId);
          if (kept !== undefined) marks.set(channelId, kept);
          failures += 1;
          return;
        }
        failures = 0;
      }
      forget(channelId, seq);
    }
  };
  const run = async () => {
    if (sending) return;
    clearTimeout(timer);
    sending = true;
    await sendAll();
    sending = false;
    if (!isSameSession()) marks.clear();
    if (marks.size > 0) wait();
    else stopListening();
  };
  const wait = () => {
    clearTimeout(timer);
    const pause = Math.min(LONGEST_RETRY_MS, RETRY_MS * 2 ** Math.max(0, failures - 1));
    timer = setTimeout(() => void run(), pause);
  };
  const onConnect = () => {
    failures = 0;
    void run();
  };

  // Nobody hears the answers, so the marks stay kept: the page may come back from the browser's cache.
  const onPageHide = () => {
    if (!isSameSession()) return;
    for (const [channelId, seq] of marks) {
      if (!isStored(channelId, seq)) sendLast(channelId, seq.toString()).catch(() => undefined);
    }
  };
  const stopListening = () => {
    getSocket().off('connect', onConnect);
    window.removeEventListener('pagehide', onPageHide);
  };

  return {
    keep: (channelId, seq, error) => {
      if (!canRetryMark(error)) return;
      if (getSessionGeneration() !== generation) {
        marks.clear();
        failures = 0;
        generation = getSessionGeneration();
      }
      if (!isSameSession()) return;
      const id = channelId.toLowerCase();
      const value = BigInt(seq);
      if (value <= (marks.get(id) ?? 0n)) return;
      const isFirst = marks.size === 0;
      marks.set(id, value);
      if (!isFirst) return;
      // The visit's own attempt was the first failure.
      failures = 1;
      stopListening();
      getSocket().on('connect', onConnect);
      window.addEventListener('pagehide', onPageHide);
      // During an attempt, its end starts the pause.
      if (!sending) wait();
    },
  };
}
