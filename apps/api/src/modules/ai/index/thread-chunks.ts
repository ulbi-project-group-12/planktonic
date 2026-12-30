// How a thread becomes chunks of the search index (UL-390): pure, as chunk-text.ts.
import { AI_THREAD_BLOCK, AI_THREAD_ROOT_BLOCKS } from '../../../core/outbox/outbox-events.js';
import {
  type ChunkHead,
  type ChunkMessage,
  chunkParts,
  messageBlocks,
  oneLine,
  type SourceChunk,
} from './chunk-text.js';

/**
 * The root's text in the first part of a thread, and in the others: enough to say what it is about.
 * With the longest names and reply the first one still fits the embedder.
 */
export const AI_THREAD_ROOT_CHARS = 1_500;
export const AI_THREAD_ROOT_EXCERPT_CHARS = 300;

/** The last block that holds the root. */
const LAST_ROOT_BLOCK = (AI_THREAD_ROOT_BLOCKS - 1n) * AI_THREAD_BLOCK + 1n;

/** A live reply; `seq` is its `threadSeq`. */
export interface ThreadReply extends ChunkMessage {
  seq: bigint;
}

/** The block that holds this reply, named by its first number: 1, 21, 41… */
export function threadBlockOf(threadSeq: bigint): bigint {
  return ((threadSeq - 1n) / AI_THREAD_BLOCK) * AI_THREAD_BLOCK + 1n;
}

export function threadBlockEnd(block: bigint): bigint {
  return block + AI_THREAD_BLOCK - 1n;
}

/**
 * The blocks one job builds after a change of this reply: those that hold the root, all together, or
 * the one block of a later reply. So a thread of up to 200 replies is always built whole, and no job
 * of a longer one reads or embeds more than that. A change of the root is one of reply 1.
 */
export function threadBlocks(threadSeq: bigint, replyCount: bigint): bigint[] {
  const block = threadBlockOf(threadSeq);
  if (block > LAST_ROOT_BLOCK) return block <= replyCount ? [block] : [];
  const blocks: bigint[] = [];
  for (let at = 1n; at <= replyCount && at <= LAST_ROOT_BLOCK; at += AI_THREAD_BLOCK) {
    blocks.push(at);
  }
  return blocks;
}

/** The blocks of a thread after its first `done` replies, `count` at most (UL-1089). */
export function threadBlocksAfter(done: bigint, replyCount: bigint, count: number): bigint[] {
  const blocks: bigint[] = [];
  let at = threadBlockOf(done + 1n);
  for (; at <= replyCount && blocks.length < count; at += AI_THREAD_BLOCK) blocks.push(at);
  return blocks;
}

/**
 * The chunks of these blocks; a block without the text of a reply has none, as the root alone is in
 * a window of its channel. `root` is null when it may not be in the index or is deleted. `replies`
 * are in their order.
 */
export function buildThreadChunks(
  channelName: string,
  root: ChunkMessage | null,
  blocks: readonly bigint[],
  replies: readonly ThreadReply[],
  model: string,
): SourceChunk[] {
  const title = `#${oneLine(channelName)} · thread`;
  const headWith = (chars: number): ChunkHead => {
    const [block] = root === null ? [] : messageBlocks([root], chars);
    if (!block) return { text: title, messages: [] };
    // Ends with a line break, so a blank line follows it as every other message.
    return { text: `${title}\n${block.text}\n`, messages: [block.message] };
  };
  const [full, excerpt] = [headWith(AI_THREAD_ROOT_CHARS), headWith(AI_THREAD_ROOT_EXCERPT_CHARS)];
  const texts = messageBlocks(replies);

  return blocks.flatMap((block) =>
    chunkParts(
      model,
      block,
      texts.filter(({ message: { seq } }) => seq >= block && seq <= threadBlockEnd(block)),
      (part) => {
        if (block > LAST_ROOT_BLOCK) return { text: title, messages: [] };
        return block === 1n && part === 0 ? full : excerpt;
      },
    ),
  );
}
