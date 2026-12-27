// When a pull request moves its tasks (UL-326, UL-327, UL-328, UL-204). Pure: the move itself, with
// its guards on real rows, is in `automatic-moves.repository.ts`.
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
  /** The event added somebody to the people asked for a review. */
  reviewerAdded: boolean;
  /** A person or a team is asked for a review as of the event. */
  reviewPending: boolean;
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
   *
   * Null for a move that only undoes one: the task moves if its latest step was made by GitHub for a
   * pull request we still have a record of, whenever that was.
   */
  since: Date | null;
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
 * The moves an event asks for. Only the two moves to review can name one task, and the second finds
 * it there already. They follow from what changed in the record and not from the action, since
 * GitHub promises no order: a push that overtakes `ready_for_review` moves the task, and the late
 * event is then older than the record. A push without such a change moves nothing.
 *
 * On first sight nothing is known to have changed: the pull request can be older than the
 * connection, and its task placed by a person. Then the event must be the change itself, or the
 * change newer than the connection.
 *
 * Nothing from before the connection moves a task: a delivery can wait while the repository is
 * disconnected and connected to another project. GitHub's times are whole seconds of its own clock, so
 * a change in the very second of the connection can be taken for an earlier one.
 */
export function automaticMoves(change: PullRequestChange, rules: RepoRules): AutomaticMove[] {
  const { next, mergedAt, connectedAt } = change;
  // Also of one that a later event shows first.
  if (next.githubUpdatedAt < connectedAt || (mergedAt && mergedAt < connectedAt)) return [];
  const { prOpenedToReview, reviewRequestedToReview, prMergedToDone } = rules;
  const open = next.state === 'OPEN';
  const moves = [
    prOpenedToReview && open && moveToReview(change),
    reviewRequestedToReview && open && moveOnReviewRequest(change),
    // The way back undoes a move to review, whichever of the two switches made it.
    (prOpenedToReview || reviewRequestedToReview) && !open && moveBack(change),
    prMergedToDone && !open && moveToDone(change),
  ];
  return moves.filter((move) => !!move && move.taskIds.length > 0) as AutomaticMove[];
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
 * Somebody was asked for a review of a ready pull request, or one that still waits for a review is
 * open again (UL-204). A reopening counts whether or not its close has reached us, so that both
 * orders end the same way.
 */
function moveOnReviewRequest(change: PullRequestChange): AutomaticMove | null {
  const { action, prev, next, links, reviewerAdded, reviewPending, createdAt } = change;
  if (!isReady(next)) return null;
  const reopened = action === 'reopened';
  const openAgain = reviewPending && (reopened || prev?.state === 'CLOSED');
  if (!openAgain && !(reviewerAdded && isNewRequest(change))) return null;
  const isTheChange = reopened || action === 'review_requested';
  return {
    taskIds: links.driving,
    from: ['TODO', 'IN_PROGRESS'],
    to: 'REVIEW',
    // An event that only reveals the change came at an unknown time after it.
    since: isTheChange ? changedAt(change) : (prev?.githubUpdatedAt ?? createdAt),
  };
}

/**
 * Whether a name we did not have means that somebody was asked. The list says it, not the action: a
 * push that overtakes `review_requested` carries the name already. But a push of the same second as
 * a removal brings the name back, and a draft made ready may have had it for long. On first sight
 * every name is new to us, so as in `moveToReview` the pull request must be newer than the
 * connection.
 */
function isNewRequest({ action, prev, next, createdAt, connectedAt }: PullRequestChange): boolean {
  if (action === 'review_requested') return true;
  if (prev) return prev.githubUpdatedAt < next.githubUpdatedAt;
  return action !== 'ready_for_review' && createdAt >= connectedAt;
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
      taskIds: drivenAtTheEnd(change),
      from: ['TODO', 'IN_PROGRESS', 'REVIEW'],
      to: 'DONE',
      since,
      onlyIf: isFinished,
    }
  );
}

/**
 * The tasks the pull request drove when it was merged or closed. Only `closed` itself names them for
 * certain: another event that shows the end first is from after it, so a key it adds may be too.
 */
function drivenAtTheEnd({ action, links }: PullRequestChange): string[] {
  if (action === 'closed') return links.driving;
  return links.driving.filter((id) => !links.newlyDriving.includes(id));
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

/**
 * A pull request that was given up, and with it all work on the task that we know of (UL-328). The
 * only move backwards: it takes a task out of Review that GitHub has put there and nobody has moved
 * since. When that is not certain, the task stays.
 */
function moveBack(change: PullRequestChange): AutomaticMove | null {
  const { prev, next } = change;
  if (prev?.state !== 'OPEN' || next.state !== 'CLOSED') return null;
  return {
    taskIds: drivenAtTheEnd(change),
    from: ['REVIEW'],
    to: 'IN_PROGRESS',
    since: null,
    onlyIf: isGivenUp,
  };
}

/** Of the pull requests that drive a task, none is open (a draft is) and at least one is merged. */
export const isFinished = (driving: PrState[]): boolean =>
  driving.includes('MERGED') && !driving.includes('OPEN');

/** All pull requests that drive a task were closed without a merge. */
export const isGivenUp = (driving: PrState[]): boolean =>
  driving.length > 0 && driving.every((state) => state === 'CLOSED');
