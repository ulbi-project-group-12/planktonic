import { Injectable } from '@nestjs/common';
import type { OutboxService } from '../../../core/outbox/outbox.service.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { Prisma, PrState } from '../../../generated/prisma/client.js';
import {
  endOfColumnTaskPosition,
  findProjectColumnForMove,
  firstColumnOfCategory,
  recordTaskStatusChange,
  TASK_STATUS_EVENT_KIND,
} from '../../tasks/task-status.repository.js';
import type { AutomaticMove } from './pull-request-rules.js';

export interface AutomaticMoveResult {
  /** The ids of the tasks that moved. */
  moved: string[];
  /** The project has no column to move to. */
  noColumn: boolean;
}

/**
 * Moves the tasks of a pull request (UL-326, UL-327, UL-328) to the end of the first column of the
 * category, each with its version and one event in its history. Call it inside the transaction that
 * wrote the pull request, after `syncTaskLinks`: that has locked these tasks by id. The column is
 * locked after them, as a move by a person does. The column is in a task's chunk of the search index,
 * so each move writes `ai.index.task` (UL-391).
 */
export async function moveTasks(
  tx: Prisma.TransactionClient,
  outbox: OutboxService,
  source: { projectId: string; pullRequestId: string; deliveryId: string },
  { taskIds, from, to, since, onlyIf }: AutomaticMove,
): Promise<AutomaticMoveResult> {
  const { projectId, pullRequestId, deliveryId } = source;
  const movable = { projectId, column: { category: { in: [...from] } } };
  const tasks = await tx.task.findMany({
    where: { id: { in: taskIds }, ...movable },
    select: { id: true, column: { select: { id: true, name: true, category: true } } },
    orderBy: { id: 'asc' },
  });
  const free = since
    ? await notTakenBack(tx, tasks, from, since)
    : await lastMovedByGithub(tx, tasks);
  const driving = onlyIf && (await drivingStates(tx, free));
  const moving = driving ? free.filter(({ id }) => onlyIf(driving.get(id) ?? [])) : free;
  if (moving.length === 0) return { moved: [], noColumn: false };

  const target = await firstColumnOfCategory(tx, projectId, to);
  const column = target && (await findProjectColumnForMove(tx, projectId, target.id));
  if (!column) return { moved: [], noColumn: true };

  const moved: string[] = [];
  for (const task of moving) {
    // The condition again in the write itself: it holds whatever was read before.
    const { count } = await tx.task.updateMany({
      where: { id: task.id, ...movable },
      data: {
        columnId: column.id,
        position: await endOfColumnTaskPosition(tx, column.id),
        version: { increment: 1 },
      },
    });
    if (count !== 1) continue;
    await recordTaskStatusChange(tx, {
      taskId: task.id,
      actor: { type: 'GITHUB', id: null },
      from: task.column,
      to: column,
      deliveryId,
      pullRequestId,
    });
    await outbox.add(tx, 'ai.index.task', { taskId: task.id });
    moved.push(task.id);
  }
  return { moved, noColumn: false };
}

/** The tasks no person has moved out of a category that is not in `from` after `since`. */
async function notTakenBack<T extends { id: string }>(
  tx: Prisma.TransactionClient,
  tasks: T[],
  from: AutomaticMove['from'],
  since: Date,
): Promise<T[]> {
  // Written while the task was locked, so its time is that of the step, not of its transaction.
  const takenBack = await tx.taskEvent.findMany({
    where: {
      taskId: { in: tasks.map(({ id }) => id) },
      kind: TASK_STATUS_EVENT_KIND,
      actorType: 'USER',
      createdAt: { gt: since },
      NOT: from.map((category) => ({ before: { path: ['category'], equals: category } })),
    },
    select: { taskId: true },
  });
  const kept = new Set(takenBack.map(({ taskId }) => taskId));
  return tasks.filter(({ id }) => !kept.has(id));
}

/**
 * The tasks whose latest step between columns GitHub made, for a pull request we still have (UL-328).
 * A disconnect empties `pullRequestId`: what else was open for the task then, nobody knows any more.
 * Steps are written under the lock of the task, so the highest id is the latest.
 */
async function lastMovedByGithub<T extends { id: string }>(
  tx: Prisma.TransactionClient,
  tasks: T[],
): Promise<T[]> {
  const steps = await tx.task.findMany({
    where: { id: { in: tasks.map(({ id }) => id) } },
    select: {
      id: true,
      events: {
        where: { kind: TASK_STATUS_EVENT_KIND },
        orderBy: { id: 'desc' },
        take: 1,
        select: { actorType: true, pullRequestId: true },
      },
    },
  });
  const own = new Set(
    steps
      .filter(({ events: [last] }) => last?.actorType === 'GITHUB' && last.pullRequestId !== null)
      .map(({ id }) => id),
  );
  return tasks.filter(({ id }) => own.has(id));
}

/**
 * The states of the pull requests that drive each task. A statement of its own after the lock of the
 * tasks, and the pull request of the event is written before that lock: so of two merges or closes
 * at once the later one sees both.
 */
async function drivingStates(
  tx: Prisma.TransactionClient,
  tasks: { id: string }[],
): Promise<Map<string, PrState[]>> {
  const links = await tx.taskPullRequest.findMany({
    where: { taskId: { in: tasks.map(({ id }) => id) }, drives: true },
    select: { taskId: true, pullRequest: { select: { state: true } } },
  });
  const states = new Map<string, PrState[]>();
  for (const { taskId, pullRequest } of links) {
    states.set(taskId, [...(states.get(taskId) ?? []), pullRequest.state]);
  }
  return states;
}

/** Reads the automatic moves back after the commit, to tell the open boards. */
@Injectable()
export class AutomaticMovesRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The tasks this delivery has moved, in whatever attempt, as they are now. */
  findMovedTasks(deliveryId: string) {
    return this.prisma.task.findMany({
      where: { events: { some: { deliveryId } } },
      select: {
        id: true,
        number: true,
        title: true,
        version: true,
        position: true,
        projectId: true,
        project: { select: { key: true, workspace: { select: { slug: true } } } },
        column: { select: { id: true, name: true, category: true } },
      },
      orderBy: { id: 'asc' },
    });
  }
}
