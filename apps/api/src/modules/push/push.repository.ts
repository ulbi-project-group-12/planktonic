import { Injectable } from '@nestjs/common';
import { DEFAULT_LOCALE, type Locale } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { ChannelType, Prisma, PushPlatform } from '../../generated/prisma/client.js';
import { toWorkHours } from '../notifications/work-hours.service.js';
import type { PushFacts } from './should-push.js';

export interface DeliverableDevice {
  id: string;
  userId: string;
  platform: PushPlatform;
  token: string;
}

export interface PushMessage {
  id: string;
  channelId: string;
  seq: bigint;
  authorId: string;
  authorName: string;
  bodyText: string;
  createdAt: Date;
  channel: { type: ChannelType; name: string | null; workspaceId: string; archived: boolean };
}

/**
 * Members of a channel who may still read it: an active account that is still a member of the
 * workspace. Leaving a workspace keeps the DM and group rows (only private channel memberships are
 * removed), so the workspace check is what stops a removed member's pushes, as it stops their HTTP
 * and socket reads (AccessRepository).
 */
function readers(channelId: string, workspaceId: string) {
  return {
    channelId,
    user: { deactivatedAt: null, workspaceMemberships: { some: { workspaceId } } },
  } satisfies Prisma.ChannelMemberWhereInput;
}

@Injectable()
export class PushRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The message a job names, or null when it is gone or soft-deleted by now. A thread reply has no
   * channel `seq` (UL-242) and is never queued for push, so it reads as null too.
   */
  async findMessage(id: string): Promise<PushMessage | null> {
    const row = await this.prisma.message.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        channelId: true,
        seq: true,
        authorId: true,
        bodyText: true,
        createdAt: true,
        author: { select: { name: true } },
        channel: { select: { type: true, name: true, workspaceId: true, archivedAt: true } },
      },
    });
    if (row?.seq == null) return null;
    return {
      id: row.id,
      channelId: row.channelId,
      seq: row.seq,
      authorId: row.authorId,
      authorName: row.author.name,
      bodyText: row.bodyText,
      createdAt: row.createdAt,
      channel: {
        type: row.channel.type,
        name: row.channel.name,
        workspaceId: row.channel.workspaceId,
        archived: row.channel.archivedAt !== null,
      },
    };
  }

  /** The members of the channel other than `exceptUserId` who may still read it. */
  async findChannelRecipients(
    channelId: string,
    workspaceId: string,
    exceptUserId: string,
  ): Promise<string[]> {
    const rows = await this.prisma.channelMember.findMany({
      where: { ...readers(channelId, workspaceId), userId: { not: exceptUserId } },
      select: { userId: true },
    });
    return rows.map((row) => row.userId);
  }

  /**
   * What `shouldPush` decides on for each of these people, as it is now (UL-724): their quiet time,
   * read pointer and mention, all but the level, and the language to write to them in. Who can no
   * longer read the channel is not in the map.
   */
  async findFacts(
    message: PushMessage,
    userIds: string[],
  ): Promise<Map<string, Omit<PushFacts, 'level'> & { locale: Locale }>> {
    const { id: messageId, channelId, seq, authorId, channel } = message;
    const rows = await this.prisma.channelMember.findMany({
      where: { ...readers(channelId, channel.workspaceId), userId: { in: userIds } },
      select: {
        userId: true,
        channel: { select: { archivedAt: true } },
        user: {
          select: {
            dndUntil: true,
            tz: true,
            locale: true,
            workHours: true,
            channelReadStates: { where: { channelId }, select: { lastReadSeq: true } },
            mentions: { where: { messageId }, select: { id: true } },
          },
        },
      },
    });
    return new Map(
      rows.map(({ userId, channel: { archivedAt }, user }) => [
        userId,
        {
          isAuthor: userId === authorId,
          archived: archivedAt !== null,
          mentioned: user.mentions.length > 0,
          read: (user.channelReadStates[0]?.lastReadSeq ?? 0n) >= seq,
          dndUntil: user.dndUntil,
          tz: user.tz,
          workHours: toWorkHours(user.workHours),
          // users_locale_check constrains the column, so the string is a Locale.
          locale: (user.locale as Locale | null) ?? DEFAULT_LOCALE,
        },
      ]),
    );
  }

  /**
   * Devices of these users whose session is still live. A revoked session has no devices left
   * (the trigger of UL-496); an expired one keeps its rows until a cleanup, so it is filtered here.
   */
  findDeliverableDevices(userIds: string[], now: Date): Promise<DeliverableDevice[]> {
    if (userIds.length === 0) return Promise.resolve([]);
    return this.prisma.pushDevice.findMany({
      where: {
        userId: { in: userIds },
        session: { revokedAt: null, expiresAt: { gt: now } },
      },
      select: { id: true, userId: true, platform: true, token: true },
    });
  }

  /**
   * Deletes the rows whose token the push service called dead. Matching the token too leaves a
   * row alone if the device sent a new token in the meantime.
   *
   * A row somebody else is changing is skipped, as in PushSubscriptionsRepository: a revoke of
   * several sessions deletes their rows in the order of the sessions, so waiting for one here while
   * holding another could deadlock with it. The next push to a skipped dead token deletes it.
   */
  async deleteDead(devices: Pick<DeliverableDevice, 'id' | 'token'>[]): Promise<number> {
    if (devices.length === 0) return 0;
    const ids = devices.map(({ id }) => id);
    const tokens = devices.map(({ token }) => token);
    return this.prisma.$executeRaw`
      DELETE FROM push_devices WHERE id IN (
        SELECT d.id FROM push_devices d
        JOIN unnest(${ids}::uuid[], ${tokens}::text[]) AS dead(id, token)
          ON d.id = dead.id AND d.token = dead.token
        FOR UPDATE OF d SKIP LOCKED
      )`;
  }
}
