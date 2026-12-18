import type { AdminAudit200EntriesItem as AuditEntry } from '@/shared/api';

export type { AdminAudit200EntriesItem as AuditEntry } from '@/shared/api';

/**
 * A journal row for rendering: a plain record, or the entries of one impersonation
 * session grouped together (UL-546). Rows come newest first; a session's records are
 * contiguous between its `impersonation.start` and `impersonation.end`, so runs of the
 * same non-null `impersonationId` are merged into a group — interleaved sessions of
 * different admins simply form separate runs, never mixed rows.
 */
export type AuditRow =
  | { kind: 'entry'; entry: AuditEntry }
  | { kind: 'session'; impersonationId: string; entries: AuditEntry[] };

export function groupAuditEntries(entries: readonly AuditEntry[]): AuditRow[] {
  const rows: AuditRow[] = [];
  let session: { impersonationId: string; entries: AuditEntry[] } | null = null;
  for (const entry of entries) {
    const impersonationId = entry.impersonationId;
    if (impersonationId === null) {
      session = null;
      rows.push({ kind: 'entry', entry });
    } else if (session !== null && session.impersonationId === impersonationId) {
      session.entries.push(entry);
    } else {
      session = { impersonationId, entries: [entry] };
      rows.push({ kind: 'session', ...session });
    }
  }
  return rows;
}

/**
 * `POST /admin/settings/restore` writes back the `before` state of a settings record
 * (ADR-0007 §5): only settings.* rows whose `before` is a `{overridden}` state qualify.
 */
export function isRestorable(entry: AuditEntry): boolean {
  return (
    entry.targetType === 'setting' &&
    (entry.action === 'settings.update' || entry.action === 'settings.restore') &&
    typeof entry.before === 'object' &&
    entry.before !== null &&
    'overridden' in entry.before
  );
}
