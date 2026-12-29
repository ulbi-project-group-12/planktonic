// UL-398: how much of an answer the parser is given, and how often. It is slow on some texts. A file
// of its own: the spy records every call, which the random tests of the cleaning must not pay for.
import { fromMarkdown } from 'mdast-util-from-markdown';
import { describe, expect, it, vi } from 'vitest';
import { MAX_PARSED_CHARS, parseMarkdown } from './ai-answer-code.js';
import { AI_ANSWER_MAX_CHARS, cleanAnswerText } from './ai-answer-text.js';
import { numberSources } from './ai-source-prompt.js';

vi.mock('mdast-util-from-markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('mdast-util-from-markdown')>();
  return { ...actual, fromMarkdown: vi.fn(actual.fromMarkdown) };
});

const prompt = numberSources(
  [1, 2, 3].map((n) => ({
    ref: { type: 'MESSAGE', id: `00000000-0000-7000-8000-00000000000${String(n)}` },
    data: { text: 'a' },
  })),
);
const clean = (text: string) => cleanAnswerText(text, prompt).text;

/** What the parser is given while `text` is cleaned. */
function parsed(text: string): string[] {
  vi.mocked(fromMarkdown).mockClear();
  clean(text);
  return vi.mocked(fromMarkdown).mock.calls.map(([read]) => String(read));
}

describe('cleanAnswerText: the parser', () => {
  const BLOCK = '- a\n  ```\n  x[1, 2]\n  ```\n';

  it.each<[string, string | string[]]>([
    ...[1_300, 1_900, 3_950].flatMap((n) =>
      ['>', '> ', '1. ', '- '].map((marker): [string, string] => [
        `${String(n)} of ${marker}`,
        `${marker.repeat(n)}a`,
      ]),
    ),
    ['nesting by indentation', Array.from({ length: 60 }, (_, n) => `${' '.repeat(2 * n)}- a`)],
    ['nesting by tabs', Array.from({ length: 30 }, (_, n) => `${'\t'.repeat(n)}- a`)],
    ['emphasis runs', '_a*'.repeat(1_300)],
  ])('cleans the old way, without the parser, a block beside %s', (_name, rest) => {
    const answer = `${BLOCK}\n${[rest].flat().join('\n')}`;
    expect(parsed(answer)).toEqual([]);
    // As text: the fence goes and its brackets are markers.
    expect(clean(answer)).toMatch(/^- a\n {2}\n {2}x\[1\]\[2\]/);
  });

  it('parses a text nested as answers are', () => {
    const answer = `${'> - '.repeat(5)}a\n\n${BLOCK}`;
    expect(parsed(answer)).toHaveLength(3);
  });

  it('gives the parser no more than its limit', () => {
    const answer = `${BLOCK}\n${'a\n'.repeat(5_000)}`;
    const reads = parsed(answer);
    expect(reads.length).toBeGreaterThan(0);
    expect(Math.max(...reads.map((read) => read.length))).toBeLessThanOrEqual(MAX_PARSED_CHARS);
    expect(parseMarkdown('a'.repeat(MAX_PARSED_CHARS + 1))).toBeNull();
  });

  it('uses the parser three times at most, however often the text has to shrink', () => {
    // Cut in the middle, the last block is text, which grows: it is cut again.
    const answer = `${BLOCK}\n\`\`\`\n${'[1,2]'.repeat(1_000)}\n\`\`\``;
    expect(parsed(answer)).toHaveLength(3);
    expect(clean(answer).length).toBeLessThanOrEqual(AI_ANSWER_MAX_CHARS);
  });
});
