import { Injectable } from '@nestjs/common';
import type { GithubDeliveryStatus } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** A delivery as the worker reads it (UL-319). */
export interface StoredDelivery {
  deliveryId: string;
  event: string;
  action: string | null;
  installationId: bigint | null;
  payload: unknown;
  status: GithubDeliveryStatus;
}

// What `last_error` holds at most (its column is VARCHAR(1000)).
const MAX_ERROR_LENGTH = 1000;

export interface NewDelivery {
  deliveryId: string;
  event: string;
  action: string | null;
  installationId: bigint | null;
  payload: object;
}

/** `github_deliveries`: the route's intake (UL-318) and the worker's bookkeeping (UL-319). */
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

  async find(deliveryId: string): Promise<StoredDelivery | null> {
    return this.prisma.githubDelivery.findUnique({
      where: { deliveryId },
      select: {
        deliveryId: true,
        event: true,
        action: true,
        installationId: true,
        payload: true,
        status: true,
      },
    });
  }

  /** One more processing attempt, counted before the work starts. */
  async countAttempt(deliveryId: string): Promise<void> {
    await this.prisma.githubDelivery.updateMany({
      where: { deliveryId },
      data: { attempts: { increment: 1 } },
    });
  }

  /** PENDING → DONE or IGNORED. A delivery settled meanwhile is left as it is. */
  async settle(deliveryId: string, status: 'DONE' | 'IGNORED'): Promise<void> {
    await this.prisma.githubDelivery.updateMany({
      where: { deliveryId, status: 'PENDING' },
      data: { status, processedAt: new Date(), lastError: null },
    });
  }

  /** PENDING → FAILED with the last error, cut to the column's size. */
  async fail(deliveryId: string, error: string): Promise<void> {
    await this.prisma.githubDelivery.updateMany({
      where: { deliveryId, status: 'PENDING' },
      data: {
        status: 'FAILED',
        processedAt: new Date(),
        lastError: error.length > MAX_ERROR_LENGTH ? error.slice(0, MAX_ERROR_LENGTH) : error,
      },
    });
  }
}
