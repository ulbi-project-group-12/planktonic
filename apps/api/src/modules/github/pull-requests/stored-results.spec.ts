// The results of a commit's checks read again from the stored deliveries (UL-1033).
import { describe, expect, it } from 'vitest';
import { type CiSuites, ciStateOf, MAX_SUITES, mergeSuites } from './pull-request-status.js';
import { MAX_STORED_RESULTS, storedSuites, type StoredResult } from './stored-results.js';

const HEAD = 'a1';
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));

/** A delivery received in the second its suite finished in. */
const result = (conclusion: unknown, second: number, id = 1): StoredResult => ({
  payload: {
    repository: { id: 5 },
    check_suite: {
      id,
      head_sha: HEAD,
      conclusion,
      updated_at: at(second).toISOString(),
      pull_requests: [],
    },
  },
  receivedAt: at(second),
});
const merge = (results: StoredResult[], suites: CiSuites = {}) =>
  mergeSuites(suites, HEAD, storedSuites(HEAD, results));
const stateOf = (results: StoredResult[], suites?: CiSuites) =>
  ciStateOf(merge(results, suites), HEAD);
const repeat = (count: number, make: (index: number) => StoredResult) =>
  Array.from({ length: count }, (_, index) => make(index));

describe('the stored results of a commit', () => {
  it.each<[string, StoredResult[], ReturnType<typeof ciStateOf>]>([
    ['nothing stored', [], null],
    ['a pass', [result('success', 1)], 'SUCCESS'],
    ['a failure next to a later pass', [result('success', 2, 2), result('failure', 1)], 'FAILURE'],
    ['a re-run that passed', [result('success', 2), result('failure', 1)], 'SUCCESS'],
    [
      'a re-run received before the first run',
      [result('failure', 1), result('success', 2)],
      'SUCCESS',
    ],
    ['a suite without a result', [result(null, 2, 2), result('success', 1)], 'SUCCESS'],
    ['only a suite without a result', [result(null, 1)], null],
    ['one that cannot be parsed', [result(5, 2, 2), result('success', 1)], 'NEUTRAL'],
    ['no suite at all', [{ payload: { check_suite: null }, receivedAt: at(1) }], 'NEUTRAL'],
    ['one that cannot be parsed and a failure', [result(5, 2, 2), result('failure', 1)], 'FAILURE'],
  ])('%s', (_, results, state) => {
    const once = merge(results);
    expect(ciStateOf(once, HEAD)).toBe(state);
    expect(merge(results, once)).toEqual(once);
  });

  it('adds to the suites known already and leaves those of other commits', () => {
    const known: CiSuites = {
      [HEAD]: { 9: { conclusion: 'failure', updatedAt: at(1).toISOString() } },
      b2: { 8: { conclusion: 'success', updatedAt: at(1).toISOString() } },
    };
    const suites = merge([result('success', 2)], known);
    expect(ciStateOf(suites, HEAD)).toBe('FAILURE');
    expect(ciStateOf(suites, 'b2')).toBe('SUCCESS');
  });

  it('is never SUCCESS from the limit of the read on, also after a later pass', () => {
    // One suite many times, so that the limit of the suites is far.
    const runs = (count: number) => repeat(count, (index) => result('success', count - index));
    expect(stateOf(runs(MAX_STORED_RESULTS - 1))).toBe('SUCCESS');
    const full = merge(runs(MAX_STORED_RESULTS));
    expect(ciStateOf(full, HEAD)).toBe('NEUTRAL');
    expect(stateOf([result('success', 999, 2)], full)).toBe('NEUTRAL');
    expect(stateOf([result('failure', 999, 2)], full)).toBe('FAILURE');
  });

  it('is never SUCCESS at the limit of the suites', () => {
    expect(stateOf(repeat(MAX_SUITES, (index) => result('success', 1, index + 1)))).toBe('NEUTRAL');
  });

  it('does not bring back the failure of a suite whose re-run passed when it was cut', () => {
    const others = repeat(MAX_SUITES, (index) => result('success', 9, index + 2));
    expect(stateOf([...others, result('success', 2), result('failure', 1)])).toBe('NEUTRAL');
  });

  it('gives the same when a suite cut at the limit is read again with its late older failure', () => {
    // Newest first: B, the late failure of A, the pass of A, and 99 others.
    const others = repeat(MAX_SUITES - 1, (index) => result('success', 10, index + 3));
    const results = [
      result('success', 11, 2),
      result('failure', 1),
      result('success', 2),
      ...others,
    ];
    const once = merge(results);
    expect(once[HEAD]).not.toHaveProperty('1');
    expect(merge(results, once)).toEqual(once);
    expect(ciStateOf(once, HEAD)).toBe('NEUTRAL');
  });
});
