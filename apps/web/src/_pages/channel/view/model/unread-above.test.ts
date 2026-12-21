import { describe, expect, it } from 'vitest';
import type { MessageResponse } from '@app/contracts';
import { createUnreadAboveCounter, firstUnreadPosition, isCountBehind } from './unread-above';

const FOREIGN = '00000000-0000-7000-8000-0000000000a2';
const ME = '00000000-0000-7000-8000-0000000000a3';

function msg(seq: number, authorId = FOREIGN): Pick<MessageResponse, 'seq' | 'authorId'> {
  return { seq: String(seq), authorId };
}

function countUnreadAbove({
  firstVisibleSeq,
  readThroughSeq,
  ...input
}: Parameters<typeof createUnreadAboveCounter>[0] & {
  firstVisibleSeq: string | undefined;
  readThroughSeq?: string;
}): number {
  return createUnreadAboveCounter(input)(firstVisibleSeq, readThroughSeq);
}

describe('createUnreadAboveCounter (UL-788)', () => {
  it('subtracts foreign unread messages at and after the viewport when coverage is complete', () => {
    // Ten foreign unread positions start at 11. The viewport is at 16, so 11..15 are above it.
    const messages = Array.from({ length: 20 }, (_, index) => msg(index + 1));
    expect(
      countUnreadAbove({
        unread: { lastReadSeq: '10', unreadCount: 10 },
        firstVisibleSeq: '16',
        messages,
        currentUserId: ME,
        liveReachesEnd: true,
      }),
    ).toBe(5);
  });

  it('counts what is not loaded above as unread when the total lags behind the feed', () => {
    // The feed recovered 11..60 itself; the list still says 10. Of 11..55, number 20 is own, and
    // 1..10 are not loaded.
    const messages = Array.from({ length: 50 }, (_, index) =>
      msg(index + 11, index + 11 === 20 ? ME : FOREIGN),
    );
    expect(
      countUnreadAbove({
        unread: { lastReadSeq: '0', unreadCount: 10 },
        firstVisibleSeq: '56',
        messages,
        currentUserId: ME,
        liveReachesEnd: true,
      }),
    ).toBe(54);
  });

  it('does not count own messages in the spatial subtraction', () => {
    // The two foreign unread positions are 11 and 13; own 12 between them is never one of them.
    const messages = [msg(10), msg(11), msg(12, ME), msg(13), msg(14, ME)];
    expect(
      countUnreadAbove({
        unread: { lastReadSeq: '10', unreadCount: 2 },
        firstVisibleSeq: '12',
        messages,
        currentUserId: ME,
        liveReachesEnd: true,
      }),
    ).toBe(1);
  });

  it('is zero at or before the read pointer', () => {
    expect(
      countUnreadAbove({
        unread: { lastReadSeq: '10', unreadCount: 2 },
        firstVisibleSeq: '10',
        messages: [msg(10), msg(11)],
        currentUserId: ME,
        liveReachesEnd: true,
      }),
    ).toBe(0);
  });

  it('keeps the exact channel total conservatively when a jump crosses unloaded pages', () => {
    // Rows 20 and 21 are missing: positions there may be foreign unread messages either above
    // or below the viewport, and the aggregate server count cannot distribute them.
    const messages = [msg(10), msg(11), msg(19), msg(22), msg(23)];
    expect(
      countUnreadAbove({
        unread: { lastReadSeq: '10', unreadCount: 7 },
        firstVisibleSeq: '19',
        messages,
        currentUserId: ME,
        liveReachesEnd: true,
      }),
    ).toBe(7);
  });

  it('is zero at the first unread even when pages after it are not loaded', () => {
    // Nothing can lie above the first unread row itself. The gap after row 2 must not turn that
    // ordering fact back into the conservative channel total.
    const messages = [msg(1), msg(2), msg(50), msg(51)];
    expect(
      countUnreadAbove({
        unread: { lastReadSeq: '0', unreadCount: 20 },
        firstVisibleSeq: '1',
        messages,
        currentUserId: ME,
        liveReachesEnd: true,
      }),
    ).toBe(0);
  });

  it('is zero before a later first unread proven over leading own rows', () => {
    // Positions 11 and 12 are the reader's own, so the first foreign unread is 13. A viewport at
    // 12 still has no unread row above it even though the rows after 14 are not contiguously loaded.
    const messages = [msg(10), msg(11, ME), msg(12, ME), msg(13), msg(14), msg(30)];
    expect(
      countUnreadAbove({
        unread: { lastReadSeq: '10', unreadCount: 2 },
        firstVisibleSeq: '12',
        messages,
        currentUserId: ME,
        liveReachesEnd: true,
      }),
    ).toBe(0);
  });

  it('does not show messages just read as skipped while the server has not confirmed them', () => {
    const input = {
      unread: { lastReadSeq: '10', unreadCount: 10 },
      messages: Array.from({ length: 20 }, (_, index) => msg(index + 1)),
      currentUserId: ME,
      liveReachesEnd: true,
    };
    expect(countUnreadAbove({ ...input, firstVisibleSeq: '14', readThroughSeq: '13' })).toBe(0);
    // 14 and 15 went by without a second on screen: only they are skipped.
    expect(countUnreadAbove({ ...input, firstVisibleSeq: '16', readThroughSeq: '13' })).toBe(2);
  });

  it('counts the loaded rows above exactly although the pages below are not loaded', () => {
    // The window 75..124 of a channel read through 100 with 200 unread; 102 is own.
    const messages = Array.from({ length: 50 }, (_, index) =>
      msg(index + 75, index + 75 === 102 ? ME : FOREIGN),
    );
    const input = {
      unread: { lastReadSeq: '100', unreadCount: 200 },
      messages,
      currentUserId: ME,
      liveReachesEnd: false,
    };
    expect(countUnreadAbove({ ...input, firstVisibleSeq: '104' })).toBe(2);
    // One position above is not loaded: at most it and 101 are unread, not all 200.
    const holed = messages.filter(({ seq }) => seq !== '103');
    expect(countUnreadAbove({ ...input, messages: holed, firstVisibleSeq: '104' })).toBe(2);
  });

  it('does not count what this visit has read already when rows above are not loaded', () => {
    // 11..13 were read here, 14..16 are not loaded: one of them is own. 17 and 18 are on screen.
    expect(
      countUnreadAbove({
        unread: { lastReadSeq: '10', unreadCount: 7 },
        firstVisibleSeq: '17',
        readThroughSeq: '13',
        messages: [msg(11), msg(12), msg(13), msg(17), msg(18)],
        currentUserId: ME,
        liveReachesEnd: true,
      }),
    ).toBe(2);
  });

  it('does not hide the bar for what this visit has read when the total may be old', () => {
    // The total knows 11..13 only; 14..16 came later and are not loaded.
    expect(
      countUnreadAbove({
        unread: { lastReadSeq: '10', unreadCount: 3 },
        firstVisibleSeq: '17',
        readThroughSeq: '13',
        messages: [msg(11), msg(12), msg(13), msg(17, ME)],
        currentUserId: ME,
        liveReachesEnd: true,
      }),
    ).toBe(1);
  });

  it('counts loaded messages above although the list still says that nothing is unread', () => {
    const input = {
      unread: { lastReadSeq: '10', unreadCount: 0 },
      messages: [msg(10), msg(11), msg(12, ME), msg(13), msg(14)],
      currentUserId: ME,
      liveReachesEnd: true,
    };
    expect(countUnreadAbove({ ...input, firstVisibleSeq: '14' })).toBe(2);
    expect(countUnreadAbove({ ...input, firstVisibleSeq: '11' })).toBe(0);
  });

  it('is never more than the positions above that can be unread', () => {
    // 11..13 were read in this visit, 14 is not loaded, and the total still counts 11..15.
    expect(
      countUnreadAbove({
        unread: { lastReadSeq: '10', unreadCount: 5 },
        firstVisibleSeq: '15',
        readThroughSeq: '13',
        messages: [msg(15)],
        currentUserId: ME,
        liveReachesEnd: true,
      }),
    ).toBe(1);
  });

  it('does not subtract rows while authorship is unknown or the live end is evicted', () => {
    const input = {
      unread: { lastReadSeq: '10', unreadCount: 4 },
      firstVisibleSeq: '20',
      messages: [msg(10), msg(11), msg(20), msg(21)],
      liveReachesEnd: true,
    };
    expect(countUnreadAbove({ ...input, currentUserId: undefined })).toBe(4);
    expect(countUnreadAbove({ ...input, currentUserId: ME, liveReachesEnd: false })).toBe(4);
  });
});

