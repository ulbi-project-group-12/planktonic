import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { ChannelType, Prisma } from '../../generated/prisma/client.js';

@Injectable()
export class AiIndexCommandRepository {
  constructor(private readonly prisma: PrismaService) {}

  transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn);
  }

  findChannel(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<{ type: ChannelType; name: string | null } | null> {
    return tx.channel.findUnique({ where: { id }, select: { type: true, name: true } });
  }

  findProject(tx: Prisma.TransactionClient, id: string): Promise<{ key: string } | null> {
    return tx.project.findUnique({ where: { id }, select: { key: true } });
  }
}
