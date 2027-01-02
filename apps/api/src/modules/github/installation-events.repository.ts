import { Injectable } from '@nestjs/common';
import { AuditService } from '../../core/audit/audit.service.js';
import { withDeadlockRetry } from '../../core/prisma/deadlock.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import {
  type CreatedInstallation,
  type InstallationDelivery,
  InstallationLog,
  timeOfId,
} from './installation-log.js';
import { deleteConnection } from './project-repos.repository.js';

/** Why the system ended a connection: the `reason` of its audit record. */
export type LossReason =
  'installation_deleted' | 'repository_removed' | 'reinstalled_without_repository';

/** A connection that is gone, and who saw the repository right before. */
export interface LostConnection {
  projectId: string;
  projectKey: string;
  workspaceSlug: string;
  reason: LossReason;
  viewerIds: string[];
}

export type ListViewers = (
  projectRepoId: string,
  tx: Prisma.TransactionClient,
) => Promise<string[]>;

interface ConnectionRow {
  id: string;
  projectId: string;
  repoId: bigint;
  installationId: bigint;
  createdAt: Date;
  githubUpdatedAt: Date;
}

/** GitHub may make the delivery of an event a little after the event, and its clocks may differ. */
const RESUMED_AFTER_MS = 60_000;

/**
 * What the events of an App installation do to the connections (UL-1024). GitHub promises no order,
 * and a lost event can be redelivered days later, so a write never follows from one event alone: it
 * reads every stored delivery of the installation (`InstallationLog`) and compares with what is
 * stored. The rows are there, since a delivery is settled 30 days before it is deleted and GitHub
 * redelivers for 3.
 *
 * Lock order: one advisory lock for all these events (they are rare), the `github_installations`
 * rows, the `project_repos` rows by id. Connecting takes a key lock on its installation before it
 * inserts, so either it is seen here, or it finds the installation gone.
 */
