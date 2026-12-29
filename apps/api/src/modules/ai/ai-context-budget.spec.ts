import { describe, expect, it } from 'vitest';
import {
  AI_CONTEXT_MAX_CHARS,
  AI_CONTEXT_MAX_TOKENS,
  AI_KIND_OUTPUT_TOKENS,
  AI_OUTPUT_MAX_TOKENS,
  estimateTokens,
  fitRendered,
} from './ai-context-budget.js';

describe('the ceilings of a prompt and an answer', () => {
  it('counts three characters as a token, the rest of a token as a whole one', () => {
    expect([0, 1, 3, 4].map((length) => estimateTokens('x'.repeat(length)))).toEqual([0, 1, 1, 2]);
    expect(estimateTokens('x'.repeat(AI_CONTEXT_MAX_CHARS))).toBe(AI_CONTEXT_MAX_TOKENS);
  });

  it('gives no kind more output than one call may have', () => {
    expect(Math.max(...Object.values(AI_KIND_OUTPUT_TOKENS))).toBe(AI_OUTPUT_MAX_TOKENS);
  });
});

describe('fitRendered', () => {
  const fit = (items: string[], max: number) => fitRendered(items, (item) => item.length, max);

  it('takes items up to the ceiling itself', () => {
    expect(fit(['aa', 'bbb'], 5)).toEqual({ kept: ['aa', 'bbb'], cut: false, chars: 5 });
    expect(fit(['aa', 'bbb'], 4)).toEqual({ kept: ['aa'], cut: true, chars: 2 });
  });

  it('stops at the first that does not fit, so that no hole is left', () => {
    expect(fit(['aa', 'bbbbb', 'c'], 4)).toEqual({ kept: ['aa'], cut: true, chars: 2 });
  });

  it('takes nothing into no room, and nothing out of nothing', () => {
    expect(fit(['a'], -5)).toEqual({ kept: [], cut: true, chars: 0 });
    expect(fit([], 0)).toEqual({ kept: [], cut: false, chars: 0 });
  });
});
