import { describe, expect, it } from 'vitest';
import { AI_EMBED_MAX_INPUT_CHARS } from '../ai-embedder.js';
import {
  AI_CHUNK_MESSAGE_CHARS,
  buildChannelChunks,
  type WindowMessage,
  windowSeqs,
} from './channel-windows.js';

const message = (seq: number, fields: Partial<WindowMessage> = {}): WindowMessage => ({
  id: `m${String(seq)}`,
  seq: BigInt(seq),
  authorName: 'Ann',
  bodyText: `text ${String(seq)}`,
  forwardedBody: null,
  createdAt: new Date(Date.UTC(2026, 11, 22, 9, seq % 60, 30)),
  editedAt: null,
  ...fields,
});
const messages = (count: number) => Array.from({ length: count }, (_, index) => message(index + 1));
const build = (list: WindowMessage[], windows = [1n], model = 'bge-m3') =>
  buildChannelChunks('general', windows, list, model);
const ids = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => `m${String(from + index)}`);

describe('windowSeqs', () => {
  it.each([
    [0, []],
    [1, [1n]],
    [20, [1n]],
    [21, [1n, 11n]],
    [30, [1n, 11n]],
    [31, [1n, 11n, 21n]],
  ])('for the last seq %i', (lastSeq, expected) => {
    expect(windowSeqs(BigInt(lastSeq), 1n, 50)).toEqual(expected);
  });

  it('pages from a cursor', () => {
    expect(windowSeqs(1000n, 501n, 2)).toEqual([501n, 511n]);
    expect(windowSeqs(1000n, 991n, 2)).toEqual([]);
  });
});

describe('buildChannelChunks', () => {
  it('cuts overlapping windows with the ids of their messages', () => {
    const chunks = build(messages(25), [1n, 11n]);

    expect(chunks.map(({ windowSeq, part }) => [windowSeq, part])).toEqual([
      [1n, 0],
      [11n, 0],
    ]);
    expect(chunks.map(({ messageIds }) => messageIds)).toEqual([ids(1, 20), ids(11, 25)]);
  });

  it('writes the channel, then author, UTC time and text of each message', () => {
    const [chunk] = build([
      message(1),
      message(2, { authorName: 'Bob\n Smith', editedAt: new Date('2026-12-23T00:00:00Z') }),
    ]);

    expect(chunk?.content).toBe(
      '#general\nAnn · 2026-12-22 09:01\ntext 1\n\nBob Smith · 2026-12-22 09:02\ntext 2',
    );
    expect(chunk?.sourceUpdatedAt).toEqual(new Date('2026-12-23T00:00:00Z'));
  });

  it('leaves out messages without text, and a window without any', () => {
    expect(build([message(1, { bodyText: ' \n' }), message(2)])[0]?.messageIds).toEqual(['m2']);
    expect(build([message(1, { bodyText: '' })])).toEqual([]);
    expect(build([])).toEqual([]);
  });

  it('adds the plain text of a forwarded message below its note', () => {
    const [noted, bare] = [
      build([message(1, { bodyText: 'look', forwardedBody: '**the** original' })]),
      build([message(1, { bodyText: '', forwardedBody: '**the** original' })]),
    ];

    expect(noted[0]?.content).toMatch(/\nlook\nthe original$/);
    expect(bare[0]?.content).toMatch(/09:01\nthe original$/);
  });

  it('cuts a long message, never through an emoji', () => {
    const body = (text: string) => build([message(1, { bodyText: text })])[0]!.content;
    const text = body('x'.repeat(5000)).split('\n').at(-1)!;
    expect(text).toHaveLength(AI_CHUNK_MESSAGE_CHARS);
    expect(text.endsWith('x…')).toBe(true);

    const emoji = body(`${'x'.repeat(AI_CHUNK_MESSAGE_CHARS - 2)}😀😀`);
    expect(emoji.isWellFormed()).toBe(true);
    expect(emoji.endsWith('x…')).toBe(true);
  });

  it('splits a window that is too long into parts the embedder takes', () => {
    const long = messages(20).map((row) => ({ ...row, bodyText: 'y'.repeat(1500) }));

    const chunks = build(long);

    expect(chunks.map(({ part }) => part)).toEqual(chunks.map((_, index) => index));
    expect(chunks.length).toBeGreaterThan(5);
    expect(chunks.flatMap(({ messageIds }) => messageIds)).toEqual(ids(1, 20));
    for (const { content } of chunks) {
      expect(content.length).toBeLessThanOrEqual(AI_EMBED_MAX_INPUT_CHARS);
      expect(content.startsWith('#general\nAnn · ')).toBe(true);
    }
  });

  it('keeps the longest names and messages within the limit', () => {
    const list = [1, 2].map((seq) =>
      message(seq, { authorName: 'n'.repeat(5000), bodyText: 'z'.repeat(5000) }),
    );
    for (const { content } of buildChannelChunks('c'.repeat(5000), [1n], list, 'm')) {
      expect(content.length).toBeLessThanOrEqual(AI_EMBED_MAX_INPUT_CHARS);
    }
  });

  it('gives the same hash for the same input and another one for any change', () => {
    const hash = (list = messages(3), model?: string) => build(list, [1n], model)[0]!.contentHash;
    const changed = (fields: Partial<WindowMessage>) => [
      message(1),
      message(2, fields),
      message(3),
    ];

    expect(hash()).toBe(hash());
    expect(hash()).toMatch(/^[0-9a-f]{64}$/);
    expect(hash(messages(3), 'other')).not.toBe(hash());
    expect(hash(changed({ bodyText: 'edited' }))).not.toBe(hash());
    // The same text from another message: the stored ids would be wrong.
    expect(hash(changed({ id: 'm9' }))).not.toBe(hash());
  });
});
