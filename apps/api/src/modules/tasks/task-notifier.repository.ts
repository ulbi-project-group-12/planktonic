import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** The task as it is when its event is handled: what decides whether to still notify. */
export interface NotifiedTask {
  projectId: string;
  workspaceId: string;
  assigneeId: string | null;
  blocked: boolean;
  /** In a column of the `DONE` category, as the deadline scan counts it (UL-309). */
  done: boolean;
  dueAt: Date | null;
}

/** The worker's database access for task notifications (UL-345). */
@Injectable()
export class TaskNotifierRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Null when the task is gone: tasks are deleted for good, there is no mark to check. */
  async findTask(id: string): Promise<NotifiedTask | null> {
    const task = await this.prisma.task.findUnique({
      where: { id },
      select: {
        projectId: true,
        assigneeId: true,
        blockedReason: true,
        dueAt: true,
        column: { select: { category: true } },
        project: { select: { workspaceId: true } },
      },
    });
    return (
      task && {
        projectId: task.projectId,
        workspaceId: task.project.workspaceId,
        assigneeId: task.assigneeId,
        blocked: task.blockedReason !== null,
        done: task.column.category === 'DONE',
        dueAt: task.dueAt,
      }
    );
  }
}
