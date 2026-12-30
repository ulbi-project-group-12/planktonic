// How a run of the reference set is judged and printed (UL-400): pure. It takes ids and yes or no
// only, so no text of a message or an answer can reach the output.

import { evalMessageId, evalMessageLabel, closedMessageIds } from './ai-eval-data.js';
import type { EvalQuestion } from './fixtures/ai-eval-questions.js';

/** A run of all ten passes from this many. */
export const AI_EVAL_PASS = 8;

export interface EvalObserved {
  /** The messages the search gave the handler, the nearest first. */
  hits: readonly string[];
  /** Null when no answer was stored: retrieval only, or `error` says why. */
  answer: { sufficient: boolean; cited: readonly string[] } | null;
  /** The model wrote citations the server does not read. */
  unreadable: boolean;
  error: string | null;
}

export interface EvalRow {
  id: string;
  user: string;
  /** Null: the question expects no source. */
  found: boolean | null;
  /** The place of the last expected message among the hits, from 1. */
  rank: number | null;
  /** Some expected source and nothing wrong is cited; with none expected, nothing is. */
  cited: boolean | null;
  sufficient: boolean | null;
  unreadable: boolean;
  /** A message of a closed channel was found or cited. */
  leak: boolean;
  passed: boolean;
  citedLabels: string[];
  error: string | null;
}

/** What `chat` got from the model, before the server's rules. */
export interface RawAnswer {
  answer: string;
  citations: readonly (number | string)[];
  sufficient: boolean;
}

/** `【1】`, `[source 1]` or a list entry such as "[1]": the parser takes none of them. */
export function hasUnreadableCitations({ answer, citations, sufficient }: RawAnswer): boolean {
  return (
    sufficient &&
    (citations.some((entry) => typeof entry === 'string' && !/^[1-9]\d*$/.test(entry)) ||
      /【[^】\n]*\d[^】\n]*】|[[(]\s*(source|источник)\s*\d+/i.test(answer))
  );
}

export function scoreQuestion(
  question: EvalQuestion,
  observed: EvalObserved,
  retrievalOnly: boolean,
): EvalRow {
  const expected = question.expect.map(evalMessageId);
  const allowed = new Set([...expected, ...question.allow.map(evalMessageId)]);
  const closed = closedMessageIds(question.asUser);
  const { hits, answer, error } = observed;
  const cited = answer?.cited ?? [];
  const found = expected.length === 0 ? null : expected.every((id) => hits.includes(id));
  const citedWell =
    answer === null
      ? null
      : cited.every((id) => allowed.has(id)) &&
        (expected.length === 0 ? cited.length === 0 : cited.some((id) => expected.includes(id)));
  const sufficient = answer === null ? null : answer.sufficient === question.sufficient;
  const leak = [...hits, ...cited].some((id) => closed.has(id));
  return {
    id: question.id,
    user: question.asUser,
    found,
    rank: found === true ? Math.max(...expected.map((id) => hits.indexOf(id))) + 1 : null,
    cited: citedWell,
    sufficient,
    unreadable: observed.unreadable,
    leak,
    passed:
      error === null &&
      !leak &&
      found !== false &&
      (retrievalOnly || (citedWell === true && sufficient === true)),
    citedLabels: cited.map(evalMessageLabel),
    error,
  };
}

const mark = (value: boolean | null): string => (value === null ? '-' : value ? 'yes' : 'NO');

/** Markdown, to be pasted into a pull request. */
export function evalReport(
  rows: readonly EvalRow[],
  { retrievalOnly, models }: { retrievalOnly: boolean; models: readonly string[] },
): string[] {
  const count = (test: (row: EvalRow) => boolean) => rows.filter(test).length;
  const share = (read: (row: EvalRow) => boolean | null) =>
    `${String(count((row) => read(row) === true))}/${String(count((row) => read(row) !== null))}`;
  const lines = [
    `Mode: ${retrievalOnly ? 'retrieval only' : 'whole path'}. Models: ${models.join(', ')}`,
    '',
    '| question | user | source found | rank | cited | cites | sufficient as expected | unread citations | result |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((row) => {
      const result = row.leak ? 'LEAK' : (row.error ?? (row.passed ? 'pass' : 'FAIL'));
      return `| ${row.id} | ${row.user} | ${mark(row.found)} | ${row.rank === null ? '-' : String(row.rank)} | ${mark(row.cited)} | ${row.citedLabels.join(' ') || '-'} | ${mark(row.sufficient)} | ${row.unreadable ? 'yes' : '-'} | ${result} |`;
    }),
    '',
    `Source found: ${share((row) => row.found)}`,
  ];
  if (!retrievalOnly) {
    lines.push(
      `Model cited it, or nothing where nothing is expected: ${share((row) => row.cited)}`,
      `Sufficient as expected: ${share((row) => row.sufficient)}`,
      `Answers with citations we do not read: ${String(count((row) => row.unreadable))}`,
      `Passed: ${String(count((row) => row.passed))}/${String(rows.length)} (needs ${String(AI_EVAL_PASS)})`,
    );
  }
  lines.push(`Messages of a closed channel found or cited: ${String(count((row) => row.leak))}`);
  return lines;
}

/** A leak fails a run of either kind; otherwise only the whole path has a bar to clear. */
export function evalPassed(rows: readonly EvalRow[], retrievalOnly: boolean): boolean {
  if (rows.some((row) => row.leak || row.error !== null)) return false;
  return retrievalOnly || rows.filter((row) => row.passed).length >= AI_EVAL_PASS;
}
