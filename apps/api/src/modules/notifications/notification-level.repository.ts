import { Injectable } from '@nestjs/common';
import { DEFAULT_NOTIFICATION_LEVEL, type NotificationLevel } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** `NotificationPref` of channels (UL-348). A user without a row is at the default level. */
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
  async findMany(userIds: string[], channelId: string): Promise<Map<string, NotificationLevel>> {
    if (userIds.length === 0) return new Map();
    const prefs = await this.prisma.notificationPref.findMany({
      where: { userId: { in: userIds }, scopeType: 'CHANNEL', scopeId: channelId },
      select: { userId: true, level: true },
    });
    return new Map(prefs.map(({ userId, level }) => [userId, level]));
  }

  /** Idempotent; of two parallel writes the last one wins. */
  async save(userId: string, channelId: string, level: NotificationLevel): Promise<void> {
    const key = { userId, scopeType: 'CHANNEL' as const, scopeId: channelId };
    await this.prisma.notificationPref.upsert({
      where: { userId_scopeType_scopeId: key },
      create: { ...key, level },
      update: { level },
    });
  }
}
