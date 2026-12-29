import type { Prisma } from '../../../generated/prisma/client.js';
import { parsePullRequestTaskLinks, type PullRequestLinkInput } from '../../tasks/pr-task-links.js';
import {
  limitTaskLinks,
  MAX_TASK_KEYS,
  planTaskLinks,
  rankTaskKeys,
  type TaskLink,
  type TaskLinkChanges,
} from './pull-request-links.js';

/**
 * Brings the links of a pull request in line with its text (UL-325). Tasks are looked up in the
 * project the repository is connected to and nowhere else; a number without a task links nothing.
 *
 * Call it inside the transaction that wrote the pull request, while holding its row: every writer
 * of `task_pull_requests` takes that lock first, so the links read here cannot change underneath.
 * The tasks are locked before the first link is written, in one statement and by id, as removing a
 * member locks them. `FOR UPDATE`, the lock of every other writer of a task: the automatic moves
 * (UL-326) change these rows in the same transaction, and a weaker lock would have to be raised.
 */
export async function syncTaskLinks(
  tx: Prisma.TransactionClient,
  event: {
    projectId: string;
    pullRequestId: string;
    text: Omit<PullRequestLinkInput, 'projectKey'>;
    /** No event of the pull request was seen before this one. */
    firstSight: boolean;
    /** A task the caller is about to link by hand: locked with the others. */
    alsoLock?: string;
  },
): Promise<TaskLinkChanges> {
  const { projectId, pullRequestId, text, firstSight, alsoLock } = event;
  const { key: projectKey } = await tx.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { key: true },
  });
  const named = rankTaskKeys(parsePullRequestTaskLinks({ ...text, projectKey }));
  const linked = await tx.taskPullRequest.findMany({
    where: { pullRequestId },
    select: { taskId: true, manual: true },
  });
  const linkedIds = linked.map(({ taskId }) => taskId);
  // Without a lock: this only decides which tasks to lock, so that a key without a task does not
  // take the place of one that has it.
  const numbers = named.slice(0, MAX_TASK_KEYS).map(({ number }) => number);
  const found = await tx.task.findMany({
    where: { projectId, OR: [{ number: { in: numbers } }, { id: { in: linkedIds } }] },
    select: { id: true, number: true },
  });
  const taskIds = new Map(found.map(({ id, number }) => [number, id]));
  const existing = named.flatMap(({ number, source, drives }): TaskLink[] => {
    const taskId = taskIds.get(number);
    return taskId === undefined ? [] : [{ taskId, source, drives }];
  });
  const manual = new Set(linked.filter((link) => link.manual).map(({ taskId }) => taskId));
  const kept = limitTaskLinks(existing, manual);
  const unread = named.slice(MAX_TASK_KEYS).filter(({ number }) => !taskIds.has(number)).length;

  // The locked rows themselves: a task deleted since the lookup is not among them.
  const lockIds = [
    ...new Set([
      ...linkedIds,
      ...kept.map(({ taskId }) => taskId),
      ...(alsoLock ? [alsoLock] : []),
    ]),
  ];
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM tasks WHERE id = ANY(${lockIds}::uuid[])
    ORDER BY id
    FOR UPDATE`;
  const locked = new Set(rows.map(({ id }) => id));
  const wanted = kept.filter(({ taskId }) => locked.has(taskId));
  // After the locks: the links of a task deleted meanwhile are gone too.
  const stored = await tx.taskPullRequest.findMany({
    where: { pullRequestId },
    select: { taskId: true, source: true, drives: true, manual: true },
  });

  const { create, update, remove, newlyDriving } = planTaskLinks(stored, wanted);
  if (remove.length > 0) {
    await tx.taskPullRequest.deleteMany({ where: { pullRequestId, taskId: { in: remove } } });
  }
  for (const { taskId, source, drives } of update) {
    await tx.taskPullRequest.updateMany({
      where: { pullRequestId, taskId },
      data: { source, drives },
    });
  }
  if (create.length > 0) {
    await tx.taskPullRequest.createMany({
      data: create.map((link) => ({ ...link, pullRequestId })),
    });
  }
  return {
    driving: wanted.filter(({ drives }) => drives).map(({ taskId }) => taskId),
    newlyDriving: firstSight ? [] : newlyDriving,
    changed: [...create, ...update].map(({ taskId }) => taskId).concat(remove),
    dropped: existing.length - kept.length + unread,
  };
}
