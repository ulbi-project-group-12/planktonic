import { afterEach, describe, expect, it, vi } from 'vitest';
import { noteNavigation, onRepeatedLink } from './repeated-link';

const ORIGIN = 'https://app.invalid';
const CHANNEL = '/workspaces/team/channels/0198E99F-5b4d-7b3f-b58f-0e675c876ed2';

describe('a link to the message whose address is open (UL-1080)', () => {
  const listener = vi.fn();
  let stop = () => {};
  afterEach(() => {
    stop();
    listener.mockReset();
  });

  /** How often the listeners heard of it. */
  async function press(
    href: string,
    open: string,
    type: 'push' | 'replace' | 'traverse' = 'push',
  ): Promise<number> {
    stop();
    listener.mockReset();
    stop = onRepeatedLink(listener);
    noteNavigation(href, type, { href: `${ORIGIN}${open}` });
    // Not inside the caller, which is the router's transition.
    expect(listener).not.toHaveBeenCalled();
    await Promise.resolve();
    return listener.mock.calls.length;
  }

  it.each([
    ['a message', `${CHANNEL}?message=m1`, `${CHANNEL}?message=m1`],
    ['a full address', `${ORIGIN}${CHANNEL}?message=m1`, `${CHANNEL}?message=m1`],
    ['a search hit', `${CHANNEL}?aroundSeq=5`, `${CHANNEL}?aroundSeq=5`],
    [
      'a reply, in another order',
      `${CHANNEL}?message=m1&thread=t1`,
      `${CHANNEL}?thread=t1&message=m1`,
    ],
    ['the same ids in capitals', `${CHANNEL}?message=M1`, `${CHANNEL.toLowerCase()}?message=m1`],
    ['more in the address', `${CHANNEL}?message=m1&x=1#y`, `${CHANNEL}?message=m1`],
  ])('is told of for %s', async (_, href, open) => {
    expect(await press(href, open)).toBe(1);
    expect(await press(href, open, 'replace')).toBe(1);
    // Back and Forward.
    expect(await press(href, open, 'traverse')).toBe(0);
  });

  it.each([
    ['another message', `${CHANNEL}?message=m2`, `${CHANNEL}?message=m1`],
    ['another channel', `/workspaces/team/channels/c2?message=m1`, `${CHANNEL}?message=m1`],
    [
      'another workspace',
      `${CHANNEL.replace('team', 'other')}?message=m1`,
      `${CHANNEL}?message=m1`,
    ],
    ['another site', `https://other.invalid${CHANNEL}?message=m1`, `${CHANNEL}?message=m1`],
    ['a reply with the thread closed', `${CHANNEL}?message=m1&thread=t1`, `${CHANNEL}?message=m1`],
    ['a channel', CHANNEL, CHANNEL],
    ['a thread', `${CHANNEL}?thread=t1`, `${CHANNEL}?thread=t1`],
    ['a page of something else', '/search?message=m1', '/search?message=m1'],
  ])('is not told of for %s', async (_, href, open) => {
    expect(await press(href, open)).toBe(0);
  });

  it('is not told of any more once nobody listens', async () => {
    onRepeatedLink(listener)();
    noteNavigation(`${CHANNEL}?message=m1`, 'push', { href: `${ORIGIN}${CHANNEL}?message=m1` });
    await Promise.resolve();
    expect(listener).not.toHaveBeenCalled();
  });
});
