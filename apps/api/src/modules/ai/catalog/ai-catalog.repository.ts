import { Injectable } from '@nestjs/common';
import { AuditService } from '../../../core/audit/audit.service.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { isOutdated, planCatalogSync } from './ai-catalog-plan.js';
import type { Catalog } from './ai-catalog.schema.js';

/** The only provider so far. */
export const CATALOG_PROVIDER = 'openrouter';
/** One statement per known model, and a wait for an overlapping run. */
const SYNC_TRANSACTION_TIMEOUT_MS = 30_000;

export interface CatalogSyncCounts {
  inserted: number;
  updated: number;
  /** Models that were on and went off. */
  disabled: number;
  /** Absent models left untouched, because the list may be incomplete. */
  heldMissing: number;
}

/** `ai_models` (UL-547). */
@Injectable()
export class AiCatalogRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Applies a catalog in one transaction, together with the audit record of every switch-off.
   * null: a catalog requested later was applied first, so nothing changed.
   */
  sync(catalog: Catalog, requestedAt: Date): Promise<CatalogSyncCounts | null> {
    return this.prisma.$transaction(
      async (tx) => {
        // Two runs may overlap (a manual one and the scheduled one). The second plans on what the
        // first committed, so it neither inserts a model twice nor repeats an audit record.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${QUEUES.aiCatalogSync}))`;
        // An admin's switch cannot slip in between the read and the write either.
        await tx.$executeRaw`
          SELECT id FROM ai_models WHERE provider = ${CATALOG_PROVIDER} ORDER BY id FOR UPDATE`;
        const stored = await tx.aiModel.findMany({
          where: { provider: CATALOG_PROVIDER },
          select: {
            id: true,
            modelId: true,
            enabled: true,
            disabledReason: true,
            missingFromCatalogSince: true,
            catalogSyncedAt: true,
          },
          orderBy: { id: 'asc' },
        });
        if (isOutdated(stored, requestedAt)) return null;
        const plan = planCatalogSync(stored, catalog, requestedAt);

        if (plan.inserts.length > 0) {
          await tx.aiModel.createMany({
            data: plan.inserts.map((model) => ({ ...model, provider: CATALOG_PROVIDER })),
          });
        }
        for (const { id, changes } of [...plan.updates, ...plan.missing]) {
          await tx.aiModel.update({ where: { id }, data: changes, select: { id: true } });
        }
        for (const { id, modelId, previousReason, reason } of plan.switchOffs) {
          await this.audit.record(tx, {
            actor: { kind: 'system', name: QUEUES.aiCatalogSync },
            action: 'ai_model.disable',
            target: { type: 'ai_model', id },
            before: { enabled: true, disabledReason: previousReason },
            after: { enabled: false, disabledReason: reason },
            meta: { provider: CATALOG_PROVIDER, modelId },
          });
        }
        return {
          inserted: plan.inserts.length,
          updated: plan.updates.length,
          disabled: plan.switchOffs.length,
          heldMissing: plan.heldMissing,
        };
      },
      { timeout: SYNC_TRANSACTION_TIMEOUT_MS },
    );
  }
}
