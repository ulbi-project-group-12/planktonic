import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MARK_READ_DELAY_MS, createReadTracker } from './read-tracker';

function sender() {
  return vi.fn<(seq: string) => Promise<void>>(() => Promise.resolve());
}

describe('createReadTracker (UL-231)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads a message after a second on screen, and sends the highest one read', () => {
    const send = sender();
    const tracker = createReadTracker(send, { active: true });
    const [a, b, c] = [{}, {}, {}];
    tracker.update(a, '5', true);
    tracker.update(b, '7', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS - 1);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(send.mock.calls).toEqual([['7']]);

    // A row that appeared later needs its own second on screen.
    tracker.update(c, '9', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS - 1);
    expect(send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(send.mock.calls).toEqual([['7'], ['9']]);

    // Nothing new on screen: nothing more to send.
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('sends at most one mark per second', () => {
    const send = sender();
    const tracker = createReadTracker(send, { active: true });
    tracker.update({}, '1', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS / 2);
    tracker.update({}, '2', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS / 2);
    expect(send.mock.calls).toEqual([['1']]);
    // Row 2 is read now, but the last mark went out half a second ago.
    vi.advanceTimersByTime(MARK_READ_DELAY_MS / 2);
    expect(send.mock.calls).toEqual([['1']]);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS / 2);
    expect(send.mock.calls).toEqual([['1'], ['2']]);
  });

  it('does not read a row that left the screen before a second', () => {
    const send = sender();
    const tracker = createReadTracker(send, { active: true });
    const passing = {};
    tracker.update(passing, '4', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS - 1);
    tracker.update(passing, '4', false);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not read a row when the tab is hidden or blurred before a second, and restarts on return', () => {
    const send = sender();
    const tracker = createReadTracker(send, { active: true });
    tracker.update({}, '6', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS / 10);
    tracker.setActive(false);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 5);
    expect(send).not.toHaveBeenCalled();

    tracker.setActive(true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS - 1);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(send.mock.calls).toEqual([['6']]);
  });

  it('counts nothing while the tab is inactive, and reads what is on screen on return', () => {
    const send = sender();
    const tracker = createReadTracker(send, { active: false });
    tracker.update({}, '9', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 5);
    expect(send).not.toHaveBeenCalled();

    tracker.setActive(true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['9']]);
  });

  it('never sends a seq below one already sent', () => {
    const send = sender();
    const tracker = createReadTracker(send, { active: true });
    tracker.update({}, '20', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    tracker.update({}, '12', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 2);
    expect(send.mock.calls).toEqual([['20']]);
  });

  it('sends a failed mark again on the next read', async () => {
    const send = vi.fn<(seq: string) => Promise<void>>(() => Promise.reject(new Error('offline')));
    const tracker = createReadTracker(send, { active: true });
    tracker.update({}, '3', true);
    await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['3']]);

    send.mockImplementation(() => Promise.resolve());
    tracker.setActive(false);
    tracker.setActive(true);
    await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['3'], ['3']]);
  });

  it('on dispose sends only what was read, at once', () => {
    const send = sender();
    const tracker = createReadTracker(send, { active: true });
    tracker.update({}, '8', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS / 2);
    tracker.update({}, '10', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    tracker.update({}, '11', true);
    // 10 was read but waits for the one-per-second gap; 11 was on screen too briefly.
    vi.advanceTimersByTime(MARK_READ_DELAY_MS / 2 - 1);
    expect(send.mock.calls).toEqual([['8']]);
    tracker.dispose();
    expect(send.mock.calls).toEqual([['8'], ['10']]);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('on dispose sends nothing for a channel looked at too briefly', () => {
    const send = sender();
    const tracker = createReadTracker(send, { active: true });
    tracker.update({}, '8', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS / 20);
    tracker.dispose();
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
    expect(send).not.toHaveBeenCalled();
  });
});
