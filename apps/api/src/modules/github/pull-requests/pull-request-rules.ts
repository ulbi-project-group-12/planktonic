// When a pull request moves its tasks (UL-326, UL-327). Pure: the move itself, with its guards on
// real rows, is in `automatic-moves.repository.ts`.
import type { RepoRules } from '@app/contracts';
import type { ColumnCategory, PrState } from '../../../generated/prisma/client.js';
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
  /** When it was merged there; null when it was not. */
  mergedAt: Date | null;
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
  /** Asked with the states of all pull requests that drive the task; without it, every task moves. */
  onlyIf?: (driving: PrState[]) => boolean;
}

/** A delivery later than this was held up; below it, the two clocks may just differ. */
const LATE_MS = 60_000;

const OPENING = ['opened', 'reopened', 'ready_for_review'];

const isReady = ({ state, draft }: PullRequestSnapshot) => state === 'OPEN' && !draft;

/** GitHub's own time counts when the delivery came late: sent again by hand, it can be days old. */
function changedAt({ receivedAt, next }: PullRequestChange): Date {
  const late = receivedAt.getTime() - next.githubUpdatedAt.getTime() > LATE_MS;
  return late ? next.githubUpdatedAt : receivedAt;
}

/**
 * The move an event asks for, or null. It follows from what changed in the record and not from the
 * action, since GitHub promises no order: a push that overtakes `ready_for_review` moves the task,
 * and the late event is then older than the record. A push without such a change moves nothing.
 *
 * On first sight nothing is known to have changed: the pull request can be older than the
 * connection, and its task placed by a person. Then the event must be the change itself, or the
 * change newer than the connection.
 *
 * Nothing from before the connection moves a task: a delivery can wait while the repository is
 * disconnected and connected to another project. GitHub's times are whole seconds of its own clock, so
 * a change in the very second of the connection can be taken for an earlier one.
 */
export function automaticMove(change: PullRequestChange, rules: RepoRules): AutomaticMove | null {
  const { next, mergedAt, connectedAt } = change;
  // Also of one that a later event shows first.
  if (next.githubUpdatedAt < connectedAt || (mergedAt && mergedAt < connectedAt)) return null;
  const move =
    next.state === 'OPEN'
      ? rules.prOpenedToReview && moveToReview(change)
      : rules.prMergedToDone && moveToDone(change);
  return move && move.taskIds.length > 0 ? move : null;
}

/** A pull request that became ready, or a key added to one that is (UL-326). */
function moveToReview(change: PullRequestChange): AutomaticMove | null {
  const { action, prev, next, links, linksCurrent, createdAt, connectedAt } = change;
  if (!isReady(next)) return null;
  const opening = action !== null && OPENING.includes(action);
  const becameReady = prev ? !isReady(prev) : opening || createdAt >= connectedAt;
  // A key added to a pull request that is open already.
  const added = prev && linksCurrent ? links.newlyDriving : [];
  // An event that only reveals the change came at an unknown time after it.
  const isTheChange = becameReady ? opening : action === 'edited';
  return {
    taskIds: becameReady ? links.driving : added,
    from: ['TODO', 'IN_PROGRESS'],
    to: 'REVIEW',
    since: isTheChange ? changedAt(change) : (prev?.githubUpdatedAt ?? createdAt),
  };
}

/**
 * A pull request that was merged, or given up while another one of the task is merged (UL-327).
 * Nothing else finishes a task: not a key added to a merged pull request, nor one taken out of the
 * last open one.
 */
function moveToDone(change: PullRequestChange): AutomaticMove | null {
  const since = change.next.state === 'MERGED' ? mergedSince(change) : closedSince(change);
  return (
    since && {
      taskIds: change.links.driving,
      from: ['TODO', 'IN_PROGRESS', 'REVIEW'],
      to: 'DONE',
      since,
      onlyIf: isFinished,
    }
  );
}

/**
 * The `since` of a merge; null when this event does not bring one. GitHub says when it merged, so a
 * person who took the task out of Done between that and the arrival of the event keeps it. The two
 * clocks can differ: a step that close to the merge may count for the wrong side of it.
 */
function mergedSince(change: PullRequestChange): Date | null {
  const { action, prev, mergedAt } = change;
  if (prev?.state === 'MERGED') return null;
  if (mergedAt) return mergedAt;
  return action === 'closed' ? changedAt(change) : (prev?.githubUpdatedAt ?? null);
}

/**
 * The `since` of a close without a merge. The merge that finishes the task was earlier, so whoever
 * has ever taken the task out of Done keeps it: giving up the work that followed does not end it.
 */
const closedSince = ({ prev }: PullRequestChange): Date | null =>
  prev?.state === 'OPEN' ? new Date(0) : null;

/** Of the pull requests that drive a task, none is open (a draft is) and at least one is merged. */
export const isFinished = (driving: PrState[]): boolean =>
  driving.includes('MERGED') && !driving.includes('OPEN');
