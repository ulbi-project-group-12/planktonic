import { describe, expect, it } from 'vitest';
import type { MessageResponse } from '@app/contracts';
import { ApiError, SessionRefreshError } from '@/shared/api';
import {
  addPendingOutgoing,
  buildFeedRows,
  classifySendError,
  confirmOutgoing,
  dropOutgoingHistory,
  failOutgoing,
  nextOutgoingHistory,
  OfflineError,
  removeOutgoing,
  sendAnnouncement,
  type OutgoingHistory,
  type OutgoingMessage,
} from './outgoing-messages';

const CLIENT_MSG_ID = '0190F5A2-7C1E-7B3A-9F4D-2A6B8C1D0E5F';
const CLIENT_MSG_ID_LOWER = CLIENT_MSG_ID.toLowerCase();
const OTHER_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e60';

function pending(id = CLIENT_MSG_ID, body = 'hi', createdAt = 1): OutgoingMessage {
  return { clientMsgId: id, body, createdAt, status: 'pending' };
}

function confirmed(id: string, clientMsgId: string): MessageResponse {
  return {
    id,
    seq: '1',
    channelId: 'channel',
    authorId: 'author',
    clientMsgId,
    body: 'confirmed',
    createdAt: '2026-12-05T00:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  };
}

describe('addPendingOutgoing', () => {
  it('appends a new pending row', () => {
    const next = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    expect(next).toEqual([pending()]);
  });

  it('is case-insensitive for the clientMsgId', () => {
    const next = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    const retry = addPendingOutgoing(next, CLIENT_MSG_ID_LOWER, 'hi', 2);
    expect(retry).toHaveLength(1);
    expect(retry[0]?.status).toBe('pending');
  });

  it('retries a failed row with the same key, body, time and position', () => {
    const first = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    const errored = failOutgoing(first, CLIENT_MSG_ID, classifySendError(new ApiError(500, {})));
    const other = addPendingOutgoing(errored, OTHER_ID, 'other', 2);
    const retried = addPendingOutgoing(other, CLIENT_MSG_ID, 'hi', 3);

    expect(retried).toHaveLength(2);
    expect(retried[0]).toEqual(pending(CLIENT_MSG_ID, 'hi', 1));
    expect(retried[1]).toEqual(pending(OTHER_ID, 'other', 2));
  });

  it('keeps an existing pending row unchanged', () => {
    const first = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    const second = addPendingOutgoing(first, CLIENT_MSG_ID, 'changed', 2);
    expect(second).toEqual(first);
  });
});

describe('confirmOutgoing', () => {
  it('removes a pending row', () => {
    const next = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    expect(confirmOutgoing(next, CLIENT_MSG_ID)).toHaveLength(0);
  });

  it('removes a failed row', () => {
    const next = failOutgoing(
      addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1),
      CLIENT_MSG_ID,
      classifySendError(new ApiError(500, {})),
    );
    expect(confirmOutgoing(next, CLIENT_MSG_ID)).toHaveLength(0);
  });

  it('is case-insensitive', () => {
    const next = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    expect(confirmOutgoing(next, CLIENT_MSG_ID_LOWER)).toHaveLength(0);
  });

  it('returns the same array when the key is unknown', () => {
    const next = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    expect(confirmOutgoing(next, OTHER_ID)).toBe(next);
  });
});

describe('failOutgoing', () => {
  it('marks a pending row as failed', () => {
    const next = failOutgoing(
      addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1),
      CLIENT_MSG_ID,
      classifySendError(new ApiError(500, {})),
    );
    expect(next[0]?.status).toBe('failed');
    expect(next[0]?.status === 'failed' && next[0].failure.retryable).toBe(true);
  });

  it('ignores a failure for an already confirmed row', () => {
    const next = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    expect(
      failOutgoing(
        confirmOutgoing(next, CLIENT_MSG_ID),
        CLIENT_MSG_ID,
        classifySendError(new ApiError(500, {})),
      ),
    ).toHaveLength(0);
  });
});

