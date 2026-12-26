// How the links between a pull request and its tasks follow its text (UL-325). Pure: which keys the
// text names is decided in `modules/tasks/pr-task-links.ts`, the rows are written in
// `pull-request-links.repository.ts`.
import type { PrLinkSource } from '../../../generated/prisma/client.js';
import type { PullRequestTaskLink } from '../../tasks/pr-task-links.js';

/** One pull request links at most this many tasks by its text: a description can list hundreds. */
export const MAX_TASK_LINKS = 50;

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
  /** Keys over `MAX_TASK_LINKS`, left out. */
  dropped: number;
}

/** The links to keep when the text names too many tasks: mere mentions go first, then high numbers. */
export function limitTaskLinks(links: PullRequestTaskLink[]): PullRequestTaskLink[] {
  const mentioned = ({ source }: PullRequestTaskLink) => source === 'BODY';
  return [
    ...links.filter((link) => !mentioned(link)),
    ...links.filter((link) => mentioned(link)),
  ].slice(0, MAX_TASK_LINKS);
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
