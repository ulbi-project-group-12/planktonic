import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';

@Injectable()
export class DndRepository {
  constructor(private readonly prisma: PrismaService) {}

  async getUntil(userId: string): Promise<Date | null> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { dndUntil: true },
    });
    return user.dndUntil;
  }

  async setUntil(userId: string, until: Date | null): Promise<void> {
    await this.prisma.user.update({ where: { id: userId }, data: { dndUntil: until } });
  }
}
