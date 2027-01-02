import type { MessageResponse } from '@app/contracts';
import { ApiError, NetworkError, rateLimitWaitMs, SessionRefreshError } from '@/shared/api';
import { type RateLimitWait, remainingWaitMs, startRateLimitWait } from '@/shared/lib';
import type { MentionPick } from './mention-input';

/** Why a send did not go through, as shown on its row. */
export type OutgoingFailureReason =
  | 'unknown'
  /** The page was closed or reloaded while the send was in flight (UL-194). */
  | 'interrupted'
  | 'offline'
  | 'network'
  | 'timeout'
  | 'unavailable'
  | 'rate_limited'
  | 'notFound'
  | 'keyReused'
  | 'tooLarge'
  | 'rejected'
  | 'invalidResponse';

/** Serializable failure information stored on a failed outgoing row. */
export interface OutgoingMessageFailure {
  readonly retryable: boolean;
  readonly reason: OutgoingFailureReason;
  readonly status?: number;
  readonly code?: string;
  /** Params for the localized error code. */
  readonly params?: Record<string, unknown>;
  /** The API's English fallback message. */
  readonly message?: string;
  /**
   * `true` when the request may have reached the server (a lost answer, a timeout): the message
   * may be stored and broadcast, so the row can only be hidden, not deleted. Absent when the send
   * certainly did not go through (offline before the request, a 4xx rejection).
   */
  readonly outcomeUnknown?: boolean;
  /**
   * For `rate_limited`: until when Retry is off. Not kept over a reload: a row read back from the
   * storage may be retried at once.
   */
  readonly wait?: RateLimitWait;
}

/** What the author had in the field, mentions as `@Name`. */
export interface UnsentDraft {
  readonly text: string;
  readonly mentions: readonly MentionPick[];
}

/** One message this client sent that the server has not confirmed yet. */
export type OutgoingMessage =
  | {
      readonly clientMsgId: string;
      readonly body: string;
      /** Files sent with the message (UL-263); a retry resends them under the same key. */
      readonly attachmentIds?: readonly string[];
      readonly createdAt: number;
      readonly status: 'pending';
      /**
       * An earlier attempt of this logical send ended with an unknown outcome: the server may
       * already hold the message, so a later failure must not make the row deletable again.
       */
      readonly uncertain?: boolean;
      /**
       * Only on a send that took the key of a scheduling whose answer was lost (UL-1039). That key may
       * have gone out with another text: the scheduled message changed in another tab (UL-1051). So
       * the key alone does not confirm this send, and its text may have to go back to the field.
       */
      readonly draft?: UnsentDraft;
    }
  | {
      readonly clientMsgId: string;
      readonly body: string;
      readonly attachmentIds?: readonly string[];
      readonly createdAt: number;
      readonly status: 'failed';
      readonly failure: OutgoingMessageFailure;
      readonly uncertain?: boolean;
      readonly draft?: UnsentDraft;
    };

/** The match key for a `clientMsgId`. The server stores it lower-cased (UL-126). */
export function keyOf(clientMsgId: string): string {
  return clientMsgId.toLowerCase();
}

function findIndex(outgoing: readonly OutgoingMessage[], clientMsgId: string): number {
  return outgoing.findIndex((row) => keyOf(row.clientMsgId) === keyOf(clientMsgId));
}

/**
 * Adds or updates a pending row. A new send appends; a retry keeps the original key, body, created
 * time and position.
 */
export function addPendingOutgoing(
  outgoing: readonly OutgoingMessage[],
  clientMsgId: string,
  body: string,
  createdAt = Date.now(),
): readonly OutgoingMessage[] {
  const index = findIndex(outgoing, clientMsgId);
  if (index === -1) {
    return [...outgoing, { clientMsgId, body, createdAt, status: 'pending' }];
  }
  const row = outgoing[index];
  if (!row || row.status === 'pending') return outgoing;
  const retried: OutgoingMessage = {
    clientMsgId: row.clientMsgId,
    body: row.body,
    createdAt: row.createdAt,
    status: 'pending',
  };
  return [...outgoing.slice(0, index), retried, ...outgoing.slice(index + 1)];
}

