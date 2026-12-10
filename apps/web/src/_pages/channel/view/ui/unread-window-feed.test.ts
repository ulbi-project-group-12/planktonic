import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MessageResponse } from '@app/contracts';
import {
  firstUnreadIndex,
  HIGHLIGHT_MS,
  useJumpHighlight,
  windowFirstItemIndex,
} from './unread-window-feed';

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

describe('windowFirstItemIndex past the channel end (UL-366)', () => {
  it('counts from the newest message when the seq is beyond it, so the index stays positive', () => {
    expect(windowFirstItemIndex([at(1), at(2)], '5000000000')).toBe(
      windowFirstItemIndex([at(1), at(2)], '2'),
    );
    expect(windowFirstItemIndex([at(1), at(2)], '5000000000')).toBeGreaterThan(0);
  });
});

describe('useJumpHighlight (UL-366)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  interface Props {
    seq: string | null;
    ready: boolean;
  }
  const render = (initialProps: Props) =>
    renderHook<string | null, Props>(({ seq, ready }) => useJumpHighlight(seq, ready), {
      initialProps,
    });

  it('highlights the jumped-to seq for a while after its page loaded, then lets it go', () => {
    vi.useFakeTimers();
    const { result, rerender } = render({ seq: '42', ready: false });
    // A slow load does not use up the highlight behind the spinner.
    act(() => {
      vi.advanceTimersByTime(HIGHLIGHT_MS * 2);
    });
    expect(result.current).toBe('42');

    rerender({ seq: '42', ready: true });
    act(() => {
      vi.advanceTimersByTime(HIGHLIGHT_MS - 1);
    });
    expect(result.current).toBe('42');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBeNull();
  });

  it('starts over for another jump, also back to a seq highlighted before', () => {
    vi.useFakeTimers();
    const { result, rerender } = render({ seq: '42', ready: true });
    act(() => {
      vi.advanceTimersByTime(HIGHLIGHT_MS);
    });
    expect(result.current).toBeNull();
    rerender({ seq: '43', ready: true });
    expect(result.current).toBe('43');
    rerender({ seq: '42', ready: true });
    expect(result.current).toBe('42');
    rerender({ seq: null, ready: true });
    expect(result.current).toBeNull();
  });
});
