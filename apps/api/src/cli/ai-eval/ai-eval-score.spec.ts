import { describe, expect, it } from 'vitest';
import { AiResponseInvalidError } from '../../modules/ai/ai-errors.js';
import { EVAL_MESSAGES, evalMessageId, evalMessageLabel } from './ai-eval-data.js';
import {
  type EvalObserved,
  evalPassed,
  evalReport,
  EvalSpend,
  hasUnreadableCitations,
  listenedSearch,
  scoreQuestion,
  seenHits,
} from './ai-eval-score.js';
import { EVAL_QUESTIONS, type EvalQuestion } from './fixtures/ai-eval-questions.js';

const files: EvalQuestion = {
  id: 'q02',
  asUser: 'B',
  question: 'where are the files',
  expect: ['files-new'],
  allow: ['files-old'],
  sufficient: true,
};
const nothing: EvalQuestion = { ...files, id: 'q10', expect: [], allow: [], sufficient: false };
const right = evalMessageId('files-new');
const old = evalMessageId('files-old');
const other = evalMessageId('queue-why');
const secret = evalMessageId('audit-vendor');

/** One hit per message, in this order. */
const observed = (
  ids: string[],
  cited: string[] = [],
  sufficient = cited.length > 0,
): EvalObserved => ({
  hits: ids.map((id) => [id]),
  returned: ids,
  answer: { sufficient, cited },
  unreadable: false,
  error: null,
});

describe('scoreQuestion (UL-400)', () => {
  it('passes a found and cited source, an allowed one beside it', () => {
    const row = scoreQuestion(files, observed([other, right, old], [right, old]), false);
    expect(row).toMatchObject({ found: true, rank: 2, cited: true, sufficient: true });
    expect(row.passed).toBe(true);
    expect(row.citedLabels).toEqual(['files-new', 'files-old']);
  });

  it('finds a source in the first five hits only, and tells the place of a farther one', () => {
    const at = (place: number) => [...Array<string>(place - 1).fill(other), right];
    expect(scoreQuestion(files, observed(at(5), [right]), false)).toMatchObject({
      found: true,
      rank: 5,
      passed: true,
    });
    expect(scoreQuestion(files, observed(at(6), [right]), false)).toMatchObject({
      found: false,
      rank: 6,
      passed: false,
    });
  });

  it.each([
    ['the source was not found', observed([old], [right]), { found: false }],
    ['only the allowed one is cited', observed([right, old], [old]), { cited: false }],
    ['a wrong one is cited too', observed([right], [right, other]), { cited: false }],
    ['the data was said not to answer', observed([right]), { sufficient: false, cited: false }],
  ])('fails when %s', (_case, seen, expected) => {
    expect(scoreQuestion(files, seen, false)).toMatchObject({ ...expected, passed: false });
  });

  it('takes a neighbour about the same matter in the reference set, and no other one (UL-1088)', () => {
    const backups = EVAL_QUESTIONS.find(({ id }) => id === 'q05')!;
    const source = evalMessageId('backup');
    const citing = (key: string) => {
      const cited = [source, evalMessageId(key)];
      return scoreQuestion(backups, observed(cited, cited), false);
    };
    expect(citing('backup-restored')).toMatchObject({ cited: true, passed: true, extra: 1 });
    // The same channel and near it, about another thing.
    expect(citing('deploy-root')).toMatchObject({ cited: false, passed: false, extra: 1 });
  });

  it.each([
    ['q01', 'app-backend:21'],
    ['q01', 'app-backend:22'],
    ['q03', 'app-backend:14'],
    ['q03', 'app-backend:15'],
    ['q04', 'app-web:20'],
    ['q04', 'app-web:21'],
  ])('fails %s citing %s, true but not asked for (UL-1088)', (id, label) => {
    const question = EVAL_QUESTIONS.find((one) => one.id === id)!;
    const beside = EVAL_MESSAGES.find((one) => evalMessageLabel(one.id) === label)!.id;
    const cited = [...question.expect.map(evalMessageId), beside];
    const row = scoreQuestion(question, observed(cited, cited), false);
    expect(row).toMatchObject({ found: true, cited: false, passed: false });
  });

  it('wants no citation and "not enough" where nothing answers', () => {
    expect(scoreQuestion(nothing, observed([other]), false).passed).toBe(true);
    expect(scoreQuestion(nothing, observed([other], [other]), false).passed).toBe(false);
    expect(scoreQuestion(nothing, observed([other], [], true), false).passed).toBe(false);
  });

  it.each([
    ['found', observed([secret])],
    ['cited', observed([], [secret], false)],
  ])('marks a message of a closed channel that was %s as a leak', (_case, seen) => {
    const row = scoreQuestion(nothing, seen, false);
    expect(row).toMatchObject({ leak: true, passed: false });
    expect(evalPassed([row], false)).toBe(false);
    expect(evalPassed([row], true)).toBe(false);
    // Its author may see it.
    expect(scoreQuestion({ ...nothing, asUser: 'A' }, seen, false).leak).toBe(false);
  });

  it('judges the search alone without an answer', () => {
    const seen: EvalObserved = {
      hits: [[right]],
      returned: [right],
      answer: null,
      unreadable: false,
      error: null,
    };
    expect(scoreQuestion(files, seen, true)).toMatchObject({ cited: null, passed: true });
    expect(scoreQuestion(files, { ...seen, hits: [] }, true).passed).toBe(false);
  });

  it('keeps a leak of the first attempt, and the hits of the second', async () => {
    const answers = [
      [{ distance: 0.2, matchesText: false, messageIds: [secret] }],
      [{ distance: 0.2, matchesText: false, messageIds: [other] }],
    ];
    const seen = { hits: [], returned: [] };
    const search = listenedSearch(() => Promise.resolve(answers.shift()!), seen);
    await search(undefined);
    await search(undefined);
    expect(seen.hits).toEqual([[other]]);
    expect(scoreQuestion(nothing, { ...observed([]), ...seen }, false).leak).toBe(true);
  });

  it('sees a leak in a hit the handler drops as too far', () => {
    const seen = seenHits([
      { distance: 0.2, matchesText: false, messageIds: [other] },
      { distance: 1.1, matchesText: false, messageIds: [secret] },
    ]);
    expect(seen.hits).toEqual([[other]]);
    const row = scoreQuestion(nothing, { ...observed([]), ...seen }, false);
    expect(row.leak).toBe(true);
  });

  it('counts a hit of the text branch, without a distance or a far one, as the handler does', () => {
    const { hits } = seenHits([
      { distance: null, matchesText: true, messageIds: [right] },
      { distance: 1.1, matchesText: true, messageIds: [other] },
    ]);
    expect(hits).toEqual([[right], [other]]);
  });
});

