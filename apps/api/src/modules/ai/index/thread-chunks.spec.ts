import { describe, expect, it } from 'vitest';
import {
  AI_THREAD_BLOCK,
  AI_THREAD_ROOT_BLOCKS,
  OUTBOX_EVENTS,
} from '../../../core/outbox/outbox-events.js';
import { AI_EMBED_MAX_INPUT_CHARS } from '../ai-embedder.js';
import { AI_CHUNK_MESSAGE_CHARS, type ChunkMessage } from './chunk-text.js';
import {
  AI_THREAD_ROOT_CHARS,
  AI_THREAD_ROOT_EXCERPT_CHARS,
  buildThreadChunks,
  threadBlockOf,
  threadBlocks,
  threadBlocksAfter,
  type ThreadReply,
} from './thread-chunks.js';

const root: ChunkMessage = {
  id: 'root',
  authorName: 'Ann',
  bodyText: 'Which queue?',
  forwardedBody: null,
  createdAt: new Date('2026-12-22T09:00:00Z'),
  editedAt: null,
};
const reply = (seq: number, fields: Partial<ThreadReply> = {}): ThreadReply => ({
  ...root,
  id: `r${String(seq)}`,
  seq: BigInt(seq),
  authorName: 'Bob',
  bodyText: `reply ${String(seq)}.`,
  ...fields,
});
const replies = (count: number) => Array.from({ length: count }, (_, at) => reply(at + 1));
const ids = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, at) => `r${String(from + at)}`);
/** The chunks of the whole thread, as one job of each block would build them. */
const build = (list: ThreadReply[], from: ChunkMessage | null = root) => {
  const last = threadBlockOf(list.at(-1)?.seq ?? 1n);
  const blocks: bigint[] = [];
  for (let block = 1n; block <= last; block += AI_THREAD_BLOCK) blocks.push(block);
  return buildThreadChunks('general', from, blocks, list, 'bge-m3');
};

describe('threadBlocksAfter', () => {
  it.each([
    [0, 0, []],
    [0, 1, [1n]],
    [0, 20, [1n]],
    [0, 21, [1n, 21n]],
    [0, 500, [1n, 21n, 41n]],
    [60, 61, [61n]],
    [60, 60, []],
    [220, 5000, [221n, 241n, 261n]],
  ])('after %i of %i replies, three at most', (done, count, expected) => {
    expect(threadBlocksAfter(BigInt(done), BigInt(count), 3)).toEqual(expected);
  });
});

describe('threadBlocks', () => {
  it.each([
    [1, 0, []],
    [1, 1, [1n]],
    [20, 20, [1n]],
    [1, 21, [1n, 21n]],
    [21, 21, [1n, 21n]],
    [201, 201, [201n]],
    [215, 5000, [201n]],
    [5000, 5000, [4981n]],
  ])('for reply %i of %i', (threadSeq, count, expected) => {
    expect(threadBlocks(BigInt(threadSeq), BigInt(count))).toEqual(expected);
  });

  it('is bounded for a thread of any length', () => {
    for (const seq of [1n, 200n, 201n, 99_999n]) {
      expect(threadBlocks(seq, 100_000n).length).toBeLessThanOrEqual(Number(AI_THREAD_ROOT_BLOCKS));
    }
  });

  it('gives the same blocks to all replies whose events share a job, the own one among them', () => {
    const idOf = OUTBOX_EVENTS['ai.index.thread'].deduplication!;
    const count = 260n;
    const jobs = new Map<string, bigint[]>();
    for (let seq = 1n; seq <= count; seq += 1n) {
      const { id } = idOf({ channelId: 'c', rootId: 'r', threadSeq: String(seq) });
      const blocks = threadBlocks(seq, count);
      expect(blocks).toContain(threadBlockOf(seq));
      expect(blocks).toEqual(jobs.get(id) ?? blocks);
      jobs.set(id, blocks);
    }
    // 200 replies together, then 20 each.
    expect(jobs.size).toBe(4);
  });
});

