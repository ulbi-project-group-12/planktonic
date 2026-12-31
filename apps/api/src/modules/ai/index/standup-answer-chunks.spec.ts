import { describe, expect, it } from 'vitest';
import { AI_EMBED_MAX_INPUT_CHARS } from '../ai-embedder.js';
import { buildStandupAnswerChunk, type IndexedStandupAnswer } from './standup-answer-chunks.js';

const answer: IndexedStandupAnswer = {
  messageId: 'message',
  localDate: '2026-12-10',
  authorName: 'Anna\nLee',
  text: ' What blocks you?\nThe certificate ',
  updatedAt: new Date('2026-12-10T10:00:00Z'),
};
const build = (change: Partial<IndexedStandupAnswer> = {}) =>
  buildStandupAnswerChunk({ ...answer, ...change }, 'model');

describe('buildStandupAnswerChunk (UL-392)', () => {
  it('is the day, the author and the text of the reply, which it names', () => {
    expect(build()).toMatchObject({
      windowSeq: 0n,
      part: 0,
      messageIds: ['message'],
      content: 'Standup 2026-12-10 · Anna Lee\nWhat blocks you?\nThe certificate',
      sourceUpdatedAt: answer.updatedAt,
    });
    expect(build().contentHash).toBe(build().contentHash);
  });

  it('keeps the start and the end of a text too long for a row', () => {
    const text = `first ${'😀'.repeat(3_000)} the blocker`;
    const { content } = build({ text });

    expect(content.length).toBeLessThanOrEqual(AI_EMBED_MAX_INPUT_CHARS);
    expect(content.isWellFormed()).toBe(true);
    expect(content).toContain('\nfirst 😀');
    expect(content.endsWith('😀 the blocker')).toBe(true);
    expect(content).toContain('\n…\n');
  });
});