describe('firstUnreadPosition', () => {
  it('uses the first foreign row proven by contiguous loaded rows, skipping leading own rows', () => {
    const messages = [msg(10), msg(11, ME), msg(12, ME), msg(13)];
    expect(firstUnreadPosition({ lastReadSeq: '10', unreadCount: 1 }, messages, ME)).toBe('13');
  });

  it('falls back to the server-invariant position above the pointer when rows are not loaded', () => {
    expect(firstUnreadPosition({ lastReadSeq: '10', unreadCount: 1 }, [msg(20)], ME)).toBe('11');
  });

  it('is null when nothing is unread', () => {
    const unread = { lastReadSeq: '10', unreadCount: 0 };
    expect(firstUnreadPosition(unread, [], ME)).toBeNull();
    expect(firstUnreadPosition(unread, [msg(10), msg(11, ME)], ME)).toBeNull();
  });

  it('is there when a loaded message proves that a count of zero is old', () => {
    const unread = { lastReadSeq: '10', unreadCount: 0 };
    expect(firstUnreadPosition(unread, [msg(11, ME), msg(12)], ME)).toBe('12');
    expect(firstUnreadPosition(unread, [msg(15)], ME)).toBe('11');
  });
});

describe('isCountBehind (UL-796)', () => {
  const unread = { lastReadSeq: '10', unreadCount: 2 };
  it('is false while the count explains the loaded rows', () => {
    expect(isCountBehind(unread, [msg(10), msg(11), msg(12, ME), msg(13)], ME)).toBe(false);
    expect(isCountBehind(unread, [msg(9)], ME)).toBe(false);
    expect(isCountBehind(unread, [msg(20)], undefined)).toBe(false);
    expect(isCountBehind(undefined, [msg(20)], ME)).toBe(false);
  });

  it('is true once they reach further, also behind a page that is not loaded', () => {
    expect(isCountBehind(unread, [msg(11), msg(12), msg(13)], ME)).toBe(true);
    expect(isCountBehind(unread, [msg(14)], ME)).toBe(true);
  });
});
