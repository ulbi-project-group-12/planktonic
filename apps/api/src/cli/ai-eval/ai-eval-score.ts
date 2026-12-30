// How a run of the reference set is judged and printed (UL-400): pure. It takes ids and yes or no
// only, so no text of a message or an answer can reach the output.

import { spentTokens } from '../../modules/ai/ai-failure.js';
import { isQaCandidate } from '../../modules/ai/handlers/qa.prompt.js';
import type { AiRetrievalHit } from '../../modules/ai/retrieval/ai-retrieval.repository.js';
import { evalMessageId, evalMessageLabel, closedMessageIds } from './ai-eval-data.js';
import type { EvalQuestion } from './fixtures/ai-eval-questions.js';

/** A run of all ten passes from this many. */
export const AI_EVAL_PASS = 8;

/**
 * A source counts as found among this many hits of the search. The eval chat has about a dozen
 * index windows and the search returns up to 30, so "among all hits" could hardly fail.
 */
export const AI_EVAL_TOP_HITS = 5;

export interface EvalObserved {
  /** The hits the search gave the handler, the best first: the messages of each. */
  hits: readonly (readonly string[])[];
  /** Every message the search returned, those the handler drops as too far included. */
  returned: readonly string[];
  /** Null when no answer was stored: retrieval only, or `error` says why. */
  answer: { sufficient: boolean; cited: readonly string[] } | null;
  /** The model wrote citations the server does not read. */
  unreadable: boolean;
  error: string | null;
}

export interface EvalRow {
  id: string;
  user: string;
  /** Among the first AI_EVAL_TOP_HITS; null: the question expects no source. */
  found: boolean | null;
  /** The hit that brings the last expected message, from 1, however far. */
  rank: number | null;
  /** Some expected source and nothing wrong is cited; with none expected, nothing is. */
  cited: boolean | null;
  sufficient: boolean | null;
  unreadable: boolean;
  /** Cited messages beside the expected ones, allowed or not; null without an answer. */
  extra: number | null;
  /** A message of a closed channel was found or cited. */
  leak: boolean;
  passed: boolean;
  citedLabels: string[];
  error: string | null;
}

/** What a search showed: the hits `QaHandler` takes, by its rule, and all that came back. */
export function seenHits(
  hits: readonly Pick<AiRetrievalHit, 'distance' | 'matchesText' | 'messageIds'>[],
): Pick<EvalObserved, 'hits' | 'returned'> {
  return {
    hits: hits.filter(isQaCandidate).map(({ messageIds }) => messageIds),
    returned: hits.flatMap(({ messageIds }) => messageIds),
  };
}

/**
 * The handler's search, listened to. A second attempt searches again: the hits are those of the last
 * one, while everything any attempt got back stays, so that a leak of the first one is not lost.
 */
export function listenedSearch<R, H extends Parameters<typeof seenHits>[0]>(
  search: (request: R) => Promise<H>,
  seen: Pick<EvalObserved, 'hits' | 'returned'>,
): (request: R) => Promise<H> {
  return async (request) => {
    const hits = await search(request);
    const { hits: taken, returned } = seenHits(hits);
    seen.hits = taken;
    seen.returned = [...seen.returned, ...returned];
    return hits;
  };
}

/** The models and the chat tokens of a run, those of paid answers that ended in an error too. */
export class EvalSpend {
  readonly models = new Set<string>();
  tokensIn = 0;
  tokensOut = 0;

  async count<T extends { model: string; tokensIn: number; tokensOut: number }>(
    call: Promise<T>,
  ): Promise<T> {
    try {
      const answer = await call;
      this.add(answer);
      return answer;
    } catch (error) {
      this.add(spentTokens(error));
      throw error;
    }
  }

  private add({
    model,
    tokensIn,
    tokensOut,
  }: {
    model: string | null;
    tokensIn: number;
    tokensOut: number;
  }): void {
    if (model !== null) this.models.add(model);
    this.tokensIn += tokensIn;
    this.tokensOut += tokensOut;
  }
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
      /【[^】\n]*\d[^】\n]*】|[[(]\s*(source|\u0438\u0441\u0442\u043e\u0447\u043d\u0438\u043a)\s*\d+/i.test(
        answer,
      ))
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
  const { hits, returned, answer, error } = observed;
  const cited = answer?.cited ?? [];
  // From 1; 0: in no hit.
  const places = expected.map((id) => hits.findIndex((hit) => hit.includes(id)) + 1);
  const rank = places.length === 0 || places.includes(0) ? null : Math.max(...places);
  const found = expected.length === 0 ? null : rank !== null && rank <= AI_EVAL_TOP_HITS;
  const citedWell =
    answer === null
      ? null
      : cited.every((id) => allowed.has(id)) &&
        (expected.length === 0 ? cited.length === 0 : cited.some((id) => expected.includes(id)));
  const sufficient = answer === null ? null : answer.sufficient === question.sufficient;
  const leak = [...returned, ...cited].some((id) => closed.has(id));
  return {
    id: question.id,
    user: question.asUser,
    found,
    rank,
    cited: citedWell,
    sufficient,
    unreadable: observed.unreadable,
    extra: answer === null ? null : cited.filter((id) => !expected.includes(id)).length,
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
  const extras = rows.flatMap(({ extra }) => extra ?? []);
  const average = extras.reduce((sum, extra) => sum + extra, 0) / extras.length;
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
    `Source found in the first ${String(AI_EVAL_TOP_HITS)} hits: ${share((row) => row.found)}`,
  ];
  if (!retrievalOnly) {
    lines.push(
      `Model cited it, or nothing where nothing is expected: ${share((row) => row.cited)}`,
      `Cited beside the expected messages, average per answer: ${extras.length === 0 ? '-' : average.toFixed(1)}`,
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
