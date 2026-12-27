import { Injectable } from '@nestjs/common';
import type { NotificationLevel, NotificationLevelResponse } from '@app/contracts';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { effectiveLevel, type StoredLevels } from './effective-level.js';

/**
 * Reads `NotificationPref` of channels (UL-348) and projects (UL-349). The write is
 * `NotificationLevelWriteRepository`, which only the api needs.
 */
@Injectable()
export class NotificationLevelRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The level that applies to the user in the channel. */
  async find(userId: string, channelId: string): Promise<NotificationLevel> {
    return (await this.findWithSource(userId, channelId)).level;
  }

  async findWithSource(userId: string, channelId: string): Promise<NotificationLevelResponse> {
    const stored = await this.readStored([userId], channelId, this.prisma);
    return effectiveLevel(stored.get(userId) ?? {});
  }

  /**
   * The levels that apply to several users in the channel, in one go; a user who set neither the
   * channel nor its project is not in the map and is at the default.
   */
  async findMany(
    userIds: string[],
    channelId: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<Map<string, NotificationLevel>> {
    if (userIds.length === 0) return new Map();
    const stored = await this.readStored(userIds, channelId, client);
    return new Map([...stored].map(([userId, levels]) => [userId, effectiveLevel(levels).level]));
  }

  /** The user's level of the project itself. */
  async findProjectLevel(userId: string, projectId: string): Promise<NotificationLevelResponse> {
    const pref = await this.prisma.notificationPref.findUnique({
      where: { userId_scopeType_scopeId: { userId, scopeType: 'PROJECT', scopeId: projectId } },
      select: { level: true },
    });
    return effectiveLevel({ project: pref?.level });
  }

  /** The ids of a project by its address. */
  async findProject(slug: string, key: string) {
    const project = await this.prisma.project.findFirst({
      where: { key, workspace: { slug } },
      select: { id: true, workspaceId: true },
    });
    return project && { projectId: project.id, workspaceId: project.workspaceId };
  }

  private async readStored(
    userIds: string[],
    channelId: string,
    client: Prisma.TransactionClient,
  ): Promise<Map<string, StoredLevels>> {
    const channel = await client.channel.findUnique({
      where: { id: channelId },
      select: { projectId: true },
    });
    const projectId = channel?.projectId;
    const prefs = await client.notificationPref.findMany({
      where: {
        userId: { in: userIds },
        OR: [
          { scopeType: 'CHANNEL', scopeId: channelId },
          // A DM and a group have no project.
          ...(projectId ? [{ scopeType: 'PROJECT' as const, scopeId: projectId }] : []),
        ],
      },
      select: { userId: true, scopeType: true, level: true },
    });
    const stored = new Map<string, StoredLevels>();
    for (const { userId, scopeType, level } of prefs) {
      const own = scopeType === 'CHANNEL' ? { channel: level } : { project: level };
      stored.set(userId, { ...stored.get(userId), ...own });
    }
    return stored;
  }
}
