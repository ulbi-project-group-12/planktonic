import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MARK_READ_DELAY_MS, createReadTracker } from './read-tracker';

describe('createReadTracker (UL-231)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the highest seq seen, once per second', () => {
    const send = vi.fn();
    const tracker = createReadTracker(send, { active: true });
    const [a, b, c] = [{}, {}, {}];
    tracker.update(a, '5', true);
    tracker.update(b, '7', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS - 1);
    expect(send).not.toHaveBeenCalled();
    tracker.update(c, '6', true);
    vi.advanceTimersByTime(1);
    expect(send.mock.calls).toEqual([['7']]);

    // Nothing new on screen: nothing more to send.
    tracker.update(c, '6', false);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('counts nothing while the tab is hidden or blurred, and reads what is on screen on return', () => {
    const send = vi.fn();
    const tracker = createReadTracker(send, { active: false });
    tracker.update({}, '9', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 5);
    expect(send).not.toHaveBeenCalled();

    tracker.setActive(true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['9']]);
  });

  it('leaves a message that arrived in the background unread until it is on screen in an active tab', () => {
    const send = vi.fn();
    const tracker = createReadTracker(send, { active: true });
    tracker.update({}, '3', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    tracker.setActive(false);
    const arrived = {};
    tracker.update(arrived, '4', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 5);
    expect(send.mock.calls).toEqual([['3']]);

    // Back in the tab, but the person scrolled away before: still unread.
    tracker.update(arrived, '4', false);
    tracker.setActive(true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['3']]);
  });

  it('never sends a seq below one already sent', () => {
    const send = vi.fn();
    const tracker = createReadTracker(send, { active: true });
    tracker.update({}, '20', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    tracker.update({}, '12', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['20']]);
  });

  it('sends a pending mark at once when disposed', () => {
    const send = vi.fn();
    const tracker = createReadTracker(send, { active: true });
    tracker.update({}, '8', true);
    tracker.dispose();
    expect(send.mock.calls).toEqual([['8']]);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
