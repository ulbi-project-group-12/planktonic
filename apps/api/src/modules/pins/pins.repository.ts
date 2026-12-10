import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { MessageRow } from '../messages/messages.repository.js';

export interface PinRow {
  channelId: string;
  messageId: string;
  pinnedById: string;
  pinnedAt: Date;
  message: MessageRow;
}

/** Data access of the channel pins (UL-248). Access decisions stay in `PinsService`. */
@Injectable()
export class PinsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Pins an active message of the channel, idempotently: a message that is already pinned keeps
   * its first pin (who and when), and the call returns it. `null` when the message does not exist,
   * belongs to another channel or is deleted.
   *
   * The message row is read `FOR SHARE`: a concurrent soft delete (an `UPDATE` of that row) either
   * commits first, and the pin sees the tombstone, or waits for the pin to commit and then removes
   * it in its own transaction. So a deleted message never keeps a pin.
   */
  async pin(channelId: string, messageId: string, userId: string): Promise<PinRow | null> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM messages
        WHERE id = ${messageId}::uuid AND channel_id = ${channelId}::uuid AND deleted_at IS NULL
        FOR SHARE`;
      if (rows.length === 0) return null;
      await tx.pin.createMany({
        data: [{ channelId, messageId, pinnedById: userId }],
        skipDuplicates: true,
      });
      return tx.pin.findUniqueOrThrow({
        where: { channelId_messageId: { channelId, messageId } },
        include: { message: true },
      });
    });
  }

  /** Removes the pin; unpinning a message that is not pinned changes nothing. */
  async unpin(channelId: string, messageId: string): Promise<void> {
    await this.prisma.pin.deleteMany({ where: { channelId, messageId } });
  }

  /**
   * Every pin of the channel, the newest pin first. Deleted messages lose their pins when they are
   * deleted; the filter only guards against a row that predates that rule.
   */
  list(channelId: string): Promise<PinRow[]> {
    return this.prisma.pin.findMany({
      where: { channelId, message: { deletedAt: null } },
      include: { message: true },
      orderBy: [{ pinnedAt: 'desc' }, { messageId: 'desc' }],
    });
  }
}
