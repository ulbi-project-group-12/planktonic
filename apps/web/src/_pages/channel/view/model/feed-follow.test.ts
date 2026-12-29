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
