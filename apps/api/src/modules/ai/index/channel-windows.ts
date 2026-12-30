// How a channel becomes chunks of the search index (UL-387): pure, as chunk-text.ts.
import {
  type ChunkMessage,
  chunkParts,
  messageBlocks,
  oneLine,
  type SourceChunk,
} from './chunk-text.js';

/**
 * Windows are a fixed grid on the channel's `seq`: window k covers seq 10k+1 … 10k+20 and is named
 * by its first seq. `seq` has no gaps and a deleted message keeps its number, so a message never
 * moves to another window: a new one changes the newest window only, an edit or a deletion at most
 * two.
 */
export const AI_WINDOW_SIZE = 20;
export const AI_WINDOW_STEP = 10;

/** A live message of the channel feed. */
export interface WindowMessage extends ChunkMessage {
  seq: bigint;
}

/**
 * The windows of a channel from `from` on, `count` at most. The first exists with the first
 * message, any other once it holds more than the previous one covers, so it has 11-20 messages.
 */
export function windowSeqs(lastSeq: bigint, from: bigint, count: number): bigint[] {
  const seqs: bigint[] = [];
  for (let seq = from; seqs.length < count; seq += BigInt(AI_WINDOW_STEP)) {
    const needed = seq === 1n ? 1n : seq + BigInt(AI_WINDOW_SIZE - AI_WINDOW_STEP);
    if (lastSeq < needed) break;
    seqs.push(seq);
  }
  return seqs;
}

/** The windows that hold this message: one or two of those that exist, in order. */
export function windowsOfSeq(seq: bigint, lastSeq: bigint): bigint[] {
  const step = BigInt(AI_WINDOW_STEP);
  const last = ((seq - 1n) / step) * step + 1n;
  return last === 1n ? windowSeqs(lastSeq, 1n, 1) : windowSeqs(lastSeq, last - step, 2);
}

export function windowEnd(windowSeq: bigint): bigint {
  return windowSeq + BigInt(AI_WINDOW_SIZE - 1);
}

/** The chunks of these windows; a window without any text has none. `messages` are in seq order. */
export function buildChannelChunks(
  channelName: string,
  windows: readonly bigint[],
  messages: readonly WindowMessage[],
  model: string,
): SourceChunk[] {
  const head = { text: `#${oneLine(channelName)}`, messages: [] };
  const blocks = messageBlocks(messages);
  return windows.flatMap((windowSeq) =>
    chunkParts(
      model,
      windowSeq,
      blocks.filter(({ message: { seq } }) => seq >= windowSeq && seq <= windowEnd(windowSeq)),
      () => head,
    ),
  );
}
