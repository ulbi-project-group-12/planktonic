// How messages become the text of the search index, whatever they were cut from (UL-387, UL-390):
// pure, so that the first build and the check inside the write transaction give the same text and the
// same hash.
import { createHash } from 'node:crypto';
import { AI_EMBED_MAX_INPUT_CHARS } from '../ai-embedder.js';
import { messagePlainText } from '../../messages/message-plain-text.js';

/** What one message may add to a chunk; full-text search covers the rest. */
export const AI_CHUNK_MESSAGE_CHARS = 2_000;

/** Bump it when the text of any source changes shape: every chunk then counts as changed. */
export const AI_CHUNK_TEXT_VERSION = 1;

const NAME_CHARS = 100;

/** A live message, as stored. */
export interface ChunkMessage {
  id: string;
  authorName: string;
  bodyText: string;
  /** Raw Markdown of a forwarded message; null too when its source may not be indexed. */
  forwardedBody: string | null;
  createdAt: Date;
  editedAt: Date | null;
}

/** One row of the index before it has a vector. */
export interface SourceChunk {
  /** The first number of the piece of its source: of a channel window or a block of a thread. */
  windowSeq: bigint;
  part: number;
  /** Every message whose text is in `content`: a deletion finds its rows by them. */
  messageIds: string[];
  content: string;
  contentHash: string;
  sourceUpdatedAt: Date;
}

export interface MessageBlock<Message extends ChunkMessage = ChunkMessage> {
  message: Message;
  text: string;
}

/** What a part begins with, and the messages whose text is in it. */
export interface ChunkHead {
  text: string;
  messages: readonly ChunkMessage[];
}

/** Author, time and text of each message, at most `maxChars` of the text; none without a text. */
export function messageBlocks<Message extends ChunkMessage>(
  messages: readonly Message[],
  maxChars = AI_CHUNK_MESSAGE_CHARS,
): MessageBlock<Message>[] {
  return messages.flatMap((message) => {
    const text = messageText(message, maxChars);
    if (text === '') return [];
    const time = message.createdAt.toISOString().slice(0, 16).replace('T', ' ');
    return [{ message, text: `${oneLine(message.authorName)} · ${time}\n${text}` }];
  });
}

/**
 * The chunks of one piece: as many blocks to a part as the embedder takes, none without a block. A
 * head and the longest block must fit together.
 */
export function chunkParts(
  model: string,
  windowSeq: bigint,
  blocks: readonly MessageBlock[],
  headOf: (part: number) => ChunkHead,
): SourceChunk[] {
  const parts: MessageBlock[][] = [];
  let length = 0;
  for (const block of blocks) {
    const current = parts.at(-1);
    // Two characters for the blank line between messages.
    if (current && length + 2 + block.text.length <= AI_EMBED_MAX_INPUT_CHARS) {
      current.push(block);
      length += 2 + block.text.length;
    } else {
      length = headOf(parts.length).text.length + 1 + block.text.length;
      parts.push([block]);
    }
  }
  return parts.map((part, index) => {
    const head = headOf(index);
    const content = `${head.text}\n${part.map(({ text }) => text).join('\n\n')}`;
    const messages = [...head.messages, ...part.map(({ message }) => message)];
    const messageIds = messages.map(({ id }) => id);
    return {
      windowSeq,
      part: index,
      messageIds,
      content,
      contentHash: chunkHash(model, messageIds, content),
      sourceUpdatedAt: new Date(
        Math.max(...messages.map(({ editedAt, createdAt }) => (editedAt ?? createdAt).getTime())),
      ),
    };
  });
}

/** The ids count too: two equal messages of one minute give the same text and different ids. */
export function chunkHash(model: string, messageIds: readonly string[], content: string): string {
  return createHash('sha256')
    .update([String(AI_CHUNK_TEXT_VERSION), model, messageIds.join(','), content].join('\n'))
    .digest('hex');
}

export function oneLine(name: string): string {
  return cut(name.replaceAll(/\s+/g, ' ').trim(), NAME_CHARS);
}

function messageText({ bodyText, forwardedBody }: ChunkMessage, maxChars: number): string {
  const forwarded = forwardedBody === null ? '' : messagePlainText(forwardedBody).trim();
  const text = [bodyText.trim(), forwarded].filter((part) => part !== '').join('\n');
  return cut(text, maxChars);
}

/** At most `max` characters, never half of a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = text.slice(0, max - 1);
  return `${/[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept}…`;
}