describe('removeOutgoing', () => {
  it('removes a pending row', () => {
    const next = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    expect(removeOutgoing(next, CLIENT_MSG_ID)).toHaveLength(0);
  });

  it('removes a failed row', () => {
    const next = failOutgoing(
      addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1),
      CLIENT_MSG_ID,
      classifySendError(new ApiError(500, {})),
    );
    expect(removeOutgoing(next, CLIENT_MSG_ID)).toHaveLength(0);
  });

  it('is case-insensitive', () => {
    const next = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    expect(removeOutgoing(next, CLIENT_MSG_ID_LOWER)).toHaveLength(0);
  });

  it('returns the same array when the key is unknown', () => {
    const next = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    expect(removeOutgoing(next, OTHER_ID)).toBe(next);
  });
});

describe('buildFeedRows', () => {
  function confirmedAt(id: string, clientMsgId: string, createdAt: number): MessageResponse {
    return { ...confirmed(id, clientMsgId), createdAt: new Date(createdAt).toISOString() };
  }

  it('places earlier confirmed rows before later outgoing rows', () => {
    const conf = [confirmedAt('msg-1', OTHER_ID, 1)];
    const outgoing = [pending(CLIENT_MSG_ID, 'hi', 2)];
    const rows = buildFeedRows(conf, outgoing, undefined);
    expect(rows.map((row) => row.key)).toEqual(['msg-1', `unsent:${CLIENT_MSG_ID}`]);
  });

  it('keeps outgoing rows at the newest end even when their local time is earlier than confirmed rows', () => {
    const outgoing = [pending(CLIENT_MSG_ID, 'hi', 1)];
    const conf = [confirmedAt('msg-1', OTHER_ID, 2)];
    const rows = buildFeedRows(conf, outgoing, undefined);
    expect(rows.map((row) => row.key)).toEqual(['msg-1', `unsent:${CLIENT_MSG_ID}`]);
  });

  it('keeps outgoing rows in send order', () => {
    const outgoing = [pending(CLIENT_MSG_ID, 'a', 1), pending(OTHER_ID, 'b', 2)];
    const rows = buildFeedRows([], outgoing, undefined);
    expect(rows.map((row) => (row.status !== 'confirmed' ? row.body : null))).toEqual(['a', 'b']);
  });

  it('drops an outgoing row whose own canonical copy is already confirmed', () => {
    const conf = [{ ...confirmed('msg-1', CLIENT_MSG_ID_LOWER), authorId: 'me' }];
    const outgoing = [pending(CLIENT_MSG_ID, 'hi', 1), pending(OTHER_ID, 'b', 2)];
    const rows = buildFeedRows(conf, outgoing, 'me');
    expect(rows.map((row) => row.key)).toEqual(['msg-1', `unsent:${OTHER_ID}`]);
  });

  it('keeps an outgoing row when only another author used the same key', () => {
    const conf = [{ ...confirmed('msg-1', CLIENT_MSG_ID), authorId: 'someone-else' }];
    const rows = buildFeedRows(conf, [pending(CLIENT_MSG_ID, 'hi', 1)], 'me');
    expect(rows.map((row) => row.key)).toEqual(['msg-1', `unsent:${CLIENT_MSG_ID}`]);
  });

  it('drops a matching outgoing row by key while the current user is still unknown', () => {
    const conf = [confirmed('msg-1', CLIENT_MSG_ID)];
    const rows = buildFeedRows(conf, [pending(CLIENT_MSG_ID, 'hi', 1)], undefined);
    expect(rows.map((row) => row.key)).toEqual(['msg-1']);
  });
});

