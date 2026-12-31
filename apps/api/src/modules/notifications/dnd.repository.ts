import { Injectable } from '@nestjs/common';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

@Injectable()
export class DndRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  async getUntil(userId: string): Promise<Date | null> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { dndUntil: true },
    });
    return user.dndUntil;
  }

  /**
   * With the event of a change: held Telegram messages move to the new end (UL-358). The row is locked
   * for the comparison, or two requests at once could each miss the change of the other.
   */
  async setUntil(userId: string, until: Date | null): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<{ changed: boolean }[]>`
        SELECT dnd_until IS DISTINCT FROM ${until?.toISOString() ?? null}::timestamptz AS changed
        FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
      await tx.user.update({ where: { id: userId }, data: { dndUntil: until } });
      if (user?.changed) await this.outbox.add(tx, 'quiet_time.changed', { userId });
    });
  }
}
