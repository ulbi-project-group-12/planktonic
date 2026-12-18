import { AuditLogQuerySchema } from '@app/contracts';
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

export type FilterError = 'actor' | 'action' | 'target' | 'period';

export type FiltersResult =
  { ok: true; params: AdminAuditParams } | { ok: false; error: FilterError };

/** The contract field an issue is about, as the form's error. */
const ISSUE_FIELDS: Partial<Record<string, FilterError>> = {
  actor: 'actor',
  action: 'action',
  targetType: 'target',
  targetId: 'target',
  from: 'period',
  to: 'period',
};

const clean = (text: string) => {
  const trimmed = text.trim();
  return trimmed === '' ? undefined : trimmed;
};

const toIso = (local: string): string | undefined => {
  if (local === '') return undefined;
  const parsed = new Date(local);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
};

/**
 * Maps the draft onto the contract query (UL-546) and checks it with the contract's own schema,
 * so the form refuses what the api would answer 400 to (an action with spaces, a bad uuid, an
 * inverted period) and names the field.
 */
export function filtersToParams(draft: AuditFilterDraft): FiltersResult {
  const targetType = clean(draft.targetType);
  const params: AdminAuditParams = {
    actor: clean(draft.actor),
    actorKind: clean(draft.actorKind) as AdminAuditParams['actorKind'],
    action: clean(draft.action),
    targetType,
    // targetId travels only together with targetType — the api ignores a bare id.
    targetId: targetType === undefined ? undefined : clean(draft.targetId),
    from: toIso(draft.from),
    to: toIso(draft.to),
  };
  const checked = AuditLogQuerySchema.safeParse(params);
  if (!checked.success) {
    const field = checked.error.issues[0]?.path[0];
    return { ok: false, error: ISSUE_FIELDS[String(field)] ?? 'period' };
  }
  return { ok: true, params };
}
