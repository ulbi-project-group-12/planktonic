import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MARK_READ_DELAY_MS, createReadTracker } from './read-tracker';

function sender() {
  return vi.fn<(seq: string) => Promise<void>>(() => Promise.resolve());
}

function trackerFor(send: ReturnType<typeof sender>, readThroughSeq = '0', active = true) {
  return createReadTracker(send, { active, readThroughSeq });
}

describe('createReadTracker (UL-231, UL-788)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads a contiguous stretch after a second on screen, and sends its end', () => {
    const send = sender();
    const tracker = trackerFor(send, '4');
    const [a, b, c] = [{}, {}, {}];
    tracker.update(a, '5', true);
    tracker.update(b, '6', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS - 1);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(send.mock.calls).toEqual([['6']]);

    // A row that appeared later needs its own second on screen.
    tracker.update(c, '7', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS - 1);
    expect(send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(send.mock.calls).toEqual([['6'], ['7']]);

    // Nothing new on screen: nothing more to send.
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('never sends a row reached by a jump while an unread position below it is missing', () => {
    const send = sender();
    const tracker = trackerFor(send, '10');
    tracker.update({}, '20', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
    expect(send).not.toHaveBeenCalled();
  });

  it('remembers rows read beyond a gap and counts them once the stretch reaches them', () => {
    const send = sender();
    const tracker = trackerFor(send, '10');
    const jumpedTo = {};
    tracker.update(jumpedTo, '20', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send).not.toHaveBeenCalled();

    // The row may be unmounted after the jump; its completed second is remembered for the visit.
    tracker.update(jumpedTo, '20', false);
    for (const seq of ['11', '12', '13', '14', '15', '16', '17', '18', '19']) {
      tracker.update({}, seq, true);
    }
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['20']]);
  });

  it('a row that leaves before its second is not remembered', () => {
    const send = sender();
    const tracker = trackerFor(send, '10');
    const passing = {};
    tracker.update(passing, '20', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS - 1);
    tracker.update(passing, '20', false);
    for (const seq of ['11', '12', '13', '14', '15', '16', '17', '18', '19']) {
      tracker.update({}, seq, true);
    }
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 2);
    expect(send.mock.calls).toEqual([['19']]);
  });

  it('own rows never block the stretch and do not need a second on screen', () => {
    const send = sender();
    const tracker = trackerFor(send, '10');
    tracker.update({}, '11', true);
    tracker.noteOwn('12');
    tracker.update({}, '13', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['13']]);
  });

  it('advances over own positions proven by loaded message data, mounted or not', () => {
    const send = sender();
    const tracker = trackerFor(send, '10');
    tracker.update({}, '11', true);
    for (const seq of ['12', '13', '14', '15', '16', '17', '18', '19']) tracker.noteOwn(seq);
    tracker.update({}, '20', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['20']]);
  });

  it('an unknown position blocks the stretch until the feed proves it foreign-read or own', () => {
    const send = sender();
    const tracker = trackerFor(send, '10');
    tracker.update({}, '11', true);
    tracker.update({}, '13', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['11']]);

    // Position 12 turns out to be the reader's own row: the remembered foreign row 13 now counts.
    tracker.noteOwn('12');
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['11'], ['13']]);
  });

  it('reports how far it has read at once, before the mark is answered or even sent', () => {
    const reported: string[] = [];
    const tracker = createReadTracker(() => new Promise(() => undefined), {
      active: true,
      readThroughSeq: '10',
      onReadThrough: (seq) => reported.push(seq),
    });
    tracker.update({}, '11', true);
    tracker.update({}, '20', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    // 12 waits for the cooldown of the first mark; 20 lies beyond a gap.
    tracker.noteOwn('12');
    expect(reported).toEqual(['11', '12']);
  });

  it('sends at most one mark per second', () => {
    const send = sender();
    const tracker = trackerFor(send);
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

  it('does not read a row when the tab is hidden or blurred before a second, and restarts on return', () => {
    const send = sender();
    const tracker = trackerFor(send);
    tracker.update({}, '1', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS / 10);
    tracker.setActive(false);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 5);
    expect(send).not.toHaveBeenCalled();

    tracker.setActive(true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS - 1);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(send.mock.calls).toEqual([['1']]);
  });

  it('counts nothing while the tab is inactive, and reads what is on screen on return', () => {
    const send = sender();
    const tracker = trackerFor(send, '0', false);
    tracker.update({}, '1', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 5);
    expect(send).not.toHaveBeenCalled();

    tracker.setActive(true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['1']]);
  });

  it('never sends a seq below one already sent', () => {
    const send = sender();
    const tracker = trackerFor(send, '19');
    tracker.update({}, '20', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    tracker.update({}, '12', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 2);
    expect(send.mock.calls).toEqual([['20']]);
  });

  it('a newer stored pointer rebases the stretch forward and is never sent back', () => {
    const send = sender();
    const tracker = trackerFor(send, '10');
    tracker.update({}, '20', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send).not.toHaveBeenCalled();

    tracker.setReadThrough('18');
    tracker.update({}, '19', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['20']]);

    tracker.setReadThrough('10');
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('counts rows read ahead as soon as a newer stored pointer reaches them', () => {
    const send = sender();
    const tracker = trackerFor(send, '10');
    tracker.update({}, '20', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    expect(send).not.toHaveBeenCalled();

    // Another device explicitly read through 19. Nothing else has to happen here: the row read
    // ahead in this visit now completes the contiguous stretch.
    tracker.setReadThrough('19');
    expect(send.mock.calls).toEqual([['20']]);
  });

  it('sends a failed mark again on the next return to the tab', async () => {
    const send = vi.fn<(seq: string) => Promise<void>>(() => Promise.reject(new Error('offline')));
    const tracker = trackerFor(send, '2');
    tracker.update({}, '3', true);
    await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['3']]);

    send.mockImplementation(() => Promise.resolve());
    tracker.setActive(false);
    tracker.setActive(true);
    await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['3'], ['3']]);
  });

  it('sends a failed mark again with the next row read, even one beyond a gap', async () => {
    const send = sender();
    let fail: (() => void) | undefined;
    send.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => {
            reject(new Error('down'));
          };
        }),
    );
    const tracker = trackerFor(send, '10');
    tracker.update({}, '11', true);
    // The answer comes only after the pause between marks is over: no timer is left to retry.
    await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS * 3);
    fail?.();
    await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS * 3);
    expect(send.mock.calls).toEqual([['11']]);

    tracker.update({}, '20', true);
    await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['11'], ['11']]);
  });

  it('takes back what it reported when the mark fails, but not after dispose', async () => {
    const send = vi.fn<(seq: string) => Promise<void>>(() => Promise.reject(new Error('down')));
    const reported: string[] = [];
    const tracker = createReadTracker(send, {
      active: true,
      readThroughSeq: '10',
      onReadThrough: (seq) => reported.push(seq),
    });
    tracker.update({}, '11', true);
    await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS);
    expect(reported).toEqual(['11', '10']);

    // The channel was left: a late failure must not touch what the next one reports.
    tracker.dispose();
    await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['11'], ['11']]);
    expect(reported).toEqual(['11', '10']);
  });

  it.each([
    ['reports the position again once a retry worked', false, ['11', '10', '11']],
    ['reports nothing for a retry that worked after dispose', true, ['11', '10']],
  ])('%s', async (_name, leave, expected) => {
    const send = sender();
    const answers: { resolve: () => void; reject: () => void }[] = [];
    send.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          answers.push({
            resolve,
            reject: () => {
              reject(new Error('down'));
            },
          });
        }),
    );
    const reported: string[] = [];
    const tracker = createReadTracker(send, {
      active: true,
      readThroughSeq: '10',
      onReadThrough: (seq) => reported.push(seq),
    });
    tracker.update({}, '11', true);
    await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS * 3);
    answers[0]?.reject();
    await vi.advanceTimersByTimeAsync(0);
    // A row beyond a gap moves nothing, but sends the failed mark again.
    tracker.update({}, '20', true);
    await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS);
    expect(send.mock.calls).toEqual([['11'], ['11']]);
    if (leave) tracker.dispose();
    answers[1]?.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(reported).toEqual(expected);
  });

  it('goes back to what another tab confirmed when its own mark fails', async () => {
    let fail: (() => void) | undefined;
    const reported: string[] = [];
    const tracker = createReadTracker(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => {
            reject(new Error('down'));
          };
        }),
      { active: true, readThroughSeq: '10', onReadThrough: (seq) => reported.push(seq) },
    );
    tracker.update({}, '11', true);
    tracker.update({}, '12', true);
    await vi.advanceTimersByTimeAsync(MARK_READ_DELAY_MS * 3);
    tracker.setReadThrough('11');
    fail?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(reported).toEqual(['12', '11']);
  });

  it('on dispose sends only what was contiguously read, at once', () => {
    const send = sender();
    const tracker = trackerFor(send, '7');
    tracker.update({}, '8', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS / 2);
    tracker.update({}, '9', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS);
    tracker.update({}, '10', true);
    // 9 was read but waits for the one-per-second gap; 10 was on screen too briefly.
    vi.advanceTimersByTime(MARK_READ_DELAY_MS / 2 - 1);
    expect(send.mock.calls).toEqual([['8']]);
    tracker.dispose();
    expect(send.mock.calls).toEqual([['8'], ['9']]);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('on dispose sends nothing for a channel looked at too briefly', () => {
    const send = sender();
    const tracker = trackerFor(send);
    tracker.update({}, '1', true);
    vi.advanceTimersByTime(MARK_READ_DELAY_MS / 20);
    tracker.dispose();
    vi.advanceTimersByTime(MARK_READ_DELAY_MS * 3);
    expect(send).not.toHaveBeenCalled();
  });
});
