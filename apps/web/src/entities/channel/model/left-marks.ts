import type { QueryClient } from '@tanstack/react-query';
import { getSessionGeneration, getSocket, isApiError, sessionStore } from '@/shared/api';
import { findChannelUnread } from './unread-cache';

/** The pause before the next attempt: doubled by each failure, up to the longest one. */
const RETRY_MS = 2_000;
const LONGEST_RETRY_MS = 30_000;

/** A refusal stays one: no access, no channel, a bad request. A full queue or a timeout passes. */
export function canRetryMark(error: unknown): boolean {
  return !isApiError(error) || error.status >= 500 || error.status === 408 || error.status === 429;
}

/** A 401 with the session still there is a token refresh that did not get through. */
function canStillArrive(error: unknown): boolean {
  return canRetryMark(error) || (isApiError(error) && error.status === 401);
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
 */
export function createLeftMarks(
  queryClient: QueryClient,
  send: (channelId: string, seq: string) => Promise<unknown>,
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

  /** Sends the kept marks until one fails. */
  const sendAll = async () => {
    for (const [channelId, seq] of [...marks]) {
      if (!isSameSession()) return;
      // Replaced by a further mark, or dropped with its session, while another one was under way.
      if (marks.get(channelId) !== seq) continue;
      if (!isStored(channelId, seq)) {
        try {
          await send(channelId, seq.toString());
        } catch (error) {
          if (canStillArrive(error)) {
            // Last in the next round: a channel that always fails does not hold up the others.
            const kept = marks.get(channelId);
            marks.delete(channelId);
            if (kept !== undefined) marks.set(channelId, kept);
            failures += 1;
            return;
          }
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
    else getSocket().off('connect', onConnect);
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

  return {
    keep: (channelId, seq, error) => {
      if (!canStillArrive(error)) return;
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
      getSocket().off('connect', onConnect).on('connect', onConnect);
      // During an attempt, its end starts the pause.
      if (!sending) wait();
    },
  };
}
