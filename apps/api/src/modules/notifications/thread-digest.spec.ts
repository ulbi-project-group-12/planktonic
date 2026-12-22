import { describe, expect, it } from 'vitest';
import { digestFor, type DigestRecipient, type DigestReply } from './thread-digest.js';

function recipient(userId: string, overrides: Partial<DigestRecipient> = {}): DigestRecipient {
  return { userId, seenThreadSeq: 0, mentionedIn: new Set(), ...overrides };
}

/** Replies `r1`, `r2`, … by the given authors, numbered from 1. */
function thread(...authors: string[]): DigestReply[] {
  return authors.map((authorId, index) => ({
    id: `r${String(index + 1)}`,
    authorId,
    threadSeq: index + 1,
  }));
}

describe('digestFor (UL-347)', () => {
  it('counts every reply for the author of the root', () => {
    expect(digestFor(recipient('root'), thread('ann', 'bob', 'ann'))).toEqual({
      count: 3,
      firstReplyId: 'r1',
      lastReplyId: 'r3',
      lastThreadSeq: 3,
      authorIds: ['ann', 'bob'],
    });
  });

  it('never counts a person’s own replies', () => {
    expect(digestFor(recipient('root'), thread('root', 'ann', 'root'))).toMatchObject({ count: 1 });
    expect(digestFor(recipient('ann'), thread('ann', 'ann'))).toBeNull();
  });

  it('counts only what came after the last reply or digest the person has seen', () => {
    const replies = thread('ann', 'bob', 'ann');
    expect(digestFor(recipient('bob', { seenThreadSeq: 2 }), replies)).toMatchObject({
      count: 1,
      firstReplyId: 'r3',
    });
    expect(digestFor(recipient('ann', { seenThreadSeq: 3 }), replies)).toBeNull();
  });

  it('leaves out a reply that already reached the person as a mention', () => {
    const replies = thread('ann', 'ann');
    expect(digestFor(recipient('root', { mentionedIn: new Set(['r2']) }), replies)).toMatchObject({
      count: 1,
      lastReplyId: 'r1',
    });
    expect(
      digestFor(recipient('root', { mentionedIn: new Set(['r1', 'r2']) }), replies),
    ).toBeNull();
  });

  it('names the three latest authors', () => {
    expect(digestFor(recipient('root'), thread('a', 'b', 'c', 'd', 'b'))?.authorIds).toEqual([
      'b',
      'd',
      'c',
    ]);
  });
});
