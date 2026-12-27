import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { ActorType, Prisma } from '../../generated/prisma/client.js';

export interface TaskEventRow {
  id: bigint;
  kind: string;
  actorType: ActorType;
  actor: { id: string; name: string } | null;
  before: Prisma.JsonValue;
  after: Prisma.JsonValue;
  createdAt: Date;
  pullRequest: { number: number; title: string; url: string; projectRepoId: string } | null;
}

/** Prisma access for a task's history (UL-282, STACK §3.1). */
@Injectable()
export class TaskEventsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Up to `take` events of one task with an id below `beforeId`, newest first. The
   * `[taskId, id]` index serves both the filter and the order.
   */
  listByTask(taskId: string, beforeId: bigint | undefined, take: number): Promise<TaskEventRow[]> {
    return this.prisma.taskEvent.findMany({
      where: { taskId, ...(beforeId === undefined ? {} : { id: { lt: beforeId } }) },
      orderBy: { id: 'desc' },
      take,
      select: {
        id: true,
        kind: true,
        actorType: true,
        actor: { select: { id: true, name: true } },
        before: true,
        after: true,
        createdAt: true,
        pullRequest: { select: { number: true, title: true, url: true, projectRepoId: true } },
      },
    });
  }
}
