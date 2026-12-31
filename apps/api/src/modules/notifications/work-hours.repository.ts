import { Injectable } from '@nestjs/common';
import type { WorkHours } from '@app/contracts';
import { Prisma } from '../../generated/prisma/client.js';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

@Injectable()
export class WorkHoursRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  /** The stored JSON as it is; the service checks it against the contract. */
  async get(userId: string): Promise<unknown> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { workHours: true },
    });
    return user.workHours;
  }

  /** With the event of a change, compared under a lock like `DndRepository.setUntil` (UL-358). */
  async set(userId: string, workHours: WorkHours | null): Promise<void> {
    const stored = workHours === null ? null : JSON.stringify(workHours);
    await this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<{ changed: boolean }[]>`
        SELECT work_hours IS DISTINCT FROM ${stored}::jsonb AS changed
        FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
      await tx.user.update({
        where: { id: userId },
        // SQL NULL, not the JSON value null: "not set" is the column being empty.
        data: { workHours: workHours ?? Prisma.DbNull },
      });
      if (user?.changed) await this.outbox.add(tx, 'quiet_time.changed', { userId });
    });
  }
}
