import { Injectable } from '@nestjs/common';
import type { GithubDeliveryStatus } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

export interface NewDelivery {
  deliveryId: string;
  event: string;
  action: string | null;
  installationId: bigint | null;
  payload: object;
}

/** `github_deliveries` (UL-318): the intake's three statements, nothing else. */
@Injectable()
export class GithubDeliveryRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * INSERT … ON CONFLICT DO NOTHING on the delivery id: true when this call stored the row. Of
   * two concurrent calls with one id exactly one gets true, with no read-then-write window.
   */
  async insertIfNew(delivery: NewDelivery): Promise<boolean> {
    const { count } = await this.prisma.githubDelivery.createMany({
      data: [delivery],
      skipDuplicates: true,
    });
    return count === 1;
  }

  async status(deliveryId: string): Promise<GithubDeliveryStatus | null> {
    const row = await this.prisma.githubDelivery.findUnique({
      where: { deliveryId },
      select: { status: true },
    });
    return row?.status ?? null;
  }

  /** FAILED → PENDING, guarded: true for the one call that made the change. */
  async reopenFailed(deliveryId: string): Promise<boolean> {
    const { count } = await this.prisma.githubDelivery.updateMany({
      where: { deliveryId, status: 'FAILED' },
      data: { status: 'PENDING' },
    });
    return count === 1;
  }
}
