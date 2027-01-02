import { Injectable } from '@nestjs/common';
import { PINS_PER_CHANNEL_MAX } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { MessageRow } from '../messages/messages.repository.js';

export interface PinRow {
  channelId: string;
  messageId: string;
  pinnedById: string;
  pinnedAt: Date;
  message: MessageRow;
}

/** A pin and whether this call created it (a repeated pin returns the first one, `false`). */
export interface PinResult {
  row: PinRow;
  created: boolean;
  /** The connection a pull request message is about (UL-330); null without one. */
  projectRepoId: string | null;
}

/** Data access of the channel pins (UL-248). Access decisions stay in `PinsService`. */
@Injectable()
export class PinsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Pins an active message of the channel, idempotently: a message that is already pinned keeps
   * its first pin (who and when), and the call returns it. `null` when the message does not exist,
   * belongs to another channel, is deleted or is a thread reply (the channel routes see roots
   * only, UL-242). `created` says whether this call inserted the row,
   * so only a real change is announced (UL-249).
   *
   * `'limit'` when the channel holds `PINS_PER_CHANNEL_MAX` pins and this message is not one of them
   * (UL-920). The pins of a channel are counted under a lock only this method takes, so two at once
   * cannot both take the last place. Not the channel row: a send or a delete holds that, and a pin
   * must not wait for them.
   *
   * The message row is read `FOR SHARE`: a concurrent soft delete (an `UPDATE` of that row) either
   * commits first, and the pin sees the tombstone, or waits for the pin to commit and then removes
   * it in its own transaction. So a deleted message never keeps a pin.
   */
  async pin(
    channelId: string,
    messageId: string,
    userId: string,
  ): Promise<PinResult | 'limit' | null> {
    return this.prisma.$transaction(async (tx) => {
      // Taken first, and by this method only, so it closes no cycle with the row locks below.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`pins:${channelId.toLowerCase()}`}))`;
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM messages
        WHERE id = ${messageId}::uuid AND channel_id = ${channelId}::uuid AND deleted_at IS NULL
          AND parent_id IS NULL
        FOR SHARE`;
      if (rows.length === 0) return null;
      // The message first: a pinned one takes no new place, whatever the count. An unpin, which
      // takes no lock, may remove it before the insert below; the insert then puts it back in the
      // place it had, and no other pin can have taken that place while this lock is held.
      if ((await tx.pin.count({ where: { channelId, messageId } })) === 0) {
        const held = await tx.pin.count({ where: { channelId, message: { deletedAt: null } } });
        if (held >= PINS_PER_CHANNEL_MAX) return 'limit';
      }
      const { count } = await tx.pin.createMany({
        data: [{ channelId, messageId, pinnedById: userId }],
        skipDuplicates: true,
      });
      const row = await tx.pin.findUniqueOrThrow({
        where: { channelId_messageId: { channelId, messageId } },
        include: { message: true },
      });
      const about = await tx.pullRequestMessage.findUnique({
        where: { messageId },
        select: { pullRequest: { select: { projectRepoId: true } } },
      });
      const projectRepoId = about?.pullRequest.projectRepoId ?? null;
      return { row, created: count === 1, projectRepoId };
    });
  }

  /**
   * Removes the pin; unpinning a message that is not pinned changes nothing. Returns whether a
   * pin was removed, so only a real change is announced (UL-249).
   */
  async unpin(channelId: string, messageId: string): Promise<boolean> {
    const { count } = await this.prisma.pin.deleteMany({ where: { channelId, messageId } });
    return count > 0;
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
