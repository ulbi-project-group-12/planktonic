import { generateKeyBetween } from 'fractional-indexing';
import type { ColumnCategory, Prisma } from '../../generated/prisma/client.js';

/** `TaskEvent.kind` of a status change: the task moved to another board column (UL-280). */
export const TASK_STATUS_EVENT_KIND = 'STATUS';

/**
 * A board column as a status event remembers it. The id is the raw value (Jira's `from`/`to`),
 * the name and category are the column as it was at the moment of the change (Jira's
 * `fromString`/`toString`): the history keeps reading right after the column is renamed or
 * removed (UL-306).
 */
export interface TaskStatusColumn {
  id: string;
  name: string;
  category: ColumnCategory;
}

/**
 * The column with this id when it belongs to the project, or `null` for a missing column and
 * for a column of any other project — the caller answers both the same way, so the existence
 * of another project's column never leaks. The row lock keeps the column alive until the
 * transaction that moves a task into it commits, and it is the append lock of
 * `endOfColumnTaskPosition`: taken here, not upgraded later, because two movers that both held a
 * share lock and then asked for more would deadlock each other.
 */
export async function findProjectColumnForMove(
  tx: Prisma.TransactionClient,
  projectId: string,
  columnId: string,
): Promise<TaskStatusColumn | null> {
  const [column] = await tx.$queryRaw<TaskStatusColumn[]>`
    SELECT id, name, category FROM board_columns
    WHERE id = ${columnId}::uuid AND project_id = ${projectId}::uuid
    FOR NO KEY UPDATE
  `;
  return column ?? null;
}

/**
 * The key that puts a task at the end of a column (UL-293): after the column's current last
 * key. Call it only while holding the column row `FOR NO KEY UPDATE` (task create and status
 * change both do): every writer that appends to the column takes that lock, so two of them never
 * compute the same key. The unique `(column_id, position)` index stays the database's guard
 * should that invariant ever break. The lock does not block the foreign-key checks of task rows
 * that reference the column (`FOR KEY SHARE`).
 */
export async function endOfColumnTaskPosition(
  tx: Prisma.TransactionClient,
  columnId: string,
): Promise<string> {
  const last = await tx.task.findFirst({
    where: { columnId },
    select: { position: true },
    orderBy: { position: 'desc' },
  });
  return generateKeyBetween(last?.position ?? null, null);
}

/**
 * Writes the one `TaskEvent` of a status change. Every path that moves a task between columns
 * records it here — the card's `PATCH` (UL-280) and the board move (UL-295) — so the history
 * has one shape whatever the client was. Call it inside the transaction that changed the column.
 */
export async function recordTaskStatusChange(
  tx: Prisma.TransactionClient,
  change: {
    taskId: string;
    actor: { type: 'USER' | 'GITHUB' | 'SYSTEM'; id: string | null };
    from: TaskStatusColumn;
    to: TaskStatusColumn;
    deliveryId?: string | null;
  },
): Promise<void> {
  const snapshot = ({ id, name, category }: TaskStatusColumn) => ({ columnId: id, name, category });
  await tx.taskEvent.create({
    data: {
      taskId: change.taskId,
      actorType: change.actor.type,
      actorId: change.actor.id,
      kind: TASK_STATUS_EVENT_KIND,
      before: snapshot(change.from),
      after: snapshot(change.to),
      deliveryId: change.deliveryId ?? null,
    },
  });
}