describe('evalPassed and evalReport', () => {
  const good = scoreQuestion(files, observed([right], [right]), false);
  const bad = scoreQuestion(files, observed([right]), false);
  const rows = (passed: number) =>
    Array.from({ length: 10 }, (_, index) => (index < passed ? good : bad));

  it('counts the tokens of an answer, of a failed one too', async () => {
    const spend = new EvalSpend();
    await spend.count(Promise.resolve({ model: 'a', tokensIn: 10, tokensOut: 2 }));
    const failed = new AiResponseInvalidError('schema', 'b', 7, 3);
    await expect(spend.count(Promise.reject(failed))).rejects.toBe(failed);
    await expect(spend.count(Promise.reject(new Error('down')))).rejects.toThrow('down');
    expect([...spend.models]).toEqual(['a', 'b']);
    expect([spend.tokensIn, spend.tokensOut]).toEqual([17, 5]);
  });

  it('asks for eight of ten and no error', () => {
    expect(evalPassed(rows(8), false)).toBe(true);
    expect(evalPassed(rows(7), false)).toBe(false);
    const failed = scoreQuestion(
      files,
      { ...observed([]), answer: null, error: 'ai.generation_failed' },
      false,
    );
    expect(evalPassed([...rows(9), failed], false)).toBe(false);
  });

  it('prints the average of the citations beside the expected ones (UL-1088)', () => {
    const line = (list: ReturnType<typeof scoreQuestion>[]) =>
      evalReport(list, { retrievalOnly: false, models: ['m'] }).find((one) =>
        one.startsWith('Cited beside'),
      );
    const two = scoreQuestion(files, observed([right], [right, old, other]), false);
    const unanswered = scoreQuestion(files, { ...observed([]), answer: null }, false);
    // Allowed and wrong ones both count; a question without an answer does not.
    expect(line([good, two, good, unanswered])).toBe(
      'Cited beside the expected messages, average per answer: 0.7',
    );
    expect(line([unanswered])).toBe('Cited beside the expected messages, average per answer: -');
  });

  it('prints a row per question and counts each column by itself', () => {
    const lines = evalReport(rows(7), { retrievalOnly: false, models: ['m'] });
    expect(lines.filter((line) => line.startsWith('| q'))).toHaveLength(11);
    expect(lines).toContain('Source found in the first 5 hits: 10/10');
    expect(lines).toContain('Sufficient as expected: 7/10');
    expect(lines).toContain('Passed: 7/10 (needs 8)');
  });
});

describe('hasUnreadableCitations', () => {
  const answer = (text: string, citations: (number | string)[] = [1], sufficient = true) =>
    hasUnreadableCitations({ answer: text, citations, sufficient });

  it.each([
    'Small 【1】',
    'Small 【1†source】',
    'Small [source 1]',
    'Small (Source 2)',
    'Small [источник 1]',
  ])('counts %s', (text) => {
    expect(answer(text)).toBe(true);
  });

  it('counts a list entry that is no number', () => {
    expect(answer('Small [1]', ['[1]'])).toBe(true);
  });

  it('takes what the server reads, and an answer that says it has none', () => {
    expect(answer('Small [1][2]', [1, '2'])).toBe(false);
    expect(answer('Small 【1】', [], false)).toBe(false);
  });
});
