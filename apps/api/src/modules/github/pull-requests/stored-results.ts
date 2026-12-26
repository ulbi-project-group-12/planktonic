// The results of a commit's checks that came before the pull request had the commit (UL-1033), read
// again from the stored deliveries. Pure: the query is in `pull-request-status.repository.ts`.
import { finishedSuiteOf, readCheckSuitePayload } from './pull-request-payload.js';
import { type CiSuites, MAX_SUITES, mergeSuite } from './pull-request-status.js';

/** Deliveries read for one commit: every suite that is kept, and one re-run of each. */
export const MAX_STORED_RESULTS = 2 * MAX_SUITES;

/** A stored `check_suite` delivery of the commit; of its payload, the repository id and the suite. */
export interface StoredResult {
  payload: unknown;
  receivedAt: Date;
}

/**
 * Stands among the suites of a commit for results that were not read. GitHub's ids are positive, and
 * a conclusion nobody knows is neither a failure nor a pass, so with it the commit is never SUCCESS.
 */
const unread = (headSha: string, updatedAt: Date) => ({
  id: 0,
  headSha,
  conclusion: 'unread',
  updatedAt,
});

/**
 * The suites with the stored results of `headSha`, given newest first. Merged from the
 * oldest on by the rules for a result that has just come, so those already known change nothing.
 * The other way round, a suite cut at the limit could come back with the result before its re-run.
 */
export function mergeStoredResults(
  suites: CiSuites,
  headSha: string,
  results: StoredResult[],
): CiSuites {
  let merged = suites;
  for (const { payload, receivedAt } of results.toReversed()) {
    const event = readCheckSuitePayload(payload);
    const suite = event ? finishedSuiteOf(event) : unread(headSha, receivedAt);
    if (suite) merged = mergeSuite(merged, headSha, suite);
  }
  const [newest] = results;
  return newest && results.length >= MAX_STORED_RESULTS
    ? mergeSuite(merged, headSha, unread(headSha, newest.receivedAt))
    : merged;
}
