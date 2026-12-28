// How the links between a pull request and its tasks follow its text (UL-325). Pure: which keys the
// text names is decided in `modules/tasks/pr-task-links.ts`, the rows are written in
// `pull-request-links.repository.ts`.
import type { PrLinkSource } from '../../../generated/prisma/client.js';
import type { PullRequestTaskLink } from '../../tasks/pr-task-links.js';

/** One pull request links at most this many tasks by its text: a description can list hundreds. */
export const MAX_TASK_LINKS = 50;

/** So many keys are looked up at most: a pasted text can hold thousands, most without a task. */
export const MAX_TASK_KEYS = 1000;

/** A row of `task_pull_requests` of one pull request. */
export interface TaskLink {
  taskId: string;
  source: PrLinkSource;
  drives: boolean;
}

export interface StoredTaskLink extends TaskLink {
  manual: boolean;
}

/** What an event did to the links; every list holds task ids. */
export interface TaskLinkChanges {
  /** The tasks this pull request may move. */
  driving: string[];
  /**
   * Those of them it could not move before this event, for the automatic moves (UL-326). Empty
   * when the event is the first one seen: the key can be older than the connection.
   */
  newlyDriving: string[];
  /** Linked, unlinked, or linked in another way than before. */
  changed: string[];
  /** Named but left out: tasks over `MAX_TASK_LINKS` and keys over `MAX_TASK_KEYS`. */
  dropped: number;
}

/**
 * The keys in the order in which they are linked: mere mentions come last, and lower numbers go
 * first within each group.
 */
export function rankTaskKeys(named: PullRequestTaskLink[]): PullRequestTaskLink[] {
  const mentioned = ({ source }: PullRequestTaskLink) => source === 'BODY';
  return [...named.filter((link) => !mentioned(link)), ...named.filter(mentioned)];
}

/**
 * The links to keep of those whose task exists, in the order of `rankTaskKeys`. A link made by hand
 * stays anyway, so it follows the text without using up the limit.
 */
export function limitTaskLinks(
  existing: TaskLink[],
  manual: ReadonlySet<string> = new Set(),
): TaskLink[] {
  const byText = existing.filter(({ taskId }) => !manual.has(taskId)).slice(0, MAX_TASK_LINKS);
  return [...byText, ...existing.filter(({ taskId }) => manual.has(taskId))];
}

/**
 * What to write so that the stored links match `wanted`. A manual link is never removed: while the
 * text names its task it takes the source and `drives` of the text, afterwards it is `MANUAL` and
 * moves nothing.
 */
export function planTaskLinks(
  stored: StoredTaskLink[],
  wanted: TaskLink[],
): { create: TaskLink[]; update: TaskLink[]; remove: string[]; newlyDriving: string[] } {
  const before = new Map(stored.map((link) => [link.taskId, link]));
  const named = new Set(wanted.map(({ taskId }) => taskId));
  const unnamed = stored.filter(({ taskId }) => !named.has(taskId));
  const target: TaskLink[] = [
    ...wanted,
    ...unnamed
      .filter(({ manual }) => manual)
      .map(({ taskId }) => ({ taskId, source: 'MANUAL' as const, drives: false })),
  ];
  return {
    create: target.filter(({ taskId }) => !before.has(taskId)),
    update: target.filter(({ taskId, source, drives }) => {
      const old = before.get(taskId);
      return old !== undefined && (old.source !== source || old.drives !== drives);
    }),
    remove: unnamed.filter(({ manual }) => !manual).map(({ taskId }) => taskId),
    newlyDriving: target
      .filter(({ taskId, drives }) => drives && !before.get(taskId)?.drives)
      .map(({ taskId }) => taskId),
  };
}
