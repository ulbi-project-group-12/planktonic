import { Injectable } from '@nestjs/common';
import type { PushSubscriptionRequest } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';

export interface StoredPushSubscription {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

const SELECT = { id: true, endpoint: true, p256dh: true, auth: true } as const;

@Injectable()
export class PushSubscriptionsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Saves this browser's subscription for `userId`. The endpoint identifies the browser: a second
   * call from it (new keys after a resubscribe, or another user signing in on a shared computer)
   * updates the row instead of adding one, so a browser never gets one notification twice.
   */
  async upsert(
    userId: string,
    { endpoint, keys }: PushSubscriptionRequest,
    userAgent: string | null,
  ): Promise<void> {
    await this.prisma.pushSubscription.upsert({
      where: { endpoint },
      create: { userId, endpoint, p256dh: keys.p256dh, auth: keys.auth, userAgent },
      update: { userId, p256dh: keys.p256dh, auth: keys.auth, userAgent },
    });
  }

  /** Deletes the user's own subscription for `endpoint`; someone else's row is left alone. */
  async deleteOwn(userId: string, endpoint: string): Promise<void> {
    await this.prisma.pushSubscription.deleteMany({ where: { userId, endpoint } });
  }

  listForUser(userId: string): Promise<StoredPushSubscription[]> {
    return this.prisma.pushSubscription.findMany({
      where: { userId },
      select: SELECT,
      orderBy: { createdAt: 'asc' },
    });
  }

  async deleteByIds(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.prisma.pushSubscription.deleteMany({ where: { id: { in: ids } } });
  }
}
