import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { MessageRow } from '../messages/messages.repository.js';

const MESSAGE_FIELDS = {
  id: true,
  seq: true,
  channelId: true,
  authorId: true,
  clientMsgId: true,
  body: true,
  createdAt: true,
  editedAt: true,
  deletedAt: true,
  deletedById: true,
  version: true,
  parentId: true,
  threadSeq: true,
  replyCount: true,
  lastReplyAt: true,
  forwardedFromId: true,
  forwardedChannelId: true,
  forwardedBody: true,
  forwardedCreatedAt: true,
  kind: true,
} as const;

export interface SavedMessageRow {
  createdAt: Date;
  message: MessageRow & {
    channel: {
      id: string;
      type: 'PUBLIC' | 'PRIVATE' | 'DM' | 'GROUP';
      name: string | null;
      project: { key: string } | null;
    };
  };
}

/** Prisma access for personal saved messages (UL-250). Every query is scoped to one user. */
@Injectable()
export class SavedMessagesRepository {
  constructor(private readonly prisma: PrismaService) {}

  findWorkspaceBySlug(slug: string) {
    return this.prisma.workspace.findUnique({ where: { slug }, select: { id: true } });
  }

  /** The message if it is in that channel; `deletedAt` tells a tombstone. */
  findMessageInChannel(channelId: string, messageId: string) {
    return this.prisma.message.findFirst({
      where: { id: messageId, channelId },
      select: { id: true, deletedAt: true },
    });
  }

  /** Idempotent: saving a saved message keeps the first save and its time. */
  async save(userId: string, messageId: string): Promise<void> {
    await this.prisma.savedMessage.createMany({
      data: [{ userId, messageId }],
      skipDuplicates: true,
    });
  }

  /** Idempotent: removing what is not saved changes nothing. */
  async remove(userId: string, channelId: string, messageId: string): Promise<void> {
    await this.prisma.savedMessage.deleteMany({
      where: { userId, messageId, message: { channelId } },
    });
  }

  async listIdsInChannel(userId: string, channelId: string): Promise<string[]> {
    const rows = await this.prisma.savedMessage.findMany({
      where: { userId, message: { channelId } },
      orderBy: [{ createdAt: 'desc' }, { messageId: 'desc' }],
      select: { messageId: true },
    });
    return rows.map(({ messageId }) => messageId);
  }

  /**
   * One page of the user's saves in `channelIds`, newest first, keyset-paged on
   * `(createdAt, messageId)` so equal timestamps neither repeat nor skip.
   */
  list(
    userId: string,
    channelIds: string[],
    take: number,
    before?: { savedAt: Date; messageId: string },
  ): Promise<SavedMessageRow[]> {
    return this.prisma.savedMessage.findMany({
      where: {
        userId,
        message: { channelId: { in: channelIds } },
        ...(before && {
          OR: [
            { createdAt: { lt: before.savedAt } },
            { createdAt: before.savedAt, messageId: { lt: before.messageId } },
          ],
        }),
      },
      orderBy: [{ createdAt: 'desc' }, { messageId: 'desc' }],
      take,
      select: {
        createdAt: true,
        message: {
          select: {
            ...MESSAGE_FIELDS,
            channel: {
              select: { id: true, type: true, name: true, project: { select: { key: true } } },
            },
          },
        },
      },
    });
  }
}
