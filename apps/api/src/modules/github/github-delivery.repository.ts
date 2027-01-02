import { Injectable } from '@nestjs/common';
import type { GithubDeliveryStatus } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { deliveryTime } from './installation-log.js';

/** A delivery as the worker reads it (UL-319). */
export interface StoredDelivery {
  deliveryId: string;
  event: string;
  action: string | null;
  installationId: bigint | null;
  payload: unknown;
  status: GithubDeliveryStatus;
}

/** A PENDING delivery as the sweep lists it. */
export interface WaitingDelivery {
  deliveryId: string;
  event: string;
  receivedAt: Date;
}

/** Whether an event of a repository may be handled now (UL-1024). */
export type InstallationGate = 'open' | 'wait' | 'suspended';

// What `last_error` holds at most (its column is VARCHAR(1000)).
const MAX_ERROR_LENGTH = 1000;

export interface NewDelivery {
  deliveryId: string;
  event: string;
  action: string | null;
  installationId: bigint | null;
  payload: object;
  /** Nothing to do from the start: stored settled, so that a redelivery is recognised. */
  ignored?: boolean;
}

/** `github_deliveries`: the route's intake (UL-318) and the worker's bookkeeping (UL-319). */
@Injectable()
export class GithubDeliveryRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * INSERT … ON CONFLICT DO NOTHING on the delivery id: true when this call stored the row. Of
   * two concurrent calls with one id exactly one gets true, with no read-then-write window.
   */
  async insertIfNew({ ignored = false, ...delivery }: NewDelivery): Promise<boolean> {
    const { count } = await this.prisma.githubDelivery.createMany({
      data: [
        ignored ? { ...delivery, status: 'IGNORED' as const, processedAt: new Date() } : delivery,
      ],
      skipDuplicates: true,
    });
    return count === 1;
  }

  /** Whether a project is connected to the repository, through whatever installation. */
  async isConnected(repoId: bigint): Promise<boolean> {
    const row = await this.prisma.projectRepo.findUnique({
      where: { repoId },
      select: { id: true },
    });
    return row !== null;
  }

  async status(deliveryId: string): Promise<GithubDeliveryStatus | null> {
    const row = await this.prisma.githubDelivery.findUnique({
      where: { deliveryId },
      select: { status: true },
    });
    return row?.status ?? null;
  }

  /** FAILED → PENDING with a new count, guarded: true for the one call that made the change. */
  async reopenFailed(deliveryId: string): Promise<boolean> {
    const { count } = await this.prisma.githubDelivery.updateMany({
      where: { deliveryId, status: 'FAILED' },
      data: { status: 'PENDING', attempts: 0 },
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

  /**
   * `wait`: the installation was created or resumed by an event that is not handled yet, so whose
   * events these are is not known. `suspended`: the event is from after the suspension.
   */
  async installationGate(deliveryId: string, installationId: bigint): Promise<InstallationGate> {
    const pending = await this.prisma.githubDelivery.findFirst({
      where: {
        status: 'PENDING',
        event: 'installation',
        action: { in: ['created', 'unsuspend'] },
        installationId,
      },
      select: { deliveryId: true },
    });
    if (pending) return 'wait';
    const installation = await this.prisma.githubInstallation.findUnique({
      where: { id: installationId },
      select: { suspendedAt: true },
    });
    if (!installation?.suspendedAt) return 'open';
    const { receivedAt } = await this.prisma.githubDelivery.findUniqueOrThrow({
      where: { deliveryId },
      select: { receivedAt: true },
    });
    return deliveryTime(deliveryId, receivedAt) > installation.suspendedAt ? 'suspended' : 'open';
  }

  /** PENDING deliveries received before `before`, oldest first, after the last one of a page. */
  listPending(before: Date, limit: number, after?: WaitingDelivery): Promise<WaitingDelivery[]> {
    return this.prisma.githubDelivery.findMany({
      where: {
        status: 'PENDING',
        receivedAt: { lt: before },
        ...(after && {
          OR: [
            { receivedAt: { gt: after.receivedAt } },
            { receivedAt: after.receivedAt, deliveryId: { gt: after.deliveryId } },
          ],
        }),
      },
      orderBy: [{ receivedAt: 'asc' }, { deliveryId: 'asc' }],
      take: limit,
      select: { deliveryId: true, event: true, receivedAt: true },
    });
  }

  /** The attempts of a PENDING delivery; null when it is settled or gone. */
  async pendingAttempts(deliveryId: string): Promise<number | null> {
    const row = await this.prisma.githubDelivery.findUnique({
      where: { deliveryId, status: 'PENDING' },
      select: { attempts: true },
    });
    return row?.attempts ?? null;
  }

  /** The sweep queued it again: counts as an attempt, so that the number of times has an end. */
  async countRequeue(deliveryId: string): Promise<void> {
    await this.prisma.githubDelivery.updateMany({
      where: { deliveryId, status: 'PENDING' },
      data: { attempts: { increment: 1 } },
    });
  }

  /** PENDING → FAILED unless someone has worked on it or reopened it since `attempts` was read. */
  async giveUp(deliveryId: string, attempts: number, reason: string): Promise<boolean> {
    const { count } = await this.prisma.githubDelivery.updateMany({
      where: { deliveryId, status: 'PENDING', attempts },
      data: { status: 'FAILED', processedAt: new Date(), lastError: reason },
    });
    return count === 1;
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
