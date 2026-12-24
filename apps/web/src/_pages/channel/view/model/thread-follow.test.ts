import { describe, expect, it } from 'vitest';
import { followsAfterScroll, isAtVeryEnd, isNearEnd, newReplyCount } from './thread-follow';

/** A list of 1000 px in a viewport of 300, so its end is at 700. */
const at = (scrollTop: number) => ({ scrollHeight: 1000, clientHeight: 300, scrollTop });

describe('the end of a thread', () => {
  it('is reached within a rounding error, and nearly reached within 48 px', () => {
    expect(isAtVeryEnd(at(699.4), false)).toBe(true);
    expect(isAtVeryEnd(at(690), false)).toBe(false);
    expect(isNearEnd(at(652), false)).toBe(true);
    expect(isNearEnd(at(651), false)).toBe(false);
  });

  it('is not here while replies below are not loaded', () => {
    expect(isAtVeryEnd(at(700), true)).toBe(false);
    expect(isNearEnd(at(700), true)).toBe(false);
  });
});

describe('followsAfterScroll', () => {
  const scroll = (
    wasFollowing: boolean,
    previousTop: number,
    scrollTop: number,
    hasNextPage = false,
  ) => followsAfterScroll({ wasFollowing, previousTop, metrics: at(scrollTop), hasNextPage });

  it('starts when the reader comes down to the end', () => {
    expect(scroll(false, 300, 660)).toBe(true);
    expect(scroll(false, 300, 600)).toBe(false);
  });

  it('ends with the smallest move up', () => {
    expect(scroll(true, 700, 690)).toBe(false);
  });

  it('goes on when the list only got shorter and still stands at its end', () => {
    expect(scroll(true, 900, 700)).toBe(true);
  });

  it('goes on when the list has grown before the event came', () => {
    expect(scroll(true, 400, 400)).toBe(true);
  });

  it('does not start with replies below that are not loaded, and is not ended by them', () => {
    expect(scroll(false, 300, 700, true)).toBe(false);
    expect(scroll(true, 600, 700, true)).toBe(true);
  });
});

describe('newReplyCount', () => {
  const by = (authorId: string, threadSeq: number) => ({ authorId, threadSeq });

  it('counts the replies after the seen ones, loaded or not', () => {
    expect(newReplyCount(60, 57, [by('b', 1)], 'me')).toBe(3);
  });

  it('leaves out the own ones', () => {
    expect(newReplyCount(6, 3, [by('me', 3), by('me', 4), by('b', 5), by('b', 6)], 'me')).toBe(2);
  });

  it('leaves out an own one that is both loaded and heard of once', () => {
    expect(newReplyCount(6, 3, [by('me', 4), by('b', 5), by('me', 4)], 'me')).toBe(2);
  });

  it('is never negative', () => {
    expect(newReplyCount(2, 5, [], 'me')).toBe(0);
    expect(newReplyCount(4, 3, [by('me', 4), by('me', 5)], 'me')).toBe(0);
  });
});
