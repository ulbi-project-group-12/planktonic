import { Injectable } from '@nestjs/common';
import { CHECKLIST_MAX_ITEMS } from '@app/contracts';
import { generateKeyBetween } from 'fractional-indexing';
import { PrismaService } from '../../core/prisma/prisma.service.js';

export interface ChecklistItemRow {
  id: string;
  text: string;
  done: boolean;
  position: string;
}

const itemSelect = { id: true, text: true, done: true, position: true } as const;

export type AddChecklistItemResult =
  | { status: 'added'; item: ChecklistItemRow }
  | { status: 'task_not_found' }
  | { status: 'full' }
  | { status: 'key_reused' };

/** Prisma access for task checklists (UL-281, STACK §3.1). */
@Injectable()
export class ChecklistRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * One task's items in display order. `position` collates as "C" in the database, so ORDER BY
   * matches the byte-wise order of the fractional keys; `id` only breaks a tie that the unique
   * index already rules out.
   */
  listForTask(taskId: string): Promise<ChecklistItemRow[]> {
    return this.prisma.checklistItem.findMany({
      where: { taskId },
      select: itemSelect,
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    });
  }

  /**
   * Appends an item after the current last one. The task row lock serializes concurrent appends,
   * so two of them can neither compute the same key nor push the list past its limit; the unique
   * `(task_id, position)` index stays the database's guard should that invariant ever break.
   *
   * A repeat with the client's key (UL-592) gets the stored item, also on a full list. One lookup is
   * enough: it runs under the lock, so of two simultaneous requests the second sees the item of the
   * first, and the unique `(task_id, client_request_id)` index is a guard as well.
   */
  addItem(
    projectId: string,
    number: number,
    text: string,
    key?: { clientRequestId: string; clientRequestHash: string },
  ): Promise<AddChecklistItemResult> {
    return this.prisma.$transaction(async (tx) => {
      const [task] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM tasks
        WHERE project_id = ${projectId}::uuid AND number = ${number}
        FOR UPDATE
      `;
      if (!task) return { status: 'task_not_found' };

      if (key) {
        const stored = await tx.checklistItem.findUnique({
          where: {
            taskId_clientRequestId: { taskId: task.id, clientRequestId: key.clientRequestId },
          },
          select: { ...itemSelect, clientRequestHash: true },
        });
        if (stored) {
          const { clientRequestHash, ...item } = stored;
          return clientRequestHash === key.clientRequestHash
            ? { status: 'added', item }
            : { status: 'key_reused' };
        }
      }

      const count = await tx.checklistItem.count({ where: { taskId: task.id } });
      if (count >= CHECKLIST_MAX_ITEMS) return { status: 'full' };

      const last = await tx.checklistItem.findFirst({
        where: { taskId: task.id },
        select: { position: true },
        orderBy: [{ position: 'desc' }, { id: 'desc' }],
      });
      const item = await tx.checklistItem.create({
        data: {
          taskId: task.id,
          text,
          position: generateKeyBetween(last?.position ?? null, null),
          ...key,
        },
        select: itemSelect,
      });
      return { status: 'added', item };
    });
  }

  /**
   * Sets the mark of one item of the task. The task is matched by its project and number in the
   * same statement, so an item id of another task is "not found" here. `null` means no such item.
   */
  async setDone(
    projectId: string,
    number: number,
    itemId: string,
    done: boolean,
  ): Promise<ChecklistItemRow | null> {
    // One statement: a delete racing between a separate update and read could otherwise turn a
    // successful write into a 404.
    const [item] = await this.prisma.checklistItem.updateManyAndReturn({
      where: { id: itemId, task: { projectId, number } },
      data: { done },
      select: itemSelect,
    });
    return item ?? null;
  }

  /** Deletes one item of the task; `false` when the task has no such item. */
  async deleteItem(projectId: string, number: number, itemId: string): Promise<boolean> {
    const { count } = await this.prisma.checklistItem.deleteMany({
      where: { id: itemId, task: { projectId, number } },
    });
    return count > 0;
  }
}
