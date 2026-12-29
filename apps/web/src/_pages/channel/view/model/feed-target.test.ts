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
};

function setup(initialProps = opened) {
  const { result, rerender } = renderHook(useFeedTarget, { initialProps });
  let props = initialProps;
  return {
    target: () => result.current,
    change: (next: Partial<typeof opened>) => {
      props = { ...props, ...next };
      rerender(props);
      return result.current;
    },
  };
}

describe('useFeedTarget (UL-865)', () => {
  it('names the message of a link, but none for a search hit', () => {
    const feed = setup({ ...opened, linkedId: 'm1' });
    expect(feed.target()).toEqual({ key: 'a:m1', messageId: 'm1', isPin: false });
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
      for (let step = 1; step <= 8; step += 1) {
        const id = `m${String(random(3))}`;
        const event = random(5);
        if (event === 0) {
          feed.change({ request: pinOf(id, step) });
          expected = id;
        } else if (event === 1) {
          // A pin of another channel changes nothing.
          feed.change({ request: pinOf(id, step, 'b') });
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
