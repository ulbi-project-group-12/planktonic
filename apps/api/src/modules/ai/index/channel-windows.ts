// How a channel becomes chunks of the search index (UL-387): pure, so that the first build and the
// check inside the write transaction give the same text and the same hash.
import { createHash } from 'node:crypto';
import { AI_EMBED_MAX_INPUT_CHARS } from '../ai-embedder.js';
import { messagePlainText } from '../../messages/message-plain-text.js';

/**
 * Windows are a fixed grid on the channel's `seq`: window k covers seq 10k+1 … 10k+20 and is named
 * by its first seq. `seq` has no gaps and a deleted message keeps its number, so a message never
 * moves to another window: a new one changes the newest window only, an edit or a deletion at most
 * two.
 */
export const AI_WINDOW_SIZE = 20;
export const AI_WINDOW_STEP = 10;

/** What one message may add to a chunk; full-text search covers the rest. */
export const AI_CHUNK_MESSAGE_CHARS = 2_000;

/** Bump it when the text below changes shape: every window then counts as changed. */
export const AI_CHUNK_TEXT_VERSION = 1;

const NAME_CHARS = 100;

/** A live message of the channel feed, as stored. */
export interface WindowMessage {
  id: string;
  seq: bigint;
  authorName: string;
  bodyText: string;
  /** Raw Markdown of a forwarded message; null too when its source may not be indexed. */
  forwardedBody: string | null;
  createdAt: Date;
  editedAt: Date | null;
}

export interface ChannelChunk {
  windowSeq: bigint;
  part: number;
  /** The messages whose text is in `content`, in `seq` order. */
  messageIds: string[];
  content: string;
  contentHash: string;
  sourceUpdatedAt: Date;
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
): ChannelChunk[] {
  const head = `#${oneLine(channelName)}`;
  const blocks = messages.flatMap((message) => {
    const text = messageText(message);
    if (text === '') return [];
    const time = message.createdAt.toISOString().slice(0, 16).replace('T', ' ');
    return [{ message, text: `${oneLine(message.authorName)} · ${time}\n${text}` }];
  });

  return windows.flatMap((windowSeq) => {
    const parts: (typeof blocks)[] = [];
    let length = 0;
    for (const block of blocks) {
      if (block.message.seq < windowSeq || block.message.seq > windowEnd(windowSeq)) continue;
      const current = parts.at(-1);
      // Two characters for the blank line between messages.
      if (current && length + 2 + block.text.length <= AI_EMBED_MAX_INPUT_CHARS) {
        current.push(block);
        length += 2 + block.text.length;
      } else {
        parts.push([block]);
        length = head.length + 1 + block.text.length;
      }
    }
    return parts.map((part, index) => {
      const content = `${head}\n${part.map(({ text }) => text).join('\n\n')}`;
      const messageIds = part.map(({ message }) => message.id);
      return {
        windowSeq,
        part: index,
        messageIds,
        content,
        contentHash: chunkHash(model, messageIds, content),
        sourceUpdatedAt: new Date(
          Math.max(...part.map(({ message }) => (message.editedAt ?? message.createdAt).getTime())),
        ),
      };
    });
  });
}

/** The ids count too: two equal messages of one minute give the same text and different ids. */
export function chunkHash(model: string, messageIds: readonly string[], content: string): string {
  return createHash('sha256')
    .update([String(AI_CHUNK_TEXT_VERSION), model, messageIds.join(','), content].join('\n'))
    .digest('hex');
}

function messageText({ bodyText, forwardedBody }: WindowMessage): string {
  const forwarded = forwardedBody === null ? '' : messagePlainText(forwardedBody).trim();
  const text = [bodyText.trim(), forwarded].filter((part) => part !== '').join('\n');
  return cut(text, AI_CHUNK_MESSAGE_CHARS);
}

function oneLine(name: string): string {
  return cut(name.replaceAll(/\s+/g, ' ').trim(), NAME_CHARS);
}

/** At most `max` characters, never half of a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = text.slice(0, max - 1);
  return `${/[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept}…`;
}
