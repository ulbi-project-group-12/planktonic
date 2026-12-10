import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { ChannelType, PushPlatform } from '../../generated/prisma/client.js';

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
  channel: { type: ChannelType; name: string | null; workspaceId: string; archived: boolean };
}

@Injectable()
export class PushRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The message a job names, or null when it is gone or soft-deleted by now. */
  async findMessage(id: string): Promise<PushMessage | null> {
    const row = await this.prisma.message.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        channelId: true,
        seq: true,
        authorId: true,
        bodyText: true,
        author: { select: { name: true } },
        channel: { select: { type: true, name: true, workspaceId: true, archivedAt: true } },
      },
    });
    if (!row) return null;
    return {
      id: row.id,
      channelId: row.channelId,
      seq: row.seq,
      authorId: row.authorId,
      authorName: row.author.name,
      bodyText: row.bodyText,
      channel: {
        type: row.channel.type,
        name: row.channel.name,
        workspaceId: row.channel.workspaceId,
        archived: row.channel.archivedAt !== null,
      },
    };
  }

  /** Members of the channel other than `exceptUserId` whose account is active. */
  async findChannelRecipients(channelId: string, exceptUserId: string): Promise<string[]> {
    const rows = await this.prisma.channelMember.findMany({
      where: { channelId, userId: { not: exceptUserId }, user: { deactivatedAt: null } },
      select: { userId: true },
    });
    return rows.map((row) => row.userId);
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
   */
  async deleteDead(devices: Pick<DeliverableDevice, 'id' | 'token'>[]): Promise<number> {
    if (devices.length === 0) return 0;
    const result = await this.prisma.pushDevice.deleteMany({
      where: { OR: devices.map(({ id, token }) => ({ id, token })) },
    });
    return result.count;
  }
}
