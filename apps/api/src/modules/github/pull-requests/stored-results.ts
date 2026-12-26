// The results of a commit's checks that came before the pull request had the commit (UL-1033), read
// again from the stored deliveries. Pure: the query is in `pull-request-status.repository.ts`.
import { finishedSuiteOf, readCheckSuitePayload } from './pull-request-payload.js';
import { type FinishedSuite, MAX_SUITES } from './pull-request-status.js';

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
const unread = (headSha: string, updatedAt: Date): FinishedSuite => ({
  id: 0,
  headSha,
  conclusion: 'unread',
  updatedAt,
});

/** The suites in the stored deliveries of `headSha`, given newest first, for `mergeSuites`. */
export function storedSuites(headSha: string, results: StoredResult[]): FinishedSuite[] {
  const suites = results.flatMap(({ payload, receivedAt }) => {
    const event = readCheckSuitePayload(payload);
    return (event ? finishedSuiteOf(event) : unread(headSha, receivedAt)) ?? [];
  });
  const [newest] = results;
  return newest && results.length >= MAX_STORED_RESULTS
    ? [...suites, unread(headSha, newest.receivedAt)]
    : suites;
}
