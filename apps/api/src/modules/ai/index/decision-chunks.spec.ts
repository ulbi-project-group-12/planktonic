import { describe, expect, it } from 'vitest';
import { AI_EMBED_MAX_INPUT_CHARS } from '../ai-embedder.js';
import { buildDecisionChunks, type IndexedDecision } from './decision-chunks.js';

const decision: IndexedDecision = {
  title: 'Use\nPostgres',
  body: 'One database.\n\nNo second store.',
  status: 'ACCEPTED',
  supersedeReason: null,
  updatedAt: new Date('2026-12-01T10:00:00Z'),
};
const HEAD = 'Decision · Use Postgres · ACCEPTED';
const build = (change: Partial<IndexedDecision> = {}) =>
  buildDecisionChunks({ ...decision, ...change }, 'model');

describe('buildDecisionChunks (UL-392)', () => {
  it('is the title, the status, the body and why it replaces another, naming no message', () => {
    const [chunk, ...more] = build({ supersedeReason: 'It grew.' });

    expect(more).toEqual([]);
    expect(chunk).toMatchObject({
      windowSeq: 0n,
      part: 0,
      messageIds: [],
      content: `${HEAD}\nOne database.\n\nNo second store.\n\nReplaces an earlier decision: It grew.`,
      sourceUpdatedAt: decision.updatedAt,
    });
  });

  it('has the same hash for the same text, and another with another status', () => {
    expect(build()[0]!.contentHash).toBe(build()[0]!.contentHash);
    expect(build({ status: 'SUPERSEDED' })[0]!.contentHash).not.toBe(build()[0]!.contentHash);
  });

  it('puts a long one in parts by paragraphs, each with the title', () => {
    const first = 'a'.repeat(3_000);
    const second = 'b'.repeat(2_000);
    const chunks = build({ body: `${first}\n\n${second}` });

    expect(chunks.map(({ part, content }) => [part, content])).toEqual([
      [0, `${HEAD}\n${first}`],
      [1, `${HEAD}\n${second}`],
    ]);
  });

  it('cuts a paragraph longer than a part without losing or breaking a character', () => {
    // The room of a part is odd here and an emoji takes two units: the first cut falls inside one.
    const body = '😀'.repeat(2_500);
    const chunks = build({ body });

    expect(chunks.every(({ content }) => content.length <= AI_EMBED_MAX_INPUT_CHARS)).toBe(true);
    expect(chunks.every(({ content }) => content.isWellFormed())).toBe(true);
    expect(chunks.map(({ content }) => content.slice(HEAD.length + 1)).join('')).toBe(body);
  });

  it('is its title alone without a text', () => {
    expect(build({ body: ' ' }).map(({ content }) => content)).toEqual([HEAD]);
  });
});