describe('sendAnnouncement', () => {
  it('announces sending when a pending row appears', () => {
    const prev: OutgoingMessage[] = [];
    const next = addPendingOutgoing(prev, CLIENT_MSG_ID, 'hi', 1);
    expect(sendAnnouncement(prev, next, [])).toEqual({ kind: 'sending' });
  });

  it('announces sent when a row is confirmed', () => {
    const prev = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    const next = confirmOutgoing(prev, CLIENT_MSG_ID);
    expect(sendAnnouncement(prev, next, [confirmed('msg-1', CLIENT_MSG_ID)])).toEqual({
      kind: 'sent',
    });
  });

  it('announces failed when a row errors', () => {
    const prev = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    const failure = classifySendError(new ApiError(500, {}));
    const next = failOutgoing(prev, CLIENT_MSG_ID, failure);
    expect(sendAnnouncement(prev, next, [])).toEqual({ kind: 'failed', failure });
  });

  it('ignores a late failure after confirmation', () => {
    const prev = addPendingOutgoing([], CLIENT_MSG_ID, 'hi', 1);
    const confirmedMessages = [confirmed('msg-1', CLIENT_MSG_ID)];
    const next = confirmOutgoing(prev, CLIENT_MSG_ID);
    // The failure is applied to the already-confirmed state.
    expect(failOutgoing(next, CLIENT_MSG_ID, classifySendError(new ApiError(500, {})))).toBe(next);
    expect(sendAnnouncement(prev, next, confirmedMessages)).toEqual({ kind: 'sent' });
  });
});

describe('a send that shares the key of a scheduled message (UL-1051)', () => {
  const row: OutgoingMessage = {
    ...pending(CLIENT_MSG_ID, 'mine'),
    draft: { text: 'mine', mentions: [] },
  };
  const other = confirmed('m-1', CLIENT_MSG_ID_LOWER);
  const same = { ...other, body: 'mine' };

  it('is hidden only by a message with its text', () => {
    expect(buildFeedRows([other], [row], 'author').map((item) => item.status)).toEqual([
      'confirmed',
      'pending',
    ]);
    expect(buildFeedRows([same], [row], 'author').map((item) => item.status)).toEqual([
      'confirmed',
    ]);
  });

  it('is announced as sent by its key once the server has answered it', () => {
    const history: OutgoingHistory = { prev: [row], missing: new Set() };
    const { next, announcement } = nextOutgoingHistory(
      history,
      [],
      [other],
      new Set([CLIENT_MSG_ID_LOWER]),
    );
    expect(announcement).toEqual({ kind: 'sent' });
    expect(next).toEqual({ prev: [], missing: new Set() });
  });

  it('is not announced as sent when it left the feed for the field', () => {
    const history: OutgoingHistory = { prev: [row], missing: new Set() };
    expect(nextOutgoingHistory(history, [], [other]).announcement).toBeNull();
    expect(nextOutgoingHistory(history, [], [same]).announcement).toEqual({ kind: 'sent' });
  });
});

describe('nextOutgoingHistory', () => {
  function history(prev: OutgoingMessage[] = [], missing: string[] = []): OutgoingHistory {
    return { prev, missing: new Set(missing) };
  }

  it('keeps a missing row across intermediate renders and announces sent when canonical appears', () => {
    const row = pending();
    const first = nextOutgoingHistory(history([row]), [], []);
    expect(first.next.prev).toHaveLength(1);
    expect(first.next.missing.has(CLIENT_MSG_ID_LOWER)).toBe(true);
    expect(first.announcement).toBeNull();

    const second = nextOutgoingHistory(first.next, [], []);
    expect(second.next.prev).toHaveLength(1);
    expect(second.announcement).toBeNull();

    const third = nextOutgoingHistory(second.next, [], [confirmed('msg-1', CLIENT_MSG_ID)]);
    expect(third.next.prev).toHaveLength(0);
    expect(third.next.missing.has(CLIENT_MSG_ID_LOWER)).toBe(false);
    expect(third.announcement).toEqual({ kind: 'sent' });
  });

  it('does not announce sent for a row explicitly dropped before canonical appears', () => {
    const row = pending();
    const first = nextOutgoingHistory(history([row]), [], []);
    const dropped = dropOutgoingHistory(first.next, CLIENT_MSG_ID);
    const canonicalArrives = nextOutgoingHistory(dropped, [], [confirmed('msg-1', CLIENT_MSG_ID)]);
    expect(canonicalArrives.next.prev).toHaveLength(0);
    expect(canonicalArrives.announcement).toBeNull();
  });
});

