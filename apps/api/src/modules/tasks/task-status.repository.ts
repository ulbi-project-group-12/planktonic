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
 * The column an automatic move goes to (UL-326): the first of the category in board order, or null
 * when the project has none. Not locked: pass its id to `findProjectColumnForMove`.
 */
export function firstColumnOfCategory(
  tx: Prisma.TransactionClient,
  projectId: string,
  category: ColumnCategory,
): Promise<TaskStatusColumn | null> {
  return tx.boardColumn.findFirst({
    where: { projectId, category },
    select: { id: true, name: true, category: true },
    orderBy: { position: 'asc' },
  });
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
 * records it here — the card's `PATCH` (UL-280), the board move (UL-295) and the automatic moves
 * (UL-326) — so the history has one shape whatever the client was. Call it inside the transaction
 * that changed the column.
 */
export async function recordTaskStatusChange(
  tx: Prisma.TransactionClient,
  change: {
    taskId: string;
    actor: { type: 'USER' | 'GITHUB' | 'SYSTEM'; id: string | null };
    from: TaskStatusColumn;
    to: TaskStatusColumn;
    deliveryId?: string | null;
    pullRequestId?: string | null;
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
      pullRequestId: change.pullRequestId ?? null,
      // Now, under the lock of the task: an automatic move gives way to a later step of a person,
      // and the start of a transaction that waited for a column would look too early.
      createdAt: new Date(),
    },
  });
}
