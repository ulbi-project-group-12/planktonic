import { act, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, getSocket, SessionRefreshError } from '@/shared/api';
import { MARK_READ_DELAY_MS, MARK_RETRY_MS } from './read-tracker';
import { useMarkRead } from './use-mark-read';

const send = vi.fn<(channelId: string, seq: string) => Promise<void>>(() => Promise.resolve());
const keepLeftMark = vi.fn();
vi.mock('@/entities/channel', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSendChannelRead: () => send,
  useKeepLeftMark: () => keepLeftMark,
}));

const session = vi.hoisted(() => ({ generation: 1 }));
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSessionGeneration: () => session.generation,
}));

const CHANNEL_ID = '019a8f00-0000-7000-8000-0000000000c1';

/** A stand-in for the browser's observer: the test decides what is on screen. */
class FakeIntersectionObserver {
  static current: FakeIntersectionObserver | undefined;
  readonly observed = new Set<Element>();
  readonly callback: IntersectionObserverCallback;
  readonly options: IntersectionObserverInit;
  constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit) {
    this.callback = callback;
    this.options = options;
    FakeIntersectionObserver.current = this;
  }
  observe(element: Element) {
    this.observed.add(element);
  }
  unobserve(element: Element) {
    this.observed.delete(element);
  }
  disconnect() {
    this.observed.clear();
  }
  /** Reports `element` as `share` visible (0 = off screen). */
  report(element: Element, share: number) {
    const entry = {
      target: element,
      isIntersecting: share > 0,
      intersectionRatio: share,
      intersectionRect: { height: share * 40 },
      rootBounds: { height: 400 },
    } as unknown as IntersectionObserverEntry;
    this.callback([entry], this as unknown as IntersectionObserver);
  }
}

let visibility: DocumentVisibilityState = 'visible';
let focused = true;

function Feed({
  scroller,
  readThroughSeq = '0',
  ownSeqs = [],
  channelId = CHANNEL_ID,
}: {
  channelId?: string;
  scroller: HTMLElement | null;
  readThroughSeq?: string | null;
  ownSeqs?: readonly string[];
}) {
  useMarkRead(channelId, scroller, readThroughSeq ?? undefined, ownSeqs);
  return null;
}

function scrollerWithRows(...seqs: string[]) {
  const scroller = document.createElement('div');
  for (const seq of seqs) {
    const row = document.createElement('div');
    row.dataset.messageSeq = seq;
    scroller.append(row);
  }
  document.body.append(scroller);
  return scroller;
}

function row(scroller: HTMLElement, seq: string): Element {
  return scroller.querySelector(`[data-message-seq="${seq}"]`)!;
}

