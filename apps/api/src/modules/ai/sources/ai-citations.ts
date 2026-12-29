import type { AiCitation } from '@app/contracts';
import type { AiSourceRef } from './ai-source-prompt.js';

/** A citation as a handler stores it: a pointer with no text or link, closed until a read. */
export function storedCitation(n: number, { type, id }: AiSourceRef): AiCitation {
  return { n, sourceType: type, sourceId: id, state: 'NO_ACCESS' };
}

/**
 * The numbers a model named, as citations: only those of this prompt's sources (`byNumber` of
 * `numberSources`), each once, in the order of first use. Some models send `"3"` for `3`; anything
 * else that is not a number of the list is dropped.
 */
export function checkedCitations(
  numbers: readonly unknown[],
  byNumber: ReadonlyMap<number, AiSourceRef>,
): AiCitation[] {
  const cited = new Map<number, AiCitation>();
  for (const value of numbers) {
    const n = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
    if (typeof n !== 'number') continue;
    const ref = byNumber.get(n);
    // A key set again keeps its first place.
    if (ref) cited.set(n, storedCitation(n, ref));
  }
  return [...cited.values()];
}
