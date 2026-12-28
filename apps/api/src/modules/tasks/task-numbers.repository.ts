import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import {
  type BlockedTaskRef,
  type ClosedTaskRef,
  type CountedTasks,
  TASK_NUMBERS_LIST_MAX,
  TASK_NUMBERS_PERIOD_MAX_DAYS,
  type TaskNumbers,
  type TaskRef,
} from './task-numbers.js';
import { TASK_STATUS_EVENT_KIND } from './task-status.repository.js';

const DAY_MS = 86_400_000;

/**
 * One snapshot for both lists, so that a task finished between the two reads cannot show in both
 * or in neither. It writes nothing, so REPEATABLE READ cannot fail it with a serialization error.
 */
const ONE_SNAPSHOT = {
  isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  timeout: 10_000,
};

/**
 * Task numbers of one project (UL-412). Each list and its count come from one statement
 * (`count(*) OVER ()`), so they cannot disagree. No access check here: a caller acting for a user
 * goes through `TaskNumbersService.forReader`.
 *
 * Both queries reach events through `tasks (project_id, number)` and `task_events (task_id, id)`.
 */
@Injectable()
export class TaskNumbersRepository {
  constructor(private readonly prisma: PrismaService) {}

  async isProjectOfWorkspace(workspaceId: string, projectId: string): Promise<boolean> {
    return (await this.prisma.project.count({ where: { id: projectId, workspaceId } })) > 0;
  }

  /**
   * The period is half-open, `[from, to)`: the caller turns its time zone into instants. A
   * reversed, empty or over-long period is a programming error and throws.
   */
  async forProject(projectId: string, from: Date, to: Date): Promise<TaskNumbers> {
    const length = to.getTime() - from.getTime();
    // Written this way round so that an invalid date (NaN) throws too.
    if (!(length > 0 && length <= TASK_NUMBERS_PERIOD_MAX_DAYS * DAY_MS)) {
      throw new RangeError('Task numbers: the period must be 1 ms to 93 days long');
    }
    return this.prisma.$transaction(
      async (tx) => ({
        closed: await this.closed(tx, projectId, from, to),
        blockers: await this.blockers(tx, projectId),
      }),
      ONE_SNAPSHOT,
    );
  }

  /**
   * A task is closed in the period when it is in a DONE column now and its last move *into* DONE
   * falls inside the period. So closed, reopened and closed again is one task, reopened since is
   * none, and a move between two DONE columns closes nothing. "Now", not "at the end of the
   * period": the callers ask about the current week. The event's own categories are read, so a
   * column renamed or re-categorised later does not rewrite the move.
   */
  private async closed(
    tx: Prisma.TransactionClient,
    projectId: string,
    from: Date,
    to: Date,
  ): Promise<CountedTasks<ClosedTaskRef>> {
    const rows = await tx.$queryRaw<(ClosedTaskRef & { total: number })[]>`
      SELECT t.id, p.key || '-' || t.number AS key, t.title, t.assignee_id AS "assigneeId",
        last.created_at AS "closedAt", count(*) OVER ()::int AS total
      FROM tasks t
      JOIN projects p ON p.id = t.project_id
      JOIN board_columns c ON c.id = t.column_id
      CROSS JOIN LATERAL (
        SELECT e.created_at FROM task_events e
        WHERE e.task_id = t.id AND e.kind = ${TASK_STATUS_EVENT_KIND}
          AND e.after->>'category' = 'DONE'
          AND e.before->>'category' IS DISTINCT FROM 'DONE'
        ORDER BY e.id DESC
        LIMIT 1
      ) last
      WHERE t.project_id = ${projectId}::uuid AND c.category = 'DONE'
        AND last.created_at >= ${from} AND last.created_at < ${to}
      ORDER BY last.created_at DESC, t.id DESC
      LIMIT ${TASK_NUMBERS_LIST_MAX}
    `;
    return counted(rows);
  }

  /**
   * Blocked tasks outside DONE, as of now. The block started with the last `BLOCKED` event whose
   * `before` is JSON null: editing the reason writes an event too and must not restart the clock.
   */
  private async blockers(
    tx: Prisma.TransactionClient,
    projectId: string,
  ): Promise<CountedTasks<BlockedTaskRef>> {
    const rows = await tx.$queryRaw<(BlockedTaskRef & { total: number })[]>`
      SELECT t.id, p.key || '-' || t.number AS key, t.title, t.assignee_id AS "assigneeId",
        t.blocked_reason AS reason, started.created_at AS "blockedSince",
        count(*) OVER ()::int AS total
      FROM tasks t
      JOIN projects p ON p.id = t.project_id
      JOIN board_columns c ON c.id = t.column_id
      LEFT JOIN LATERAL (
        SELECT e.created_at FROM task_events e
        WHERE e.task_id = t.id AND e.kind = 'BLOCKED'
          AND jsonb_typeof(e.before) = 'null' AND jsonb_typeof(e.after) <> 'null'
        ORDER BY e.id DESC
        LIMIT 1
      ) started ON true
      WHERE t.project_id = ${projectId}::uuid AND t.blocked_reason IS NOT NULL
        AND c.category <> 'DONE'
      ORDER BY started.created_at DESC NULLS LAST, t.id DESC
      LIMIT ${TASK_NUMBERS_LIST_MAX}
    `;
    return counted(rows);
  }
}

function counted<T extends TaskRef>(rows: (T & { total: number })[]): CountedTasks<T> {
  return {
    count: rows[0]?.total ?? 0,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- `total` is dropped from the task
    tasks: rows.map(({ total, ...task }) => task as unknown as T),
  };
}
