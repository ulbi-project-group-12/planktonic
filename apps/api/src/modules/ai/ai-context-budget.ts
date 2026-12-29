import type { AiKind } from '@app/contracts';

/**
 * The one ceiling of a prompt, everything in it counted: the rules, the lists and the sources
 * (UL-386). `AiProvider` sends nothing larger; a handler fits its sources under it first.
 */
export const AI_CONTEXT_MAX_TOKENS = 7_000;

/**
 * Rough on purpose: the tokenizer depends on the model, and the real numbers come from the
 * provider's `usage`. English takes about four characters a token, Russian about three.
 */
const CHARS_PER_TOKEN = 3;

export const AI_CONTEXT_MAX_CHARS = AI_CONTEXT_MAX_TOKENS * CHARS_PER_TOKEN;

/** The most output one call may ask for; `AiProvider` lowers a higher number to it. */
export const AI_OUTPUT_MAX_TOKENS = 6_000;

/**
 * What one call of a kind may write, a reasoning model's thinking included. A handler passes it as
 * `maxOutputTokens`, and the budget reserves it (`AI_KIND_RESERVE_TOKENS`).
 */
export const AI_KIND_OUTPUT_TOKENS = {
  CATCHUP: 3_000,
  QA: 3_000,
  // Ten tasks with descriptions.
  TASKS: AI_OUTPUT_MAX_TOKENS,
  PROJECT_SUMMARY: 3_000,
  WEEKLY: 3_000,
  STANDUP: 3_000,
  DECISION: 3_000,
} as const satisfies Record<AiKind, number>;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * The first of `items` that fit into `maxChars` together, and whether some were left
 * out. Give them in the order of importance: it stops at the first that does not fit, so what is
 * missing is one piece at the end, and an item is taken whole or not at all. `sizeOf` is
 * the length of the item as it stands in the prompt, its separator included: escapes, names and tags
 * take room too.
 */
export function fitRendered<T>(
  items: readonly T[],
  sizeOf: (item: T) => number,
  maxChars: number,
): { kept: T[]; cut: boolean; chars: number } {
  const kept: T[] = [];
  let chars = 0;
  for (const item of items) {
    const size = sizeOf(item);
    if (chars + size > maxChars) break;
    chars += size;
    kept.push(item);
  }
  return { kept, cut: kept.length < items.length, chars };
}
