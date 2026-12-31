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

  /** With its event: held Telegram messages move to the new end (UL-358). */
  async setUntil(userId: string, until: Date | null): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { dndUntil: until } });
      await this.outbox.add(tx, 'quiet_time.changed', { userId });
    });
  }
}
