// How a decision becomes chunks of the search index (UL-392): pure, as chunk-text.ts. A long body and
// its reason may not fit one row, so they go by paragraphs into parts that each begin with the title.
import { AI_EMBED_MAX_INPUT_CHARS } from '../ai-embedder.js';
import { chunkHash, oneLine, type SourceChunk } from './chunk-text.js';

export interface IndexedDecision {
  title: string;
  body: string;
  status: string;
  /** Why it replaces an earlier one; null when it replaces none. */
  supersedeReason: string | null;
  updatedAt: Date;
}

export function buildDecisionChunks(decision: IndexedDecision, model: string): SourceChunk[] {
  const head = `Decision · ${oneLine(decision.title)} · ${decision.status}`;
  const reason = decision.supersedeReason?.trim() ?? '';
  const room = AI_EMBED_MAX_INPUT_CHARS - head.length - 1;
  const pieces = [decision.body, reason === '' ? '' : `Replaces an earlier decision: ${reason}`]
    .flatMap((text) => text.split(/\n\s*\n/))
    .flatMap((paragraph) => slices(paragraph.trim(), room));
  const parts: string[] = [];
  for (const piece of pieces) {
    const last = parts.at(-1);
    if (last !== undefined && last.length + 2 + piece.length <= room) {
      parts[parts.length - 1] = `${last}\n\n${piece}`;
    } else {
      parts.push(piece);
    }
  }
  return (parts.length === 0 ? [''] : parts).map((text, part) => {
    const content = text === '' ? head : `${head}\n${text}`;
    return {
      windowSeq: 0n,
      part,
      messageIds: [],
      content,
      contentHash: chunkHash(model, [], content),
      sourceUpdatedAt: decision.updatedAt,
    };
  });
}

/** `text` in pieces of at most `max` characters, never half of a surrogate pair; none when empty. */
function slices(text: string, max: number): string[] {
  const pieces: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + max, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}
