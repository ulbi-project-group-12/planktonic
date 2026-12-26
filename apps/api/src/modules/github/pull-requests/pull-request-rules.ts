// When a pull request moves its tasks (UL-326). Pure: the move itself, with its guards on real rows,
// is in `automatic-moves.repository.ts`.
import type { RepoRules } from '@app/contracts';
import type { ColumnCategory } from '../../../generated/prisma/client.js';
import type { TaskLinkChanges } from './pull-request-links.js';
import type { PullRequestSnapshot } from './pull-request-payload.js';

/** An applied event of a pull request, for the rules. */
export interface PullRequestChange {
  action: string | null;
  /** When the delivery reached us. */
  receivedAt: Date;
  /** The record before the event; null when the event is the first one seen. */
  prev: PullRequestSnapshot | null;
  next: PullRequestSnapshot;
  links: Pick<TaskLinkChanges, 'driving' | 'newlyDriving'>;
  /** False when the links stored before the event can be older than `prev`. */
  linksCurrent: boolean;
  /** When the pull request was created on GitHub. */
  createdAt: Date;
  /** When the repository was connected to the project. */
  connectedAt: Date;
}

export interface AutomaticMove {
  taskIds: string[];
  /** Only a task in a column of these categories moves. */
  from: readonly ColumnCategory[];
  to: ColumnCategory;
  /**
   * The change on GitHub came after this moment. A person who has since taken the task back, out of
   * a category that is not in `from`, had the last word: the task stays.
   */
  since: Date;
}

/** A delivery later than this was held up; below it, the two clocks may just differ. */
const LATE_MS = 60_000;

const OPENING = ['opened', 'reopened', 'ready_for_review'];

const isReady = ({ state, draft }: PullRequestSnapshot) => state === 'OPEN' && !draft;

/**
 * The move an event asks for, or null. It follows from what changed in the record and not from the
 * action, since GitHub promises no order: a push that overtakes `ready_for_review` moves the task,
 * and the late event is then older than the record. A push without such a change moves nothing.
 *
 * On first sight nothing is known to have changed: the pull request can be older than the
 * connection, and its task placed by a person. Then the event must be the change itself, or the
 * pull request newer than the connection.
 */
export function automaticMove(change: PullRequestChange, rules: RepoRules): AutomaticMove | null {
  const { action, receivedAt, prev, next, links, linksCurrent, createdAt, connectedAt } = change;
  if (!rules.prOpenedToReview || !isReady(next)) return null;
  const opening = action !== null && OPENING.includes(action);
  const becameReady = prev ? !isReady(prev) : opening || createdAt >= connectedAt;
  // A key added to a pull request that is open already.
  const added = prev && linksCurrent ? links.newlyDriving : [];
  const taskIds = becameReady ? links.driving : added;
  if (taskIds.length === 0) return null;
  // GitHub's own time counts when the delivery came late: sent again by hand, it can be days old.
  const late = receivedAt.getTime() - next.githubUpdatedAt.getTime() > LATE_MS;
  const changedAt = late ? next.githubUpdatedAt : receivedAt;
  // An event that only reveals the change came at an unknown time after it.
  const isTheChange = becameReady ? opening : action === 'edited';
  return {
    taskIds,
    from: ['TODO', 'IN_PROGRESS'],
    to: 'REVIEW',
    since: isTheChange ? changedAt : (prev?.githubUpdatedAt ?? createdAt),
  };
}