/** Removes the outgoing row for a confirmed `clientMsgId`. */
export function confirmOutgoing(
  outgoing: readonly OutgoingMessage[],
  clientMsgId: string,
): readonly OutgoingMessage[] {
  const index = findIndex(outgoing, clientMsgId);
  if (index === -1) return outgoing;
  return [...outgoing.slice(0, index), ...outgoing.slice(index + 1)];
}

/** Removes the outgoing row for a `clientMsgId`, for example when the user dismisses a failed send. */
export function removeOutgoing(
  outgoing: readonly OutgoingMessage[],
  clientMsgId: string,
): readonly OutgoingMessage[] {
  const index = findIndex(outgoing, clientMsgId);
  if (index === -1) return outgoing;
  return [...outgoing.slice(0, index), ...outgoing.slice(index + 1)];
}

/**
 * Marks an outgoing row as failed. If the row is already gone (confirmed by ACK, event or
 * history), the failure is ignored.
 */
export function failOutgoing(
  outgoing: readonly OutgoingMessage[],
  clientMsgId: string,
  failure: OutgoingMessageFailure,
): readonly OutgoingMessage[] {
  const index = findIndex(outgoing, clientMsgId);
  if (index === -1) return outgoing;
  const row = outgoing[index];
  if (!row) return outgoing;
  const failed: OutgoingMessage = {
    clientMsgId: row.clientMsgId,
    body: row.body,
    createdAt: row.createdAt,
    status: 'failed',
    failure,
  };
  return [...outgoing.slice(0, index), failed, ...outgoing.slice(index + 1)];
}

/**
 * Whether the user's own `message` with the key of `row` is that very send. Where a scheduled message
 * may have used the key, only the same text tells (UL-1051): another one may be the scheduled text or
 * a later edit of this one, and the answer to the send says which.
 */
export function isMessageOf(
  message: Pick<MessageResponse, 'clientMsgId' | 'body'>,
  row: OutgoingMessage,
): boolean {
  return (
    keyOf(message.clientMsgId) === keyOf(row.clientMsgId) &&
    (row.draft === undefined || message.body === row.body)
  );
}

/**
 * Confirmed messages merged with local outgoing rows. Outgoing rows are appended after the loaded
 * confirmed messages so a new optimistic send always lands at the newest end of the feed,
 * independent of client/server clock skew. Retries keep the original position; confirmation removes
 * the outgoing row and lets the canonical message take its natural `seq` position.
 */
/** What the merge needs of a confirmed message: a channel message or a thread reply (UL-243). */
type ConfirmedMessage = Pick<MessageResponse, 'id' | 'clientMsgId' | 'authorId' | 'body'>;

export type FeedRow<M extends ConfirmedMessage = MessageResponse> =
  | { readonly status: 'confirmed'; readonly key: string; readonly message: M }
  | ({ readonly status: 'pending' | 'failed'; readonly key: string } & OutgoingMessage);

export function buildFeedRows<M extends ConfirmedMessage = MessageResponse>(
  confirmed: readonly M[],
  outgoing: readonly OutgoingMessage[],
  currentUserId: string | undefined,
): readonly FeedRow<M>[] {
  const confirmedRows: FeedRow<M>[] = confirmed.map((message) => ({
    status: 'confirmed',
    key: message.id,
    message,
  }));
  // Defensive, independent of the store cleanup: an outgoing row whose canonical copy is already
  // in the feed is never shown next to it, not even for the frame before the cleanup effect runs
  // (or while the current user is still unknown and the cleanup waits). With a known user only
  // their own messages count, so a foreign message reusing the key does not hide the row.
  const own = new Map(
    confirmed
      .filter((message) => currentUserId === undefined || message.authorId === currentUserId)
      .map((message) => [keyOf(message.clientMsgId), message]),
  );
  const outgoingRows: FeedRow<M>[] = outgoing
    .filter((row) => {
      const message = own.get(keyOf(row.clientMsgId));
      return message === undefined || !isMessageOf(message, row);
    })
    .map((row) => ({ ...row, key: `unsent:${row.clientMsgId}` }));
  return [...confirmedRows, ...outgoingRows];
}

