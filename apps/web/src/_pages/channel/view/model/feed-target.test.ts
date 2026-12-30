import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { type JumpRequest, useFeedTarget } from './feed-target';

const pinOf = (messageId: string, nonce: number, channelId = 'a'): JumpRequest => ({
  channelId,
  messageId,
  nonce,
});
const opened = {
  channelId: 'a',
  linkedId: null as string | null,
  hitSeq: null as string | null,
  request: null as JumpRequest | null,
  presses: 0,
};

function setup(initialProps = opened) {
  const { result, rerender } = renderHook(useFeedTarget, { initialProps });
  let props = initialProps;
  return {
    target: () => result.current.target,
    hitRepeat: () => result.current.hitRepeat,
    change: (next: Partial<typeof opened>) => {
      props = { ...props, ...next };
      rerender(props);
      return result.current.target;
    },
  };
}

describe('useFeedTarget (UL-865)', () => {
  it('names the message of a link, but none for a search hit', () => {
    const feed = setup({ ...opened, linkedId: 'm1' });
    expect(feed.target()).toEqual({
      key: 'a:m1',
      messageId: 'm1',
      isPin: false,
      isRepeated: false,
    });
    expect(feed.change({ hitSeq: '5' })).toBeNull();
  });

  it('takes the same pin for another request each time', () => {
    const feed = setup();
    const first = feed.change({ request: pinOf('p1', 1) });
    expect(first).toMatchObject({ messageId: 'p1', isPin: true });
    const second = feed.change({ request: pinOf('p1', 2) });
    expect(second?.messageId).toBe('p1');
    expect(second?.key).not.toBe(first?.key);
  });

  it('forgets a pin of a channel that was left, also on the way back', () => {
    const feed = setup();
    const request = pinOf('p1', 1);
    feed.change({ request });
    expect(feed.change({ channelId: 'b' })).toBeNull();
    expect(feed.change({ channelId: 'a' })).toBeNull();
  });

  it('ignores a pin that was chosen before the feed was there', () => {
    expect(setup({ ...opened, request: pinOf('p1', 1) }).target()).toBeNull();
  });

  it('takes a link pressed again for a new request, until the address changes (UL-1080)', () => {
    const feed = setup({ ...opened, linkedId: 'm1' });
    const first = feed.target();
    const second = feed.change({ presses: 1 });
    expect(second).toMatchObject({ messageId: 'm1', isPin: false, isRepeated: true });
    expect(feed.change({ presses: 2 })?.key).not.toBe(second?.key);
    expect(second?.key).not.toBe(first?.key);
    expect(feed.change({ linkedId: 'm2' })).toMatchObject({ key: 'a:m2', isRepeated: false });

    expect(feed.change({ linkedId: null, hitSeq: '5' })).toBeNull();
    expect(feed.hitRepeat()).toBeNull();
    feed.change({ presses: 3 });
    expect(feed.hitRepeat()).toBe(3);
    feed.change({ hitSeq: '6' });
    expect(feed.hitRepeat()).toBeNull();
  });

  it('keeps a pin when the address of a thread is pressed again (UL-1080)', () => {
    const feed = setup();
    const pin = feed.change({ request: pinOf('p1', 1) });
    expect(feed.change({ presses: 1 })).toEqual(pin);
  });

  it('follows whoever asked last, in any order', () => {
    let state = 17;
    const random = (below: number) => {
      state = (state * 48_271) % 2_147_483_647;
      return state % below;
    };
    for (let round = 0; round < 200; round += 1) {
      const feed = setup();
      let address: { linkedId: string | null; hitSeq: string | null } = opened;
      let expected: string | null = null;
      let presses = 0;
      for (let step = 1; step <= 8; step += 1) {
        const id = `m${String(random(3))}`;
        const event = random(6);
        if (event === 0) {
          feed.change({ request: pinOf(id, step) });
          expected = id;
        } else if (event === 1) {
          // A pin of another channel changes nothing.
          feed.change({ request: pinOf(id, step, 'b') });
        } else if (event === 5) {
          presses += 1;
          feed.change({ presses });
          if (address.linkedId !== null || address.hitSeq !== null) expected = address.linkedId;
        } else {
          const next = {
            linkedId: event === 2 ? id : null,
            hitSeq: event === 3 ? id : null,
          };
          const isSame = next.linkedId === address.linkedId && next.hitSeq === address.hitSeq;
          feed.change(next);
          address = next;
          // The same address again is no request.
          if (!isSame) expected = next.linkedId;
        }
        expect(feed.target()?.messageId ?? null).toBe(expected);
      }
    }
  });
});
