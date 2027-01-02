// A pull request message is signed by a stand-in (UL-330) and is unread to that person too (UL-1044):
// every part of the open channel has to agree with the server's count.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageResponse } from '@app/contracts';
import { dividerRowKey } from './new-divider';
import { createReadTracker, MARK_READ_DELAY_MS } from './read-tracker';
import { createUnreadAboveCounter, firstUnreadPosition, isCountBehind } from './unread-above';
import { firstUnreadInLoaded, firstUnreadTarget, ownSeqs, uniqueBySeq } from './unread-window';

const ME = '00000000-0000-7000-8000-0000000000a3';
const PEER = '00000000-0000-7000-8000-0000000000a2';
const pullRequest = {
  number: 12,
  title: 'Add the launch checklist',
  url: 'https://github.com/acme/web/pull/12',
  authorLogin: 'octocat',
  state: 'OPEN' as const,
  ciState: null,
  reviewState: null,
  reviewRequested: 0,
};

/** `deleted pull request`: as the server sends one without `pullRequest`, with the mark alone. */
type Kind = 'peer' | 'own' | 'pull request' | 'deleted pull request';

const row = (seq: number, kind: Kind) =>
  ({
    seq: String(seq),
    authorId: kind === 'peer' ? PEER : ME,
    ...(kind === 'pull request' && { pullRequest }),
    ...(kind === 'deleted pull request' && {
      isPullRequest: true,
      deletedAt: '2026-01-01T00:00:00.000Z',
    }),
  }) as MessageResponse;

const dividerSeq = (rows: readonly MessageResponse[], firstUnreadSeq: string) =>
  dividerRowKey(
    rows.map((message) => ({ status: 'confirmed', key: message.seq, message })),
    firstUnreadSeq,
    false,
    ME,
  );

describe('the open channel of a stand-in (UL-1044)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('puts the New line above the first pull request message, past own rows before it', () => {
    const rows = [row(3, 'peer'), row(4, 'own'), row(5, 'pull request'), row(6, 'peer')];
    expect(dividerSeq(rows, '4')).toBe('5');
    expect(firstUnreadInLoaded(rows, '3', ME)).toBe('5');
  });

  it('puts the New line above a deleted pull request message known by its mark (UL-1137)', () => {
    const rows = [row(3, 'peer'), row(4, 'own'), row(5, 'deleted pull request'), row(6, 'own')];
    expect(dividerSeq(rows, '4')).toBe('5');
    expect(firstUnreadInLoaded(rows, '3', ME)).toBe('5');
    expect(ownSeqs(rows, ME)).toEqual(['4', '6']);
    const old = { lastReadSeq: '4', unreadCount: 0 };
    expect(isCountBehind(old, rows, ME)).toBe(true);
    expect(firstUnreadPosition(old, rows, ME)).toBe('5');
  });

  it('takes a position for foreign when one of its copies is a pull request message', () => {
    const copies = [row(4, 'own'), row(4, 'pull request'), row(4, 'own'), row(5, 'own')];
    expect(ownSeqs(copies, ME)).toEqual(['5']);
    expect(uniqueBySeq(copies, ME)[0]).toHaveProperty('pullRequest');
  });

  it('opens the window when the loaded rows miss the first pull request message', () => {
    const rows = [row(8, 'own'), row(9, 'pull request')];
    expect(firstUnreadTarget({ lastReadSeq: '3', unreadCount: 2 }, rows, ME)).toBe('4');
  });

  it('sees that a count of zero is old when a pull request message is loaded above the pointer', () => {
    const rows = [row(4, 'own'), row(5, 'pull request')];
    const old = { lastReadSeq: '3', unreadCount: 0 };
    expect(isCountBehind(old, rows, ME)).toBe(true);
    expect(firstUnreadPosition(old, rows, ME)).toBe('5');
  });

  it('leaves pull request messages below the viewport out of the unread ones above it', () => {
    // Five unread: two of 1..3, which are not loaded, and 4..6.
    const above = createUnreadAboveCounter({
      unread: { lastReadSeq: '0', unreadCount: 5 },
      messages: [row(4, 'peer'), row(5, 'pull request'), row(6, 'pull request')],
      currentUserId: ME,
      liveReachesEnd: true,
    });
    expect(above('5', undefined)).toBe(3);
  });

  it.each(Array.from({ length: 60 }, (_, index) => (index + 1) * 7_919))(
    'agrees with the count of the server in every part, seed %i',
    async (seed) => {
      let state = seed;
      const random = () => (state = (state * 16_807) % 2_147_483_647) / 2_147_483_647;
      const kinds = Array.from({ length: 30 }, (): Kind => {
        const dice = random();
        return dice < 0.15
          ? 'pull request'
          : dice < 0.3
            ? 'deleted pull request'
            : dice < 0.8
              ? 'own'
              : 'peer';
      });
      const rows = kinds.map((kind, index) => row(index + 1, kind));
      const pointer = Math.floor(random() * 30);
      // What the server counts: every position above the pointer that the reader did not write.
      const unreadSeqs = kinds.flatMap((kind, index) =>
        index + 1 > pointer && kind !== 'own' ? [String(index + 1)] : [],
      );
      const unread = { lastReadSeq: String(pointer), unreadCount: unreadSeqs.length };

      expect(firstUnreadInLoaded(rows, unread.lastReadSeq, ME)).toBe(unreadSeqs[0] ?? null);
      expect(firstUnreadPosition(unread, rows, ME)).toBe(unreadSeqs[0] ?? null);
      if (unreadSeqs[0]) expect(dividerSeq(rows, String(pointer + 1))).toBe(unreadSeqs[0]);
      expect(isCountBehind(unread, rows, ME)).toBe(false);
      const above = createUnreadAboveCounter({
        unread,
        messages: rows,
        currentUserId: ME,
        liveReachesEnd: true,
      });
      for (const { seq } of rows) {
        expect(above(seq, undefined)).toBe(
          unreadSeqs.filter((other) => Number(other) < Number(seq)).length,
        );
      }

      const marks: string[] = [];
      const tracker = createReadTracker(
        (seq) => {
          marks.push(seq);
          return Promise.resolve();
        },
        { active: true, readThroughSeq: unread.lastReadSeq },
      );
      for (const seq of ownSeqs(rows, ME)) tracker.noteOwn(seq);
      // Nothing unread is passed without having been on screen.
      const passed = Number(marks.at(-1) ?? pointer);
      expect(unreadSeqs.filter((seq) => Number(seq) <= passed)).toEqual([]);
      for (const seq of unreadSeqs) tracker.update({}, seq, true);
      await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS * 3);
      // And seeing what is unread is enough to read the channel to its end.
      expect(Number(marks.at(-1) ?? pointer)).toBe(30);
      tracker.dispose();
    },
  );
});
