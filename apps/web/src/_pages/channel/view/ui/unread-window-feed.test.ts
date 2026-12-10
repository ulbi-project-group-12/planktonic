import { describe, expect, it } from 'vitest';
import type { MessageResponse } from '@app/contracts';
import { firstUnreadIndex, windowFirstItemIndex } from './unread-window-feed';

const at = (seq: number) => ({ seq: String(seq) }) as MessageResponse;

describe('firstUnreadIndex', () => {
  it('points at the first message at or after the unread seq', () => {
    expect(firstUnreadIndex([at(5), at(6), at(7)], '6')).toBe(1);
    // The first unread message was deleted for good: the next one opens the window.
    expect(firstUnreadIndex([at(5), at(7)], '6')).toBe(1);
  });

  it('falls back to the newest message when the seq is past the window', () => {
    expect(firstUnreadIndex([at(5), at(6)], '99')).toBe(1);
    expect(firstUnreadIndex([], '1')).toBe(0);
  });
});

describe('windowFirstItemIndex', () => {
  it('moves back by exactly the rows a page prepends and forward by the rows dropped', () => {
    const opened = windowFirstItemIndex([at(175), at(176)], '200');
    expect(windowFirstItemIndex([at(125), at(126)], '200')).toBe(opened - 50);
    expect(windowFirstItemIndex([at(225)], '200')).toBe(opened + 50);
  });

  it('stays positive for a window opened deep in a long channel', () => {
    expect(windowFirstItemIndex([at(1)], '9000000')).toBeGreaterThan(0);
  });
});
