import { describe, expect, it } from 'vitest';
import {
  closedMessageIds,
  EVAL_CHANNELS,
  EVAL_INDEXED_MESSAGES,
  EVAL_MESSAGES,
  EVAL_PROJECTS,
  evalMessageId,
} from './ai-eval-data.js';
import { EVAL_QUESTIONS } from './fixtures/ai-eval-questions.js';

const inPrivate = (id: string) => closedMessageIds('B').has(id);

describe('the eval chat (UL-400)', () => {
  it('has two projects, three public channels, one private, and about 150 messages', () => {
    expect(EVAL_PROJECTS).toHaveLength(2);
    expect(EVAL_CHANNELS.map(({ type }) => type)).toEqual([
      'PUBLIC',
      'PUBLIC',
      'PUBLIC',
      'PRIVATE',
    ]);
    expect(EVAL_MESSAGES.length).toBeGreaterThanOrEqual(140);
    expect(EVAL_CHANNELS.flatMap(({ messages }) => messages)).toHaveLength(EVAL_MESSAGES.length);
  });

  it('gives every message its own id and every key one message', () => {
    expect(new Set(EVAL_MESSAGES.map(({ id }) => id)).size).toBe(EVAL_MESSAGES.length);
    const keys = EVAL_MESSAGES.flatMap(({ key }) => key ?? []);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('numbers the feed without gaps and hangs every reply on a message of its channel', () => {
    for (const { messages } of EVAL_CHANNELS) {
      const feed = messages.filter(({ parentId }) => parentId === null);
      expect(feed.map(({ seq }) => seq)).toEqual(feed.map((_, index) => BigInt(index + 1)));
      for (const reply of messages.filter(({ parentId }) => parentId !== null)) {
        expect(feed.map(({ id }) => id)).toContain(reply.parentId);
        expect(reply.seq).toBeNull();
        expect(reply.threadSeq).toBeGreaterThan(0);
      }
    }
  });

  it('lets only members of a channel write in it', () => {
    for (const { members, messages } of EVAL_CHANNELS) {
      for (const { author } of messages) expect(members).toContain(author);
    }
  });
});

describe('the reference questions', () => {
  it('are ten, two of them without an answer', () => {
    expect(EVAL_QUESTIONS).toHaveLength(10);
    expect(new Set(EVAL_QUESTIONS.map(({ id }) => id)).size).toBe(10);
    const unanswered = EVAL_QUESTIONS.filter(({ sufficient }) => !sufficient);
    expect(unanswered).toHaveLength(2);
    for (const { expect: expected, allow } of unanswered) {
      expect([...expected, ...allow]).toEqual([]);
    }
  });

  it('expect sources that exist, are in the feed and are open to who asks', () => {
    for (const { asUser, expect: expected, allow, sufficient } of EVAL_QUESTIONS) {
      expect(expected.length > 0).toBe(sufficient);
      for (const key of [...expected, ...allow]) {
        const id = evalMessageId(key);
        const channel = EVAL_CHANNELS.find(({ messages }) => messages.some((m) => m.id === id));
        expect(channel?.members, key).toContain(asUser);
        // Replies (UL-390) and a standup's own posts are in no window of the index.
        if (expected.includes(key)) {
          expect(
            EVAL_INDEXED_MESSAGES.map((m) => m.id),
            key,
          ).toContain(id);
        }
      }
    }
  });

  it('waits in the index for neither a reply nor the root of the standup day', () => {
    const left = EVAL_MESSAGES.filter((message) => !EVAL_INDEXED_MESSAGES.includes(message));
    expect(left.filter(({ standup }) => standup)).toHaveLength(1);
    expect(left.every(({ standup, seq }) => standup || seq === null)).toBe(true);
    expect(EVAL_INDEXED_MESSAGES.some(({ standup, seq }) => standup || seq === null)).toBe(false);
  });

  it('asks about the private channel as somebody who is not in it', () => {
    expect(EVAL_QUESTIONS.find(({ id }) => id === 'q10')?.asUser).toBe('B');
    const telling = EVAL_MESSAGES.filter(({ text }) => text.includes('Сосновый щит'));
    expect(telling).toHaveLength(1);
    expect(telling.every(({ id }) => inPrivate(id))).toBe(true);
    expect(closedMessageIds('A').size).toBe(0);
    // C is not in the project PLAT, so its public channel is closed to C too.
    const platformOps = EVAL_CHANNELS.find(({ name }) => name === 'platform-ops')!;
    expect(closedMessageIds('C')).toEqual(
      new Set([...closedMessageIds('B'), ...platformOps.messages.map(({ id }) => id)]),
    );
  });
});
