import { Injectable } from '@nestjs/common';
import type { NotificationLevel } from '@app/contracts';
import type { MessageSendFacts } from '../../core/access/access.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { MessagesRepository } from '../messages/messages.repository.js';

/** Writes `NotificationPref` of channels (UL-348). */
@Injectable()
export class NotificationLevelWriteRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly messages: MessagesRepository,
  ) {}

  /**
   * Stores the level if `canRead` still allows it on the facts read under row locks, the same
   * locks in the same order as a send: a removal from the channel either commits first and is
   * seen here, or waits for this write. `false` when it does not allow it, and nothing is
   * written. Idempotent; of two parallel writes the last one wins.
   */
  save(
    userId: string,
    channelId: string,
    level: NotificationLevel,
    canRead: (facts: MessageSendFacts) => boolean,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const facts = await this.messages.readSendFacts(tx, channelId, userId);
      if (facts === null || !canRead(facts)) return false;
      const key = { userId, scopeType: 'CHANNEL' as const, scopeId: channelId };
      await tx.notificationPref.upsert({
        where: { userId_scopeType_scopeId: key },
        create: { ...key, level },
        update: { level },
      });
      return true;
    });
  }
}
