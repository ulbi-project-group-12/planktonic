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
    const stop = follow.listen(list, onFree);
    cleanups.push(stop, () => {
      list.remove();
    });
    return { list, height, follow, onFree, stop };
  }
  const touch = (type: string, count: number) =>
    Object.assign(new Event(type, { bubbles: true }), {
      touches: Array.from({ length: count }, () => ({ clientY: 100 })),
      targetTouches: Array.from({ length: count }, () => ({ clientY: 100 })),
    });

  it('is held by a finger, and followed again after it', () => {
    const { list, follow, onFree } = createFeed();
    expect(follow.state()).toBe('following');
    list.dispatchEvent(touch('touchstart', 1));
    expect(follow.state()).toBe('held');
    expect(follow.isFollowing()).toBe(false);
    list.dispatchEvent(touch('touchend', 0));
    expect(follow.state()).toBe('following');
    expect(onFree).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('does not take messages that came under a hold for a step of the reader', () => {
    const { list, height, follow, onFree } = createFeed();
    list.dispatchEvent(touch('touchstart', 1));
    height.mockReturnValue(1200);
    follow.standAt(list);
    list.dispatchEvent(touch('touchend', 0));
    expect(follow.state()).toBe('following');
    expect(onFree).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('is not held any more once a jump, another list or none takes its place', () => {
    const jumped = createFeed();
    jumped.list.dispatchEvent(touch('touchstart', 1));
    jumped.follow.leave();
    expect(jumped.follow.state()).toBe('left');

    const next = createFeed();
    next.list.dispatchEvent(touch('touchstart', 1));
    next.follow.mounted(document.createElement('div'), false, () => true);
    expect(next.follow.state()).toBe('following');

    const gone = createFeed();
    gone.list.dispatchEvent(touch('touchstart', 1));
    gone.stop();
    expect(gone.follow.state()).toBe('following');
  });

  it('stays left when a hold over it ends', () => {
    const { list, follow } = createFeed();
    list.scrollTop = 200;
    follow.leave();
    list.dispatchEvent(touch('touchstart', 1));
    list.dispatchEvent(touch('touchend', 0));
    expect(follow.state()).toBe('left');
  });
});
