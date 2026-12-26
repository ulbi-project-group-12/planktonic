import { Injectable } from '@nestjs/common';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import { withDeadlockRetry } from '../../core/prisma/deadlock.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** How long one batch may take: a statement and one outbox insert per task. */
const ANNOUNCE_TRANSACTION_TIMEOUT_MS = 15_000;

interface DueTaskRow {
  id: string;
  number: number;
  title: string;
  due_at: Date;
  due_date: string;
  project_id: string;
  project_key: string;
  workspace_id: string;
  assignee_id: string;
  assignee_name: string;
  claimed: boolean;
}

export interface AnnouncedBatch {
  /** Tasks the statement looked at; fewer than the limit means there are no more. */
  found: number;
  /** Events written: less than `found` when another worker announced some of them meanwhile. */
  announced: number;
}

/** The worker's database access for near deadlines (UL-309). */
@Injectable()
export class TaskDeadlineRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * Announces up to `limit` tasks due within 24 hours that their assignee has not heard about: a
   * `task_due_reminders` row and a `task.due_soon` outbox event each, in one transaction.
   *
   * Exactly once: the primary key of `task_due_reminders` decides. NOT EXISTS skips the tasks
   * already announced, so batches move on. Two workers can still pick the same task: the second
   * insert waits for the first transaction, then does nothing (`claimed` is false), or takes the
   * task over if the first one rolled back. Rows go in by task id, so two scans wait for each other
   * in one direction only.
   *
   * A deactivated assignee is skipped and gets no row, so a reactivated one can still be told.
   *
   * The window is measured by the database clock, the same for every worker.
   */
  announceDueSoon(limit: number): Promise<AnnouncedBatch> {
    return withDeadlockRetry(() =>
      this.prisma.$transaction(
        async (tx) => {
          const rows = await tx.$queryRaw<DueTaskRow[]>`
            WITH due AS MATERIALIZED (
              SELECT t.id, t.number, t.title, t.due_at, (t.due_at AT TIME ZONE 'UTC')::date AS due_date,
                     p.id AS project_id, p.key AS project_key, p.workspace_id,
                     u.id AS assignee_id, u.name AS assignee_name
              FROM tasks t
              JOIN board_columns c ON c.id = t.column_id
              JOIN projects p ON p.id = t.project_id
              JOIN users u ON u.id = t.assignee_id
              WHERE t.due_at > now() AND t.due_at <= now() + interval '24 hours'
                AND c.category <> 'DONE'
                AND u.deactivated_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM task_due_reminders r
                  WHERE r.task_id = t.id AND r.assignee_id = t.assignee_id
                    AND r.due_date = (t.due_at AT TIME ZONE 'UTC')::date)
              ORDER BY t.id
              LIMIT ${limit}
            ), claimed AS (
              INSERT INTO task_due_reminders (task_id, assignee_id, due_date)
              SELECT id, assignee_id, due_date FROM due ORDER BY id
              ON CONFLICT DO NOTHING
              RETURNING task_id
            )
            SELECT due.id::text AS id, due.number, due.title, due.due_at,
                   to_char(due.due_date, 'YYYY-MM-DD') AS due_date,
                   due.project_id::text AS project_id, due.project_key,
                   due.workspace_id::text AS workspace_id,
                   due.assignee_id::text AS assignee_id, due.assignee_name,
                   claimed.task_id IS NOT NULL AS claimed
            FROM due LEFT JOIN claimed ON claimed.task_id = due.id
            ORDER BY due.id`;
          const claimed = rows.filter((row) => row.claimed);
          for (const row of claimed) {
            await this.outbox.add(tx, 'task.due_soon', {
              dedupeKey: `due:${row.id}:${row.due_date}`,
              task: {
                id: row.id,
                key: `${row.project_key}-${String(row.number)}`,
                title: row.title,
              },
              project: { id: row.project_id, key: row.project_key },
              workspaceId: row.workspace_id,
              assignee: { id: row.assignee_id, name: row.assignee_name },
              dueAt: row.due_at.toISOString(),
            });
          }
          return { found: rows.length, announced: claimed.length };
        },
        { timeout: ANNOUNCE_TRANSACTION_TIMEOUT_MS },
      ),
    );
  }

  /**
   * Deletes up to `limit` rows whose deadline's date is more than `days` days ago and returns how
   * many. Only future deadlines are announced, so a deleted row can never be needed again.
   */
  deleteOldReminders(days: number, limit: number): Promise<number> {
    return this.prisma.$executeRaw`
      DELETE FROM task_due_reminders WHERE (task_id, assignee_id, due_date) IN (
        SELECT task_id, assignee_id, due_date FROM task_due_reminders
        WHERE due_date < (now() AT TIME ZONE 'UTC')::date - ${days}::int
        LIMIT ${limit} FOR UPDATE SKIP LOCKED)`;
  }
}
