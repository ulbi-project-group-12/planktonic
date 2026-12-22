import { Injectable } from '@nestjs/common';
import { DEFAULT_NOTIFICATION_LEVEL, type NotificationLevel } from '@app/contracts';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/**
 * Reads `NotificationPref` of channels (UL-348). A user without a row is at the default level.
 * The write is `NotificationLevelWriteRepository`, which only the api needs.
 */
@Injectable()
export class NotificationLevelRepository {
  constructor(private readonly prisma: PrismaService) {}

  async find(userId: string, channelId: string): Promise<NotificationLevel> {
    const pref = await this.prisma.notificationPref.findUnique({
      where: {
        userId_scopeType_scopeId: { userId, scopeType: 'CHANNEL', scopeId: channelId },
      },
      select: { level: true },
    });
    return pref?.level ?? DEFAULT_NOTIFICATION_LEVEL;
  }

  /** The stored levels of several users in one query; a user without a row is not in the map. */
  async findMany(
    userIds: string[],
    channelId: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<Map<string, NotificationLevel>> {
    if (userIds.length === 0) return new Map();
    const prefs = await client.notificationPref.findMany({
      where: { userId: { in: userIds }, scopeType: 'CHANNEL', scopeId: channelId },
      select: { userId: true, level: true },
    });
    return new Map(prefs.map(({ userId, level }) => [userId, level]));
  }
}
