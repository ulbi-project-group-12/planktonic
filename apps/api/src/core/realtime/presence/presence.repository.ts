import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';

@Injectable()
export class PresenceRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Who sees this user's presence: the active members of every workspace the user belongs to,
   * read at the moment of the change, the user included.
   */
  async listAudience(userId: string): Promise<string[]> {
    const members = await this.prisma.workspaceMember.findMany({
      where: {
        workspace: { members: { some: { userId } } },
        user: { deactivatedAt: null },
      },
      select: { userId: true },
      distinct: ['userId'],
    });
    return members.map((member) => member.userId);
  }
}