describe('buildThreadChunks', () => {
  it('makes one chunk of a root and up to 20 replies', () => {
    const chunks = build(replies(20));

    expect(chunks).toMatchObject([{ windowSeq: 1n, part: 0, messageIds: ['root', ...ids(1, 20)] }]);
    expect(build(replies(2))[0]?.content).toBe(
      '#general · thread\nAnn · 2026-12-22 09:00\nWhich queue?\n\n' +
        'Bob · 2026-12-22 09:00\nreply 1.\n\nBob · 2026-12-22 09:00\nreply 2.',
    );
  });

  it('puts the 21st reply into a block of its own and leaves the first as it was', () => {
    const [before] = build(replies(20));
    const [first, second, ...more] = build(replies(21));

    expect(first?.contentHash).toBe(before?.contentHash);
    expect(second).toMatchObject({ windowSeq: 21n, messageIds: ['root', 'r21'] });
    expect(more).toEqual([]);
  });

  it('changes one block with an edit, and keeps the grid with a deletion', () => {
    const list = replies(45);
    const before = build(list);
    const changed = (now: ThreadReply[]) =>
      build(now)
        .filter(({ contentHash }, at) => contentHash !== before[at]?.contentHash)
        .map(({ windowSeq }) => windowSeq);

    expect(changed(list.with(4, reply(5, { bodyText: 'edited' })))).toEqual([1n]);
    expect(changed(list.toSpliced(24, 1))).toEqual([21n]);
  });

  it('names the root in every part that holds its text, and in no other', () => {
    const long = replies(230).map((row) => ({ ...row, bodyText: 'y'.repeat(900) }));
    const chunks = build(long);

    expect(chunks.filter(({ part }) => part > 0).length).toBeGreaterThan(10);
    for (const { windowSeq, messageIds, content } of chunks) {
      expect(messageIds.includes('root')).toBe(windowSeq < 201n);
      expect(content.includes('Which queue?')).toBe(windowSeq < 201n);
    }
    expect(chunks.flatMap(({ messageIds }) => messageIds).filter((id) => id !== 'root')).toEqual(
      ids(1, 230),
    );
  });

  it('leaves only the later blocks as they are when the root changes', () => {
    const [before, after] = [root, { ...root, bodyText: 'edited' }].map((from) =>
      build(replies(230), from),
    );
    const same = after!.filter((chunk, at) => chunk.contentHash === before![at]?.contentHash);
    expect(same.map(({ windowSeq }) => windowSeq)).toEqual([201n, 221n]);
  });

  it('holds more of the root in the first part than in the others', () => {
    const chunks = build(replies(21), { ...root, bodyText: 'z'.repeat(5000) });
    expect(chunks.map(({ content }) => /z+…/.exec(content)?.[0].length)).toEqual([
      AI_THREAD_ROOT_CHARS,
      AI_THREAD_ROOT_EXCERPT_CHARS,
    ]);
  });

  it('has no chunk without the text of a reply, and none of the root when it has none', () => {
    expect(build([])).toEqual([]);
    expect(build([reply(1, { bodyText: ' ' })])).toEqual([]);
    for (const none of [null, { ...root, bodyText: '' }]) {
      const [chunk] = build(replies(1), none);
      expect(chunk).toMatchObject({ messageIds: ['r1'] });
      expect(chunk?.content).toBe('#general · thread\nBob · 2026-12-22 09:00\nreply 1.');
    }
  });

  it('is as new as its newest message, the root included', () => {
    const editedAt = new Date('2026-12-24T00:00:00Z');
    expect(build(replies(3), { ...root, editedAt })[0]?.sourceUpdatedAt).toEqual(editedAt);
  });

  it('keeps the longest names and messages within what the embedder takes', () => {
    const longest = { authorName: 'n'.repeat(5000), bodyText: 'z'.repeat(5000) };
    const chunks = buildThreadChunks(
      'c'.repeat(5000),
      { ...root, ...longest },
      [1n],
      [reply(1, longest), reply(2, longest)],
      'm',
    );
    expect(chunks.map(({ part }) => part)).toEqual([0, 1]);
    for (const { content } of chunks) {
      expect(content.length).toBeLessThanOrEqual(AI_EMBED_MAX_INPUT_CHARS);
      expect(content).toContain(`${'z'.repeat(AI_CHUNK_MESSAGE_CHARS - 1)}…`);
    }
  });
});
