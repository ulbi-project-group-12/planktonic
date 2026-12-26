import type { Prisma } from '../../../generated/prisma/client.js';
import { parsePullRequestTaskLinks, type PullRequestLinkInput } from '../../tasks/pr-task-links.js';
import {
  limitTaskLinks,
  planTaskLinks,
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
    /** No record of the pull request existed before this event. */
    firstSight: boolean;
  },
): Promise<TaskLinkChanges> {
  const { projectId, pullRequestId, text, firstSight } = event;
  const { key: projectKey } = await tx.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { key: true },
  });
  const named = parsePullRequestTaskLinks({ ...text, projectKey });
  const kept = limitTaskLinks(named);
  const numbers = kept.map(({ number }) => number);
  // The locked rows themselves: a task deleted while this waited is not among them.
  const tasks = await tx.$queryRaw<{ id: string; number: number }[]>`
    SELECT id, number FROM tasks
    WHERE project_id = ${projectId}::uuid AND (
      number = ANY(${numbers}::int[])
      OR id IN (SELECT task_id FROM task_pull_requests WHERE pull_request_id = ${pullRequestId}::uuid)
    )
    ORDER BY id
    FOR UPDATE`;
  const taskIds = new Map(tasks.map(({ id, number }) => [number, id]));
  const wanted = kept.flatMap(({ number, source, drives }): TaskLink[] => {
    const taskId = taskIds.get(number);
    return taskId === undefined ? [] : [{ taskId, source, drives }];
  });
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
    dropped: named.length - kept.length,
  };
}
