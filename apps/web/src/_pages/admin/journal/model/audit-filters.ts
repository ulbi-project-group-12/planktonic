import type { AdminAuditParams } from '@/shared/api';

/** Raw strings of the filter form; every field may stay empty. */
export interface AuditFilterDraft {
  actor: string;
  actorKind: string;
  action: string;
  targetType: string;
  targetId: string;
  /** `datetime-local` values (no zone — read in the admin's own zone). */
  from: string;
  to: string;
}

export const EMPTY_FILTERS: AuditFilterDraft = {
  actor: '',
  actorKind: '',
  action: '',
  targetType: '',
  targetId: '',
  from: '',
  to: '',
};

export type FiltersResult =
  { ok: true; params: AdminAuditParams } | { ok: false; error: 'actor' | 'period' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const clean = (text: string) => {
  const trimmed = text.trim();
  return trimmed === '' ? undefined : trimmed;
};

const toIso = (local: string): string | undefined => {
  if (local === '') return undefined;
  const parsed = new Date(local);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
};

/** Maps the draft onto the contract query (UL-546); validates the period and the actor uuid. */
export function filtersToParams(draft: AuditFilterDraft): FiltersResult {
  const actor = clean(draft.actor);
  if (actor !== undefined && !UUID_RE.test(actor)) return { ok: false, error: 'actor' };

  const from = toIso(draft.from);
  const to = toIso(draft.to);
  if (from !== undefined && to !== undefined && new Date(from) >= new Date(to)) {
    return { ok: false, error: 'period' };
  }

  return {
    ok: true,
    params: {
      actor,
      actorKind: (clean(draft.actorKind) as AdminAuditParams['actorKind']) ?? undefined,
      action: clean(draft.action),
      targetType: clean(draft.targetType),
      // targetId travels only together with targetType — the api ignores a bare id.
      targetId: clean(draft.targetType) === undefined ? undefined : clean(draft.targetId),
      from,
      to,
    },
  };
}
