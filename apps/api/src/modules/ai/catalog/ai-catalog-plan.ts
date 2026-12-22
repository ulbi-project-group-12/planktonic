import type { Catalog, CatalogModel } from './ai-catalog.schema.js';

/** A model the provider retires within this time is switched off. */
export const EXPIRING_WITHIN_MS = 24 * 60 * 60_000;
/**
 * From this many models gone at once, when they are at least half of those known, the list is
 * taken for a truncated one: nobody is switched off as missing.
 */
export const MASS_DISAPPEARANCE = 3;

export type DisabledReason = 'missing' | 'expiring' | 'paid';

/** What the plan needs to know about a row of `ai_models`. */
export interface StoredModel {
  id: string;
  modelId: string;
  enabled: boolean;
  disabledReason: string | null;
  missingFromCatalogSince: Date | null;
  catalogSyncedAt: Date;
}

export interface ModelInsert extends CatalogModel {
  enabled: false;
  disabledReason: DisabledReason | null;
  catalogSyncedAt: Date;
}

/** `enabled` is either absent (left as it is) or false: a sync never switches a model on. */
export interface ModelChanges extends Partial<CatalogModel> {
  enabled?: false;
  disabledReason?: DisabledReason | null;
  missingFromCatalogSince?: Date | null;
  catalogSyncedAt?: Date;
}

export interface CatalogSyncPlan {
  inserts: ModelInsert[];
  /** Models found in the catalog, with their fresh fields. */
  updates: { id: string; changes: ModelChanges }[];
  /** Models newly marked as missing. */
  missing: { id: string; changes: ModelChanges }[];
  /** The models of `updates` and `missing` that were on and go off, for the audit journal. */
  switchOffs: {
    id: string;
    modelId: string;
    previousReason: string | null;
    reason: DisabledReason;
  }[];
  /** Absent models left untouched, because the list may be incomplete. */
  heldMissing: number;
}

function reasonToDisable(model: CatalogModel, now: Date): DisabledReason | null {
  if (!model.isFree) return 'paid';
  const expiresAt = model.expirationDate?.getTime();
  if (expiresAt !== undefined && expiresAt <= now.getTime() + EXPIRING_WITHIN_MS) return 'expiring';
  return null;
}

/** A catalog requested later than this one is already applied: this one may only undo it. */
export function isOutdated(stored: readonly StoredModel[], requestedAt: Date): boolean {
  return stored.some((row) => row.catalogSyncedAt > requestedAt);
}

/**
 * What one sync changes, given the stored rows of the provider and a readable catalog. Pure.
 * `now` is when the catalog was requested.
 */
export function planCatalogSync(
  stored: readonly StoredModel[],
  catalog: Catalog,
  now: Date,
): CatalogSyncPlan {
  const plan: CatalogSyncPlan = {
    inserts: [],
    updates: [],
    missing: [],
    switchOffs: [],
    heldMissing: 0,
  };
  const listed = new Map(catalog.models.map((model) => [model.modelId, model]));
  const known = new Set(stored.map((row) => row.modelId));

  const switchOff = (row: StoredModel, reason: DisabledReason): void => {
    if (!row.enabled) return;
    const { id, modelId, disabledReason: previousReason } = row;
    plan.switchOffs.push({ id, modelId, previousReason, reason });
  };

  for (const model of catalog.models) {
    if (!model.isFree || known.has(model.modelId)) continue;
    plan.inserts.push({
      ...model,
      enabled: false,
      disabledReason: reasonToDisable(model, now),
      catalogSyncedAt: now,
    });
  }

  for (const row of stored) {
    const model = listed.get(row.modelId);
    if (!model) continue;
    const changes: ModelChanges = {
      ...model,
      missingFromCatalogSince: null,
      catalogSyncedAt: now,
    };
    const reason = reasonToDisable(model, now);
    if (reason) {
      Object.assign(changes, { enabled: false, disabledReason: reason });
      switchOff(row, reason);
    } else if (row.enabled) {
      changes.disabledReason = null;
    }
    plan.updates.push({ id: row.id, changes });
  }

  // Models not yet marked as missing, and those an admin switched on again after the mark.
  const live = stored.filter((row) => row.enabled || row.missingFromCatalogSince === null);
  const gone = live.filter((row) => !catalog.ids.has(row.modelId));
  if (
    catalog.hasUnidentifiedItems ||
    (gone.length >= MASS_DISAPPEARANCE && gone.length * 2 >= live.length)
  ) {
    plan.heldMissing = gone.length;
    return plan;
  }
  for (const row of gone) {
    plan.missing.push({
      id: row.id,
      changes: {
        enabled: false,
        disabledReason: 'missing',
        missingFromCatalogSince: row.missingFromCatalogSince ?? now,
      },
    });
    switchOff(row, 'missing');
  }
  return plan;
}
