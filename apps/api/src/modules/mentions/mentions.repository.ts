import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { findMentionNames } from '../messages/mention-names.repository.js';

export interface MentionRow {
  id: string;
  kind: 'USER' | 'HERE';
  createdAt: Date;
  message: {
    id: string;
    seq: bigint | null;
    parentId: string | null;
    body: string;
    bodyText: string;
    author: { id: string; name: string };
  };
  channel: { id: string; name: string | null; type: 'PUBLIC' | 'PRIVATE' | 'DM' | 'GROUP' };
}

/** Prisma reads of one user's mentions (UL-311). */
@Injectable()
export class MentionsRepository {
  constructor(private readonly prisma: PrismaService) {}

  findWorkspaceBySlug(slug: string) {
    return this.prisma.workspace.findUnique({ where: { slug }, select: { id: true } });
  }

  findMentionNames(workspaceId: string, bodies: readonly string[]) {
    return findMentionNames(this.prisma, workspaceId, bodies);
  }

  /**
   * One page of the user's mentions in `channelIds`, newest first, keyset-paged on
   * `(createdAt, id)` so equal timestamps neither repeat nor skip. A delete removes the message's
   * mentions in its own transaction; the `deletedAt` filter is the second lock on a deleted text.
   */
  listInChannels(
    userId: string,
    channelIds: string[],
    take: number,
    before?: { createdAt: Date; id: string },
  ): Promise<MentionRow[]> {
    return this.prisma.mention.findMany({
      where: {
        userId,
        channelId: { in: channelIds },
        message: { deletedAt: null },
        ...(before && {
          OR: [
            { createdAt: { lt: before.createdAt } },
            { createdAt: before.createdAt, id: { lt: before.id } },
          ],
        }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
      select: {
        id: true,
        kind: true,
        createdAt: true,
        message: {
          select: {
            id: true,
            seq: true,
            parentId: true,
            body: true,
            bodyText: true,
            author: { select: { id: true, name: true } },
          },
        },
        channel: { select: { id: true, name: true, type: true } },
      },
    });
  }
}
