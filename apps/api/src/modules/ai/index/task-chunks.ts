// How a task becomes a chunk of the search index (UL-391): pure, as chunk-text.ts. A task's title,
// description and blocked reason are short enough (contracts) for one part.
import { chunkHash, oneLine, type SourceChunk } from './chunk-text.js';

export interface IndexedTask {
  /** `WEB-12`. */
  key: string;
  title: string;
  /** The name of its column: what a reader calls its status. */
  column: string;
  blockedReason: string | null;
  description: string;
  updatedAt: Date;
}

export function buildTaskChunk(task: IndexedTask, model: string): SourceChunk {
  const blocked = task.blockedReason?.trim() ?? '';
  const content = [
    `${task.key} · ${oneLine(task.title)} · ${oneLine(task.column)}`,
    blocked === '' ? '' : `Blocked: ${blocked}`,
    task.description.trim(),
  ]
    .filter((line) => line !== '')
    .join('\n');
  return {
    windowSeq: 0n,
    part: 0,
    messageIds: [],
    content,
    contentHash: chunkHash(model, [], content),
    sourceUpdatedAt: task.updatedAt,
  };
}