/** What the "Send status" live region should announce. */
export type SendAnnouncement =
  | { readonly kind: 'sending' }
  | { readonly kind: 'sent' }
  | { readonly kind: 'failed'; readonly failure: OutgoingMessageFailure }
  /** The wait of a rate limit is over. */
  | { readonly kind: 'ready' };

/**
 * Whether `next` would only say again that sends are refused for now: in a burst only the first
 * refusal is read out. A send started in between is announced, and so is its refusal.
 */
export function isRepeatedRefusal(
  current: SendAnnouncement | null,
  next: SendAnnouncement,
): boolean {
  return (
    current?.kind === 'failed' &&
    next.kind === 'failed' &&
    next.failure.wait !== undefined &&
    current.failure.wait !== undefined &&
    remainingWaitMs(current.failure.wait) > 0
  );
}

const NONE_ANSWERED: ReadonlySet<string> = new Set();

/** `isMessageOf` for a row of the past: one the server has answered since is known by its key. */
function isSettledBy(
  message: MessageResponse,
  row: OutgoingMessage,
  answered: ReadonlySet<string>,
): boolean {
  const key = keyOf(row.clientMsgId);
  return isMessageOf(message, row) || (answered.has(key) && keyOf(message.clientMsgId) === key);
}

/**
 * Derives a screen-reader announcement from the outgoing list change. A failure that arrived after
 * the row was confirmed is never announced; a failed row later confirmed is announced as sent.
 * `answered`: keys the server has answered with their message, whatever text it has by now.
 */
export function sendAnnouncement(
  prev: readonly OutgoingMessage[],
  next: readonly OutgoingMessage[],
  confirmed: readonly MessageResponse[],
  answered: ReadonlySet<string> = NONE_ANSWERED,
): SendAnnouncement | null {
  if (prev === next) return null;
  let said: SendAnnouncement | null = null;
  const before = new Map(prev.map((row) => [keyOf(row.clientMsgId), row]));
  const after = new Set(next.map((row) => keyOf(row.clientMsgId)));

  for (const row of prev) {
    const key = keyOf(row.clientMsgId);
    if (!after.has(key) && confirmed.some((message) => isSettledBy(message, row, answered))) {
      said = { kind: 'sent' };
    }
  }

  for (const row of next) {
    const old = before.get(keyOf(row.clientMsgId));
    if (old?.status === row.status && (row.status !== 'failed' || old === row)) continue;
    const news: SendAnnouncement =
      row.status === 'pending' ? { kind: 'sending' } : { kind: 'failed', failure: row.failure };
    // Several refusals in one render are a burst too.
    if (!isRepeatedRefusal(said, news)) said = news;
  }

  return said;
}

/** Tracked outgoing rows used to derive screen-reader announcements. */
export interface OutgoingHistory {
  readonly prev: readonly OutgoingMessage[];
  /** Keys that disappeared from `pendingSends` and are kept in `prev` until canonical or deletion. */
  readonly missing: ReadonlySet<string>;
}

/**
 * Builds the next outgoing history from the current one, the current pending rows and the confirmed
 * messages. A row that disappears from `pendingSends` is kept in the history across arbitrary
 * intermediate renders until its canonical copy appears or it is explicitly dropped.
 */