function setActivity(next: { visible?: boolean; focused?: boolean }) {
  if (next.visible !== undefined) visibility = next.visible ? 'visible' : 'hidden';
  if (next.focused !== undefined) focused = next.focused;
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event(next.focused === false ? 'blur' : 'focus'));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  visibility = 'visible';
  focused = true;
  send.mockClear();
  keepLeftMark.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('useMarkRead (UL-231)', () => {
  it('marks what has been on screen for a second in a visible, focused tab', () => {
    const scroller = scrollerWithRows('1', '2', '3');
    render(<Feed scroller={scroller} />);
    const observer = FakeIntersectionObserver.current!;
    expect(observer.options.root).toBe(scroller);
    expect(observer.observed.size).toBe(3);

    act(() => {
      observer.report(row(scroller, '1'), 1);
      observer.report(row(scroller, '2'), 1);
      // Only a sliver of the newest row is visible: not read yet.
      observer.report(row(scroller, '3'), 0.1);
    });
    expect(send).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send.mock.calls).toEqual([[CHANNEL_ID, '2']]);
  });

  it('reads nothing in a hidden tab until it is visible again', () => {
    visibility = 'hidden';
    const scroller = scrollerWithRows('4');
    render(<Feed scroller={scroller} readThroughSeq="3" />);
    act(() => {
      FakeIntersectionObserver.current!.report(row(scroller, '4'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
    });
    expect(send).not.toHaveBeenCalled();

    act(() => {
      setActivity({ visible: true });
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send.mock.calls).toEqual([[CHANNEL_ID, '4']]);
  });

  it('reads nothing in a visible tab whose window has no focus', () => {
    focused = false;
    const scroller = scrollerWithRows('5');
    render(<Feed scroller={scroller} readThroughSeq="4" />);
    act(() => {
      FakeIntersectionObserver.current!.report(row(scroller, '5'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
    });
    expect(send).not.toHaveBeenCalled();

    act(() => {
      setActivity({ focused: true });
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send.mock.calls).toEqual([[CHANNEL_ID, '5']]);
  });

  it.each(['blur', 'hide'] as const)(
    'reads nothing when the reader left (%s) before the feed was on screen',
    (how) => {
      const { rerender } = render(<Feed scroller={null} />);
      act(() => {
        setActivity(how === 'blur' ? { focused: false } : { visible: false, focused: false });
      });
      const scroller = scrollerWithRows('1');
      rerender(<Feed scroller={scroller} />);
      act(() => {
        FakeIntersectionObserver.current!.report(row(scroller, '1'), 1);
        vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
      });
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('reads a feed that appears after the reader came back to the tab', () => {
    focused = false;
    const { rerender } = render(<Feed scroller={null} />);
    act(() => {
      setActivity({ focused: true });
    });
    const scroller = scrollerWithRows('1');
    rerender(<Feed scroller={scroller} />);
    act(() => {
      FakeIntersectionObserver.current!.report(row(scroller, '1'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send.mock.calls).toEqual([[CHANNEL_ID, '1']]);
  });

  it('watches rows the virtual list mounts later, and forgets unmounted ones', async () => {
    const scroller = scrollerWithRows('6');
    render(<Feed scroller={scroller} readThroughSeq="5" />);
    const observer = FakeIntersectionObserver.current!;
    const added = document.createElement('div');
    added.dataset.messageSeq = '7';
    scroller.append(added);
    // MutationObserver callbacks run as microtasks.
    await act(async () => {
      await Promise.resolve();
    });
    expect(observer.observed.has(added)).toBe(true);

    row(scroller, '6').remove();
    await act(async () => {
      await Promise.resolve();
    });
    expect([...observer.observed]).toEqual([added]);
  });

  it('marks nothing when the channel closes before a message was on screen for a second', () => {
    const scroller = scrollerWithRows('8');
    const { unmount } = render(<Feed scroller={scroller} readThroughSeq="7" />);
    act(() => {
      FakeIntersectionObserver.current!.report(row(scroller, '8'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS / 2);
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('reads a row taller than the viewport once it fills half of it', () => {
    const scroller = scrollerWithRows('9');
    render(<Feed scroller={scroller} readThroughSeq="8" />);
    const observer = FakeIntersectionObserver.current!;
    expect(observer.options.threshold).toContain(0.05);
    const tall = row(scroller, '9');
    const report = (visible: number) => {
      // A row of 4000 px in a 400 px viewport: at most a tenth of it is ever visible.
      observer.callback(
        [
          {
            target: tall,
            isIntersecting: true,
            intersectionRatio: visible / 4000,
            intersectionRect: { height: visible },
            rootBounds: { height: 400 },
          } as unknown as IntersectionObserverEntry,
        ],
        observer as unknown as IntersectionObserver,
      );
    };
    act(() => {
      report(20);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS * 2);
    });
    expect(send).not.toHaveBeenCalled();
    act(() => {
      report(400);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send.mock.calls).toEqual([[CHANNEL_ID, '9']]);
  });

  it('keeps rows read beyond a gap when the feed swaps its scroller', () => {
    const first = scrollerWithRows('20');
    const { rerender } = render(<Feed scroller={first} readThroughSeq="10" />);
    act(() => {
      FakeIntersectionObserver.current!.report(row(first, '20'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send).not.toHaveBeenCalled();

    const second = scrollerWithRows('11', '12', '13', '14', '15', '16', '17', '18', '19');
    rerender(<Feed scroller={second} readThroughSeq="10" />);
    act(() => {
      for (const seq of ['11', '12', '13', '14', '15', '16', '17', '18', '19']) {
        FakeIntersectionObserver.current!.report(row(second, seq), 1);
      }
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send.mock.calls).toEqual([[CHANNEL_ID, '20']]);
  });

  it('a live foreign row arriving during a jump gap is remembered but does not move the mark', async () => {
    const scroller = scrollerWithRows('20');
    render(<Feed scroller={scroller} readThroughSeq="10" />);
    const observer = FakeIntersectionObserver.current!;
    act(() => {
      observer.report(row(scroller, '20'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send).not.toHaveBeenCalled();

    // A foreign live arrival below the jump target is exactly as unread-skipped as the jumped-to
    // row: it is remembered for later, never a reason to clear 11..19.
    const live = document.createElement('div');
    live.dataset.messageSeq = '21';
    scroller.append(live);
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      observer.report(live, 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS * 2);
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('an own row never blocks the stretch, including when authorship resolves after mount', () => {
    const scroller = scrollerWithRows('11', '12', '13');
    const { rerender } = render(<Feed scroller={scroller} readThroughSeq="10" />);
    const observer = FakeIntersectionObserver.current!;
    act(() => {
      observer.report(row(scroller, '11'), 1);
      observer.report(row(scroller, '13'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send.mock.calls).toEqual([[CHANNEL_ID, '11']]);

    // `me` resolved after the rows mounted: position 12 turns out to be the reader's own.
    rerender(<Feed scroller={scroller} readThroughSeq="10" ownSeqs={['12']} />);
    act(() => {
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send.mock.calls).toEqual([
      [CHANNEL_ID, '11'],
      [CHANNEL_ID, '13'],
    ]);
  });

  it('uses loaded authorship for an all-own gap even when its rows never mount', () => {
    const scroller = scrollerWithRows('11', '20');
    render(
      <Feed
        scroller={scroller}
        readThroughSeq="10"
        ownSeqs={['12', '13', '14', '15', '16', '17', '18', '19']}
      />,
    );
    act(() => {
      FakeIntersectionObserver.current!.report(row(scroller, '11'), 1);
      FakeIntersectionObserver.current!.report(row(scroller, '20'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send.mock.calls).toEqual([[CHANNEL_ID, '20']]);
  });

  it('gives loaded authorship to a tracker that starts only when the pointer arrives', () => {
    const scroller = scrollerWithRows('11', '20');
    const ownSeqs = ['12', '13', '14', '15', '16', '17', '18', '19'];
    const { rerender } = render(
      <Feed scroller={scroller} readThroughSeq={null} ownSeqs={ownSeqs} />,
    );
    rerender(<Feed scroller={scroller} readThroughSeq="10" ownSeqs={ownSeqs} />);
    act(() => {
      FakeIntersectionObserver.current!.report(row(scroller, '11'), 1);
      FakeIntersectionObserver.current!.report(row(scroller, '20'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send.mock.calls).toEqual([[CHANNEL_ID, '20']]);
  });

  it('a newer pointer from another tab rebases the open tracker and an older one is ignored', () => {
    const scroller = scrollerWithRows('19', '20');
    const { rerender } = render(<Feed scroller={scroller} readThroughSeq="10" />);
    act(() => {
      FakeIntersectionObserver.current!.report(row(scroller, '20'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send).not.toHaveBeenCalled();

    // The other tab read through 18 explicitly. Only 19 still has to be passed here; the
    // remembered row 20 then completes the contiguous stretch.
    rerender(<Feed scroller={scroller} readThroughSeq="18" />);
    act(() => {
      FakeIntersectionObserver.current!.report(row(scroller, '19'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send.mock.calls).toEqual([[CHANNEL_ID, '20']]);

    rerender(<Feed scroller={scroller} readThroughSeq="12" />);
    act(() => {
      vi.advanceTimersByTime(MARK_READ_DELAY_MS * 2);
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not finish a partial second while its scroller is away', () => {
    const first = scrollerWithRows('20');
    const { rerender } = render(<Feed scroller={first} readThroughSeq="10" />);
    act(() => {
      FakeIntersectionObserver.current!.report(row(first, '20'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS / 2);
    });

    // The feed swaps away before the second is done. Even though no per-row mutation or
    // intersection callback can fire for a detached scroller, the dwell stops here.
    rerender(<Feed scroller={null} readThroughSeq="10" />);
    act(() => {
      vi.advanceTimersByTime(MARK_READ_DELAY_MS * 2);
    });

    const healed = scrollerWithRows('11', '12', '13', '14', '15', '16', '17', '18', '19');
    rerender(<Feed scroller={healed} readThroughSeq="10" />);
    act(() => {
      for (const seq of ['11', '12', '13', '14', '15', '16', '17', '18', '19']) {
        FakeIntersectionObserver.current!.report(row(healed, seq), 1);
      }
      vi.advanceTimersByTime(MARK_READ_DELAY_MS * 2);
    });
    // 20 was never read for a full second, so the contiguous stretch stops at 19.
    expect(send.mock.calls).toEqual([[CHANNEL_ID, '19']]);
  });

  it('keeps rows read ahead when the scroller is remounted after a reconnect', () => {
    const jumped = scrollerWithRows('20');
    const { rerender } = render(<Feed scroller={jumped} readThroughSeq="10" />);
    act(() => {
      FakeIntersectionObserver.current!.report(row(jumped, '20'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send).not.toHaveBeenCalled();

    // A reconnect replaces the feed's rows/scroller, but not this channel visit's tracker.
    rerender(<Feed scroller={null} readThroughSeq="10" />);
    const healed = scrollerWithRows('11', '12', '13', '14', '15', '16', '17', '18', '19');
    rerender(<Feed scroller={healed} readThroughSeq="10" />);
    act(() => {
      for (const seq of ['11', '12', '13', '14', '15', '16', '17', '18', '19']) {
        FakeIntersectionObserver.current!.report(row(healed, seq), 1);
      }
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(send.mock.calls).toEqual([[CHANNEL_ID, '20']]);
  });

  it('an own row of the channel just left proves nothing in the next one', () => {
    const left = scrollerWithRows('11');
    (row(left, '11') as HTMLElement).dataset.messageOwn = 'true';
    const { rerender } = render(<Feed scroller={left} readThroughSeq="20" ownSeqs={['11']} />);

    // The old list is unmounted, but its scroller is still the one known for one more render.
    const next = '019a8f00-0000-7000-8000-0000000000c2';
    rerender(<Feed channelId={next} scroller={left} readThroughSeq="10" />);
    rerender(<Feed channelId={next} scroller={scrollerWithRows('12')} readThroughSeq="10" />);
    act(() => {
      vi.advanceTimersByTime(MARK_READ_DELAY_MS * 2);
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('forgets what an earlier visit read without the server confirming it', () => {
    const scroller = scrollerWithRows('11');
    const { result, rerender } = renderHook(
      ({ channelId }: { channelId: string }) => useMarkRead(channelId, scroller, '10'),
      { initialProps: { channelId: CHANNEL_ID } },
    );
    act(() => {
      FakeIntersectionObserver.current!.report(row(scroller, '11'), 1);
      vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    });
    expect(result.current.getState()).toEqual({ channelId: CHANNEL_ID, seq: '11' });

    rerender({ channelId: '019a8f00-0000-7000-8000-0000000000c2' });
    rerender({ channelId: CHANNEL_ID });
    expect(result.current.getState()).toBeNull();
  });

  describe('a failed mark (UL-803)', () => {
    async function readOne(error: Error) {
      send.mockImplementation(() => Promise.reject(error));
      const scroller = scrollerWithRows('11');
      const view = render(<Feed scroller={scroller} readThroughSeq="10" />);
      await act(async () => {
        FakeIntersectionObserver.current!.report(row(scroller, '11'), 1);
        await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS);
      });
      expect(send).toHaveBeenCalledTimes(1);
      return view;
    }
    afterEach(() => {
      send.mockImplementation(() => Promise.resolve());
    });

    it.each([
      ['a lost connection', new TypeError('Failed to fetch'), 2],
      ['a 503', new ApiError(503, undefined), 2],
      ['a 429', new ApiError(429, undefined), 2],
      ['a 400', new ApiError(400, undefined), 1],
      ['a token refresh that did not get through', new SessionRefreshError(), 2],
      ['a 403', new ApiError(403, undefined), 1],
      ['a 404', new ApiError(404, undefined), 1],
    ])('after %s is sent again only when it can succeed', async (_name, error, calls) => {
      await readOne(error);
      await vi.advanceTimersByTimeAsync(MARK_RETRY_MS);
      expect(send).toHaveBeenCalledTimes(calls);
    });

    it('goes out when the socket connects again, and not after the channel was left', async () => {
      const { unmount } = await readOne(new TypeError('Failed to fetch'));
      await vi.advanceTimersByTimeAsync(40_000);
      send.mockClear();
      const connect = () => {
        for (const listener of getSocket().listeners('connect')) listener();
      };
      connect();
      expect(send.mock.calls).toEqual([[CHANNEL_ID, '11']]);
      await vi.advanceTimersByTimeAsync(0);
      unmount();
      send.mockClear();
      connect();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(send).not.toHaveBeenCalled();
    });

    it('is not sent for whoever signs in next', async () => {
      const { unmount } = await readOne(new TypeError('Failed to fetch'));
      session.generation += 1;
      await vi.advanceTimersByTimeAsync(600_000);
      unmount();
      expect(send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(keepLeftMark).not.toHaveBeenCalled();
    });

    it('is handed over when the reader leaves the channel (UL-808)', async () => {
      const error = new TypeError('Failed to fetch');
      const { unmount } = await readOne(error);
      expect(keepLeftMark).not.toHaveBeenCalled();
      unmount();
      await vi.advanceTimersByTimeAsync(0);
      expect(keepLeftMark.mock.calls).toEqual([[CHANNEL_ID, '11', error]]);
    });
  });

  it('does not watch or mark rows before the stored read pointer is known', () => {
    FakeIntersectionObserver.current = undefined;
    const scroller = scrollerWithRows('1');
    const { rerender } = render(<Feed scroller={scroller} readThroughSeq={null} />);
    expect(FakeIntersectionObserver.current).toBeUndefined();

    rerender(<Feed scroller={scroller} readThroughSeq="0" />);
    expect(FakeIntersectionObserver.current).toBeDefined();
  });

  it('does nothing before the scroller exists', () => {
    FakeIntersectionObserver.current = undefined;
    render(<Feed scroller={null} />);
    expect(FakeIntersectionObserver.current).toBeUndefined();
  });
});