@Injectable()
export class InstallationEventsRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * An installation is gone, and with it every connection through it. No time is compared: the id
   * is never used again, and a newer installation has another one.
   */
  applyDeleted(installationId: bigint, viewers: ListViewers): Promise<LostConnection[]> {
    return this.write(async (tx) => {
      await lockInstallations(tx, [installationId]);
      const lost: LostConnection[] = [];
      for (const row of await lockConnections(tx, [installationId])) {
        lost.push(await this.lose(tx, row, 'installation_deleted', viewers));
      }
      await tx.githubInstallation.deleteMany({ where: { id: installationId } });
      return lost;
    });
  }

  /**
   * An account has the App once at a time, so its older installations are gone. Their connections
   * move to the new one when it has the repository, and are lost when it does not.
   *
   * `created_at` of a stored installation is never before GitHub's own, so one that is not older than
   * the new one was made after it: then this event is the old one, and that installation stays.
   */
  applyCreated(
    installationId: bigint,
    created: CreatedInstallation,
    viewers: ListViewers,
  ): Promise<{ moved: string[]; lost: LostConnection[] }> {
    return this.write(async (tx) => {
      const { accountId, accountLogin, accountType, createdAt } = created;
      const older = await tx.githubInstallation.findMany({
        where: { accountId, id: { not: installationId }, createdAt: { lt: createdAt } },
        select: { id: true },
      });
      const result = { moved: [] as string[], lost: [] as LostConnection[] };
      const olderIds = older.map(({ id }) => id);
      if (olderIds.length === 0) return result;
      await lockInstallations(tx, olderIds);
      const log = await readLog(tx, installationId);
      const listed = new Set(created.repoIds);
      for (const row of await lockConnections(tx, olderIds)) {
        if (!log.has(row.repoId, listed.has(row.repoId))) {
          result.lost.push(await this.lose(tx, row, 'reinstalled_without_repository', viewers));
          continue;
        }
        if (result.moved.length === 0) {
          // A person may have stored it already while connecting.
          await tx.githubInstallation.createMany({
            data: [
              {
                id: installationId,
                accountId,
                accountLogin,
                accountType,
                createdAt,
                suspendedAt: log.suspendedAt,
              },
            ],
            skipDuplicates: true,
          });
        }
        await tx.projectRepo.update({
          where: { id: row.id },
          data: { installationId },
          select: { id: true },
        });
        result.moved.push(row.projectId);
      }
      await tx.githubInstallation.deleteMany({ where: { id: { in: olderIds } } });
      return result;
    });
  }

  /**
   * Ends the connections whose repository was taken from the installation and, by all its stored
   * events, not given back since. One that is younger than the removal, or has had an event since,
   * proves that it was given back:
   * `github_updated_at` is the later of the two, in whole seconds.
   */
  applyRemoved(installationId: bigint, viewers: ListViewers): Promise<LostConnection[]> {
    return this.write(async (tx) => {
      await lockInstallations(tx, [installationId]);
      const log = await readLog(tx, installationId);
      const lost: LostConnection[] = [];
      for (const row of await lockConnections(tx, [installationId])) {
        const at = log.removedAt(row.repoId);
        if (!at || row.createdAt > at || row.githubUpdatedAt > at) continue;
        lost.push(await this.lose(tx, row, 'repository_removed', viewers));
      }
      return lost;
    });
  }

  /**
   * Stores whether the installation is suspended now; its connections stay. A suspension that is
   * older than the installation's row or than an event of its repositories is over: GitHub listed
   * or sent them while it was active.
   */
  applySuspension(installationId: bigint): Promise<void> {
    return this.write(async (tx) => {
      const { suspendedAt } = await readLog(tx, installationId);
      await tx.githubInstallation.updateMany({
        where: {
          id: installationId,
          ...(suspendedAt && {
            createdAt: { lte: suspendedAt },
            repos: {
              none: {
                OR: [{ githubUpdatedAt: { gt: suspendedAt } }, { createdAt: { gt: suspendedAt } }],
              },
            },
          }),
        },
        data: { suspendedAt },
      });
    });
  }

  /**
   * An event of a repository ends a suspension that is older than it: GitHub sends none during one,
   * so the App was resumed, whatever became of that event. Only the time in the delivery id proves
   * it. The time it reached us does not: an event from before the suspension can come, be retried or
   * be swept after it. Without that proof the suspension stays stored.
   */
  async applyResumed(installationId: bigint, deliveryId: string): Promise<void> {
    const installation = await this.prisma.githubInstallation.findUnique({
      where: { id: installationId },
      select: { suspendedAt: true },
    });
    // Almost always: no lock for the events of an active installation.
    if (!installation?.suspendedAt) return;
    const { receivedAt } = await this.prisma.githubDelivery.findUniqueOrThrow({
      where: { deliveryId },
      select: { receivedAt: true },
    });
    const at = timeOfId(deliveryId, receivedAt);
    if (!at) return;
    const before = new Date(at.getTime() - RESUMED_AFTER_MS);
    if (installation.suspendedAt >= before) return;
    await this.write(async (tx) => {
      // Compared again under the lock: it can have been suspended anew meanwhile.
      await tx.githubInstallation.updateMany({
        where: { id: installationId, suspendedAt: { lt: before } },
        data: { suspendedAt: null },
      });
    });
  }

  private write<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return withDeadlockRetry(() =>
      this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('github_installations'))`;
        return work(tx);
      }),
    );
  }

  /** As a disconnect by a person, in the order of its steps: who sees it, then the delete. */
  private async lose(
    tx: Prisma.TransactionClient,
    row: ConnectionRow,
    reason: LossReason,
    viewers: ListViewers,
  ): Promise<LostConnection> {
    const viewerIds = await viewers(row.id, tx);
    const { key, workspace } = await tx.project.findUniqueOrThrow({
      where: { id: row.projectId },
      select: { key: true, workspace: { select: { slug: true } } },
    });
    await deleteConnection(tx, this.audit, row, {
      actor: { kind: 'system', name: 'github.webhook' },
      reason,
    });
    const { projectId } = row;
    return { projectId, projectKey: key, workspaceSlug: workspace.slug, reason, viewerIds };
  }
}

/** Waits for a connect in flight: it holds a key lock on its installation. */
async function lockInstallations(tx: Prisma.TransactionClient, ids: bigint[]): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM github_installations WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
}

function lockConnections(tx: Prisma.TransactionClient, ids: bigint[]): Promise<ConnectionRow[]> {
  return tx.$queryRaw<ConnectionRow[]>`
    SELECT id, project_id AS "projectId", repo_id AS "repoId",
      installation_id AS "installationId", created_at AS "createdAt",
      github_updated_at AS "githubUpdatedAt"
    FROM project_repos WHERE installation_id IN (${Prisma.join(ids)})
    ORDER BY id FOR UPDATE`;
}

/**
 * Whatever their status: each is a fact about the installation. One that is stored after this read
 * is handled after this transaction, as it takes the same lock. Without an index, for these events
 * are rare and the table keeps 30 days.
 */
async function readLog(
  tx: Prisma.TransactionClient,
  installationId: bigint,
): Promise<InstallationLog> {
  return new InstallationLog(
    await tx.$queryRaw<InstallationDelivery[]>`
      SELECT delivery_id AS "deliveryId", action, received_at AS "receivedAt",
        payload -> 'repositories_added' AS added, payload -> 'repositories_removed' AS removed
      FROM github_deliveries
      WHERE installation_id = ${installationId}
        AND event IN ('installation', 'installation_repositories')`,
  );
}
