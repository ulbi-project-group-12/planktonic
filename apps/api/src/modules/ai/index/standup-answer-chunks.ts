// How a standup answer becomes a chunk of the search index (UL-392): pure, as chunk-text.ts.
import { AI_EMBED_MAX_INPUT_CHARS } from '../ai-embedder.js';
import { chunkHash, oneLine, type SourceChunk } from './chunk-text.js';

export interface IndexedStandupAnswer {
  messageId: string;
  /** `YYYY-MM-DD` of the standup day. */
  localDate: string;
  authorName: string;
  /** The plain text of the reply, the questions included. */
  text: string;
  updatedAt: Date;
}

/** Always one row. It names its reply, so a deletion of the reply takes it out. */
export function buildStandupAnswerChunk(answer: IndexedStandupAnswer, model: string): SourceChunk {
  const head = `Standup ${answer.localDate} · ${oneLine(answer.authorName)}`;
  const text = keepEnds(answer.text.trim(), AI_EMBED_MAX_INPUT_CHARS - head.length - 1);
  const content = `${head}\n${text}`;
  const messageIds = [answer.messageId];
  return {
    windowSeq: 0n,
    part: 0,
    messageIds,
    content,
    contentHash: chunkHash(model, messageIds, content),
    sourceUpdatedAt: answer.updatedAt,
  };
}

/**
 * At most `max` characters. A long answer loses its middle, not its end: the last question of a
 * standup is usually the one about what blocks.
 */
function keepEnds(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - 3) / 2);
  const start = text.slice(0, half).replace(/[\uD800-\uDBFF]$/, '');
  const end = text.slice(-half).replace(/^[\uDC00-\uDFFF]/, '');
  return `${start}\n…\n${end}`;
}
