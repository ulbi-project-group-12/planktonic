import { Injectable } from '@nestjs/common';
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
 * Moves the tasks of a pull request (UL-326, UL-327) to the end of the first column of the
 * category, each with its version and one event in its history. Call it inside the transaction that
 * wrote the pull request, after `syncTaskLinks`: that has locked these tasks by id. The column is
 * locked after them, as a move by a person does.
 */
export async function moveTasks(
  tx: Prisma.TransactionClient,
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
  const free = tasks.filter(({ id }) => !kept.has(id));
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
    moved.push(task.id);
  }
  return { moved, noColumn: false };
}

/**
 * The states of the pull requests that drive each task. A statement of its own after the lock of the
 * tasks, and the pull request of the event is written before that lock: so of two merges at once the
 * later one sees both.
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