export function nextOutgoingHistory(
  history: OutgoingHistory,
  pendingSends: readonly OutgoingMessage[],
  confirmed: readonly MessageResponse[],
  answered: ReadonlySet<string> = NONE_ANSWERED,
): { readonly next: OutgoingHistory; readonly announcement: SendAnnouncement | null } {
  const confirmedByKey = new Map(confirmed.map((message) => [keyOf(message.clientMsgId), message]));
  const pendingKeys = new Set(pendingSends.map((row) => keyOf(row.clientMsgId)));
  const nextRows: OutgoingMessage[] = [...pendingSends];
  const nextMissing = new Set<string>();

  for (const row of history.prev) {
    const key = keyOf(row.clientMsgId);
    const message = confirmedByKey.get(key);
    if (message !== undefined && isSettledBy(message, row, answered)) continue;
    if (pendingKeys.has(key)) continue;
    nextRows.push(row);
    nextMissing.add(key);
  }

  const announcement = sendAnnouncement(history.prev, nextRows, confirmed, answered);
  return { next: { prev: nextRows, missing: nextMissing }, announcement };
}

/** Removes one clientMsgId from the outgoing history, for example after the user cancels/deletes it. */
export function dropOutgoingHistory(
  history: OutgoingHistory,
  clientMsgId: string,
): OutgoingHistory {
  const key = keyOf(clientMsgId);
  if (!history.missing.has(key) && !history.prev.some((row) => keyOf(row.clientMsgId) === key)) {
    return history;
  }
  return {
    prev: history.prev.filter((row) => keyOf(row.clientMsgId) !== key),
    missing: new Set([...history.missing].filter((k) => k !== key)),
  };
}

function rejectedReason(status: number | undefined): OutgoingFailureReason {
  switch (status) {
    case 404:
      return 'notFound';
    case 409:
      return 'keyReused';
    case 413:
      return 'tooLarge';
    default:
      return 'rejected';
  }
}

function apiFailure(error: ApiError): OutgoingMessageFailure {
  const { status, body } = error;
  const waitMs = rateLimitWaitMs(error);
  if (waitMs !== null) {
    // Refused before it was stored.
    const wait = startRateLimitWait(waitMs);
    return { retryable: true, reason: 'rate_limited', status, wait };
  }
  if (status >= 500 || status === 408) {
    // A 5xx may come from a proxy after the API already stored the message; a 408 was refused.
    return status >= 500
      ? { retryable: true, reason: 'unavailable', status, outcomeUnknown: true }
      : { retryable: true, reason: 'unavailable', status };
  }
  if (status >= 400) {
    const coded =
      typeof body === 'object' && body !== null
        ? (body as { code?: string; params?: Record<string, unknown>; message?: string })
        : {};
    return {
      retryable: false,
      reason: rejectedReason(status),
      status,
      code: coded.code,
      params: coded.params,
      message: coded.message,
    };
  }
  return { retryable: true, reason: 'invalidResponse', status, outcomeUnknown: true };
}

/** Thrown before a request is made when the browser reports it is offline. */
export class OfflineError extends NetworkError {
  override name = 'OfflineError';
  constructor() {
    super('offline');
  }
}

/**
 * Classifies a send error into a retryable/final failure. Server text never reaches the user: the
 * reason is a fixed key and the optional API code is used for localization.
 */
export function classifySendError(error: unknown): OutgoingMessageFailure {
  if (error instanceof OfflineError) return { retryable: true, reason: 'offline' };
  // Not sent for sure: the api refused the old token before it read the message.
  if (error instanceof SessionRefreshError) return { retryable: true, reason: 'unavailable' };
  if (error instanceof ApiError) return apiFailure(error);
  if (error instanceof TypeError)
    return { retryable: true, reason: 'network', outcomeUnknown: true };
  if (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  ) {
    return { retryable: true, reason: 'timeout', outcomeUnknown: true };
  }
  return { retryable: true, reason: 'unknown', outcomeUnknown: true };
}
