import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { MessageKind } from '../../generated/prisma/client.js';

/** The message facts a linked-message row needs; the text is read, never copied (UL-287). */
const linkedMessageSelect = {
  id: true,
  channelId: true,
  deletedAt: true,
  kind: true,
  bodyText: true,
  author: { select: { name: true } },
} as const;

export interface TaskMessageLinkRow {
  createdAt: Date;
  message: {
    id: string;
    channelId: string;
    deletedAt: Date | null;
    kind: MessageKind;
    bodyText: string;
    author: { name: string };
  };
}

/** Prisma access for task ↔ message links (STACK §3.1, ADR-0003 `TaskMessageLink`). */
@Injectable()
export class TaskMessageLinksRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The links of a task whose message sits in one of `channelIds`, oldest link first. The
   * filter lives in the query, so a link to an unreadable channel never leaves the database.
   */
  listReadable(taskId: string, channelIds: readonly string[]): Promise<TaskMessageLinkRow[]> {
    if (channelIds.length === 0) return Promise.resolve([]);
    return this.prisma.taskMessageLink.findMany({
      where: { taskId, message: { channelId: { in: [...channelIds] } } },
      select: { createdAt: true, message: { select: linkedMessageSelect } },
      orderBy: [{ createdAt: 'asc' }, { messageId: 'asc' }],
    });
  }

  /**
   * Links the message, or keeps the existing link: linking twice is not an error, and the
   * answer keeps the first link's time and author. `INSERT … ON CONFLICT DO NOTHING` then a read,
   * rather than an upsert with a nested select: Prisma runs such an upsert as a read and an insert,
   * and two simultaneous PUTs (a double click) would turn the loser into a P2002 500.
   */
  async link(taskId: string, messageId: string, linkedById: string): Promise<TaskMessageLinkRow> {
    await this.prisma.taskMessageLink.createMany({
      data: [{ taskId, messageId, linkedById }],
      skipDuplicates: true,
    });
    return this.prisma.taskMessageLink.findUniqueOrThrow({
      where: { taskId_messageId: { taskId, messageId } },
      select: { createdAt: true, message: { select: linkedMessageSelect } },
    });
  }

  /** Removes the link if there is one; a missing link is already the wanted state. */
  async unlink(taskId: string, messageId: string): Promise<void> {
    await this.prisma.taskMessageLink.deleteMany({ where: { taskId, messageId } });
  }
}