describe('classifySendError', () => {
  it('knows that a send stopped by a failed session refresh was not stored', () => {
    expect(classifySendError(new SessionRefreshError())).toEqual({
      retryable: true,
      reason: 'unavailable',
    });
  });

  it('treats an OfflineError as retryable offline with a certain outcome', () => {
    const failure = classifySendError(new OfflineError());
    expect(failure).toEqual({ retryable: true, reason: 'offline' });
  });

  it('treats a TypeError as retryable network with an unknown outcome', () => {
    const failure = classifySendError(new TypeError('Failed to fetch'));
    expect(failure).toEqual({ retryable: true, reason: 'network', outcomeUnknown: true });
  });

  it('treats a TimeoutError as retryable timeout', () => {
    const failure = classifySendError(new DOMException('timeout', 'TimeoutError'));
    expect(failure).toEqual({ retryable: true, reason: 'timeout', outcomeUnknown: true });
  });

  it('treats an AbortError as retryable timeout', () => {
    const failure = classifySendError(new DOMException('aborted', 'AbortError'));
    expect(failure).toEqual({ retryable: true, reason: 'timeout', outcomeUnknown: true });
  });

  it.each([500, 502, 503, 504])('treats %i as retryable unavailable', (status) => {
    const failure = classifySendError(new ApiError(status, {}));
    expect(failure.retryable).toBe(true);
    expect(failure.reason).toBe('unavailable');
    expect(failure.status).toBe(status);
    // A proxy may answer 5xx after the API stored the message.
    expect(failure.outcomeUnknown).toBe(true);
  });

  it('treats 408 as retryable unavailable', () => {
    const failure = classifySendError(new ApiError(408, {}));
    expect(failure.retryable).toBe(true);
    expect(failure.reason).toBe('unavailable');
    expect(failure.outcomeUnknown).toBeUndefined();
  });

  it('a 429 leaves the message failed with reason rate_limited and the wait from the body', () => {
    const failure = classifySendError(
      new ApiError(429, { code: 'request.rate_limited', retryAfterMs: 4_000 }),
    );
    expect(failure).toMatchObject({ retryable: true, reason: 'rate_limited', status: 429 });
    expect(failure.wait?.ms).toBe(4_000);
    // Refused before it was stored: the row may be deleted.
    expect(failure.outcomeUnknown).toBeUndefined();
  });

  it('treats 403 send_forbidden as final rejected with code', () => {
    const failure = classifySendError(
      new ApiError(403, { code: 'message.send_forbidden', message: 'Forbidden' }),
    );
    expect(failure.retryable).toBe(false);
    expect(failure.reason).toBe('rejected');
    expect(failure.status).toBe(403);
    expect(failure.code).toBe('message.send_forbidden');
    expect(failure.outcomeUnknown).toBeUndefined();
  });

  it('treats 409 as keyReused', () => {
    const failure = classifySendError(new ApiError(409, { code: 'message.client_msg_id_reused' }));
    expect(failure.retryable).toBe(false);
    expect(failure.reason).toBe('keyReused');
  });

  it('treats 404 as notFound', () => {
    const failure = classifySendError(new ApiError(404, {}));
    expect(failure.retryable).toBe(false);
    expect(failure.reason).toBe('notFound');
  });

  it('treats 413 as tooLarge', () => {
    const failure = classifySendError(new ApiError(413, {}));
    expect(failure.retryable).toBe(false);
    expect(failure.reason).toBe('tooLarge');
  });

  it('treats unknown errors as retryable', () => {
    const failure = classifySendError(new Error('boom'));
    expect(failure).toEqual({ retryable: true, reason: 'unknown', outcomeUnknown: true });
  });
});
