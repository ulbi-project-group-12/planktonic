import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFeedFollow } from './feed-follow';

/** The feed as a whole is tested in `ui/channel-feed-scroll.test.tsx`. */
describe('createFeedFollow', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  /** A followed feed of 1000 px in a viewport of 300 px, at its end. */
  function createFeed() {
    const list = document.createElement('div');
    document.body.append(list);
    const height = vi.spyOn(list, 'scrollHeight', 'get').mockReturnValue(1000);
    vi.spyOn(list, 'clientHeight', 'get').mockReturnValue(300);
    list.scrollTop = 700;
    // jsdom has none; the feed listens to the scrolls of the list through it.
    list.scrollTo = (options?: ScrollToOptions | number) => {
      if (typeof options === 'object') list.scrollTop = options.top ?? 0;
    };
    const follow = createFeedFollow();
    follow.mounted(list, false, () => true);
    const onFree = vi.fn();
    const onHold = vi.fn();
    const stop = follow.listen(list, onFree, onHold);
    cleanups.push(stop, () => {
      list.remove();
    });
    const scrollTo = (top: number) => {
      list.scrollTop = top;
      follow.scrolled(list, () => undefined);
    };
    return { list, height, follow, onFree, onHold, stop, scrollTo };
  }

  /** `fingers` are the heights of those on the target of the event, by their identifiers. */
  const touch = (type: string, fingers: Record<number, number>, elsewhere = 0) => {
    const targetTouches = Object.entries(fingers).map(([identifier, clientY]) => ({
      identifier: Number(identifier),
      clientY,
    }));
    const touches = [...targetTouches, ...Array.from({ length: elsewhere }, () => ({}))];
    return Object.assign(new Event(type, { bubbles: true }), { touches, targetTouches });
  };

  it('is held by a finger, and followed again after it', () => {
    const { list, follow, onFree, onHold } = createFeed();
    expect(follow.state()).toBe('following');
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    expect(follow.state()).toBe('held');
    expect(follow.isFollowing()).toBe(false);
    list.dispatchEvent(touch('touchend', {}));
    expect(follow.state()).toBe('following');
    expect(onFree).toHaveBeenCalledExactlyOnceWith(false);
    expect(onHold.mock.calls).toEqual([[true], [false]]);
  });

  it('does not take messages that came under a hold for a step of the reader', () => {
    const { list, height, follow, onFree } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    height.mockReturnValue(1200);
    follow.standAt(list);
    list.dispatchEvent(touch('touchend', {}));
    expect(follow.state()).toBe('following');
    expect(onFree).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('is not held any more once a jump, another list or none takes its place', () => {
    const jumped = createFeed();
    jumped.list.dispatchEvent(touch('touchstart', { 0: 100 }));
    jumped.follow.leave();
    expect(jumped.follow.state()).toBe('left');

    const next = createFeed();
    next.list.dispatchEvent(touch('touchstart', { 0: 100 }));
    next.follow.mounted(document.createElement('div'), false, () => true);
    expect(next.follow.state()).toBe('following');

    const gone = createFeed();
    gone.list.dispatchEvent(touch('touchstart', { 0: 100 }));
    gone.stop();
    expect(gone.follow.state()).toBe('following');
  });

  it('is left by a finger so slow that no step of it is a whole pixel', () => {
    const { list, follow, scrollTo } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchmove', { 0: 100.5 }));
    scrollTo(699.5);
    expect(follow.hasLeft()).toBe(false);
    list.dispatchEvent(touch('touchmove', { 0: 101 }));
    scrollTo(699);
    expect(follow.hasLeft()).toBe(true);
  });

  it('does not take the trembling of an offset for a slow finger', () => {
    const { list, follow, scrollTo } = createFeed();
    scrollTo(698);
    scrollTo(700);
    follow.follow();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchmove', { 0: 100.5 }));
    for (const top of [699.5, 700, 699.5, 700, 699.5]) scrollTo(top);
    expect(follow.hasLeft()).toBe(false);
  });

  it('does not take it for one a few pixels above the end either', () => {
    const { list, follow, scrollTo } = createFeed();
    list.dispatchEvent(new WheelEvent('wheel', { deltaY: -10 }));
    scrollTo(500);
    // Near enough for a reader who was that far away.
    scrollTo(690);
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchmove', { 0: 100.5 }));
    for (const top of [689.5, 690, 689.5, 690, 689.5]) scrollTo(top);
    expect(follow.hasLeft()).toBe(false);
  });

  it('follows each finger by itself', () => {
    const { list, follow } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchstart', { 0: 100, 1: 300 }));
    list.dispatchEvent(touch('touchmove', { 0: 100, 1: 290 }));
    // The second one goes up the screen, to the end: it is not the first one going down.
    expect(follow.isLeaving()).toBe(false);
    list.dispatchEvent(touch('touchmove', { 0: 110, 1: 290 }));
    expect(follow.isLeaving()).toBe(true);
  });

  it('knows a finger again that stayed down through a press of the button', () => {
    const { list, follow } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    follow.letGo();
    list.dispatchEvent(touch('touchmove', { 0: 110 }));
    expect(follow.isLeaving()).toBe(true);
  });

  it('does not take a new finger for the one before it', () => {
    const { list, follow } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchend', {}));
    list.dispatchEvent(touch('touchstart', { 0: 300 }));
    list.dispatchEvent(touch('touchmove', { 0: 290 }));
    expect(follow.isLeaving()).toBe(false);
  });

  const press = (type: string, buttons: number) =>
    new PointerEvent(type, { bubbles: true, buttons, pointerType: 'mouse' });

  it.each<[string, () => void]>([
    [
      'the tab is hidden',
      () => {
        const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        state.mockRestore();
      },
    ],
    ['the page loses the focus', () => window.dispatchEvent(new Event('blur'))],
    ['a new touch begins', () => document.body.dispatchEvent(touch('touchstart', { 1: 10 }))],
    ['the last finger leaves the screen', () => document.body.dispatchEvent(touch('touchend', {}))],
  ])('does not stay held by a finger whose end was lost once %s', (_, sign) => {
    const { list, follow, onFree } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    sign();
    expect(follow.state()).toBe('following');
    expect(onFree).toHaveBeenCalledOnce();
  });

  it.each<[string, Event]>([
    ['its end is told', press('pointerup', 0)],
    ['the pointer moves with no button', press('pointermove', 0)],
    ['the wheel turns', new WheelEvent('wheel', { bubbles: true, deltaY: 1 })],
    ['a key is pressed', new KeyboardEvent('keydown', { bubbles: true, key: 'a' })],
    ['the browser takes the pointer', press('pointercancel', 0)],
    ['the page loses the focus', new Event('blur')],
  ])('follows on after a press on the scrollbar once %s', (_, end) => {
    const { list, follow, onFree } = createFeed();
    list.dispatchEvent(press('pointerdown', 1));
    expect(follow.state()).toBe('held');
    (end.type === 'blur' ? window : document.body).dispatchEvent(end);
    expect(follow.state()).toBe('following');
    expect(onFree).toHaveBeenCalledOnce();
  });

  it('is held again by a finger that moves on after the page lost the focus', () => {
    const { list, follow } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    window.dispatchEvent(new Event('blur'));
    list.dispatchEvent(touch('touchmove', { 0: 100 }));
    expect(follow.state()).toBe('held');
  });

  it('waits for the last finger, on whichever message', () => {
    const { list, follow } = createFeed();
    const rows = [0, 1].map(() => list.appendChild(document.createElement('p')));
    rows[0]?.dispatchEvent(touch('touchstart', { 0: 100 }));
    rows[1]?.dispatchEvent(touch('touchstart', { 1: 200 }, 1));
    rows[0]?.dispatchEvent(touch('touchend', {}, 1));
    expect(follow.state()).toBe('held');
    rows[1]?.dispatchEvent(touch('touchend', {}));
    expect(follow.state()).toBe('following');
  });

  it('tells of a hold only when it begins and ends', () => {
    const { follow, onHold } = createFeed();
    follow.letGo();
    expect(onHold).not.toHaveBeenCalled();
  });

  it('has left its end by the time a jump ends the hold', () => {
    const { list, follow, onHold } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    const left: boolean[] = [];
    onHold.mockImplementation(() => left.push(follow.hasLeft()));
    follow.leave();
    expect(left).toEqual([true]);
  });

  it('does not add a small step up to one before the list moved the feed', () => {
    const { list, follow, scrollTo } = createFeed();
    list.dispatchEvent(new WheelEvent('wheel', { deltaY: -10 }));
    scrollTo(500);
    scrollTo(690);
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchmove', { 0: 100.6 }));
    scrollTo(689.4);
    list.scrollTo({ top: 690 });
    scrollTo(689.4);
    expect(follow.hasLeft()).toBe(false);
  });

  it('is held by the mouse still when the browser takes a touch over', () => {
    const { list, follow } = createFeed();
    list.dispatchEvent(press('pointerdown', 1));
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchcancel', {}));
    expect(follow.state()).toBe('held');
    window.dispatchEvent(press('pointerup', 0));
    expect(follow.state()).toBe('following');
  });

  it('stays left by a drag whose touch the browser took over', () => {
    const { list, follow, scrollTo } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchmove', { 0: 120 }));
    list.dispatchEvent(touch('touchcancel', {}));
    scrollTo(680);
    window.dispatchEvent(new Event('pointerdown'));
    expect(follow.state()).toBe('left');
  });

  it('stays where a jump led after such a touch', () => {
    const { list, follow } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchcancel', {}));
    follow.leave();
    window.dispatchEvent(new Event('pointerdown'));
    expect(follow.state()).toBe('left');
  });

  it('takes a focus for input only when it moved the feed, also right after a shift of its own', () => {
    const { list, follow } = createFeed();
    const onInput = vi.fn();
    follow.onInput(onInput);
    follow.leave();
    follow.shift(list, -400);
    follow.focusMoved(list);
    expect(onInput).not.toHaveBeenCalled();
    list.scrollTop = 250;
    follow.focusMoved(list);
    expect(onInput).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('has a way to its end under a hold, also while it opens on a message', () => {
    const { list, height, follow } = createFeed();
    follow.mounted(list, true, () => false);
    height.mockReturnValue(1200);
    expect(follow.isAway(list)).toBe(false);
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    expect(follow.isAway(list)).toBe(true);
  });

  it('still opens on a message under a finger until a scroll has moved it', () => {
    const { list, follow, scrollTo } = createFeed();
    follow.mounted(list, true, () => false);
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    // An event of the list itself, which has moved nothing.
    scrollTo(700);
    expect(follow.isOpeningOnTarget()).toBe(true);
    scrollTo(350);
    expect(follow.isOpeningOnTarget()).toBe(false);
  });

  it('is held until the last finger on the same message is gone', () => {
    const { list, follow } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100, 1: 300 }));
    list.dispatchEvent(touch('touchend', { 1: 300 }));
    expect(follow.state()).toBe('held');
    list.dispatchEvent(touch('touchend', {}));
    expect(follow.state()).toBe('following');
  });

  it('stays where a touch was taken over by the browser until the reader is back', () => {
    const { list, follow, scrollTo } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchcancel', {}));
    expect(follow.state()).toBe('left');
    // The event of a scroll before says nothing of the finger.
    scrollTo(700);
    expect(follow.state()).toBe('left');
    window.dispatchEvent(new Event('pointerdown'));
    expect(follow.state()).toBe('following');
  });

  it('stays there too for a reader who has been far away before', () => {
    const { list, follow, scrollTo } = createFeed();
    list.dispatchEvent(new WheelEvent('wheel', { deltaY: -10 }));
    scrollTo(500);
    scrollTo(700);
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchcancel', {}));
    scrollTo(700);
    expect(follow.state()).toBe('left');
  });

  it('does not follow again from above its end after such a touch', () => {
    const { list, height, follow } = createFeed();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchcancel', {}));
    height.mockReturnValue(1200);
    window.dispatchEvent(new Event('pointerdown'));
    expect(follow.state()).toBe('left');
    expect(follow.isAway(list)).toBe(true);
  });

  it('is back near its end for a reader whom new messages have left further behind', () => {
    const { list, height, follow, scrollTo } = createFeed();
    list.dispatchEvent(new WheelEvent('wheel', { deltaY: -10 }));
    scrollTo(680);
    scrollTo(690);
    expect(follow.state()).toBe('left');
    height.mockReturnValue(1200);
    follow.rowsResized(list);
    scrollTo(870);
    expect(follow.state()).toBe('following');
  });

  it('stays held by the scrollbar while the wheel turns with its button down', () => {
    const { list, follow } = createFeed();
    list.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, buttons: 1, pointerType: 'mouse' }),
    );
    expect(follow.state()).toBe('held');
    window.dispatchEvent(new WheelEvent('wheel', { deltaY: 1, buttons: 1 }));
    expect(follow.state()).toBe('held');
    window.dispatchEvent(new WheelEvent('wheel', { deltaY: 1 }));
    expect(follow.state()).toBe('following');
  });

  it('takes a space for a scroll, but not one that is typed in a field', () => {
    const { list, follow } = createFeed();
    const field = document.createElement('textarea');
    list.append(field);
    const space = () => new KeyboardEvent('keydown', { key: ' ', shiftKey: true, bubbles: true });
    field.dispatchEvent(space());
    expect(follow.isLeaving()).toBe(false);
    list.dispatchEvent(space());
    expect(follow.isLeaving()).toBe(true);
  });

  it('stays left when a hold over it ends', () => {
    const { list, follow } = createFeed();
    list.scrollTop = 200;
    follow.leave();
    list.dispatchEvent(touch('touchstart', { 0: 100 }));
    list.dispatchEvent(touch('touchend', {}));
    expect(follow.state()).toBe('left');
  });
});
