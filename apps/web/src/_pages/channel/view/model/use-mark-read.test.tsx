import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MARK_READ_DELAY_MS } from './read-tracker';
import { useMarkRead } from './use-mark-read';

const send = vi.fn<(channelId: string, seq: string) => Promise<void>>(() => Promise.resolve());
vi.mock('@/entities/channel', () => ({ useSendChannelRead: () => send }));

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

function Feed({ scroller }: { scroller: HTMLElement | null }) {
  useMarkRead(CHANNEL_ID, scroller);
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
    render(<Feed scroller={scroller} />);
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
    render(<Feed scroller={scroller} />);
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

  it('watches rows the virtual list mounts later, and forgets unmounted ones', async () => {
    const scroller = scrollerWithRows('6');
    render(<Feed scroller={scroller} />);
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
    const { unmount } = render(<Feed scroller={scroller} />);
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
    render(<Feed scroller={scroller} />);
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

  it('does nothing before the scroller exists', () => {
    FakeIntersectionObserver.current = undefined;
    render(<Feed scroller={null} />);
    expect(FakeIntersectionObserver.current).toBeUndefined();
  });
});
