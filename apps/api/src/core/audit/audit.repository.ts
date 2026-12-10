import { Injectable } from '@nestjs/common';
import { type AuditActorKind, Prisma } from '../../generated/prisma/client.js';
import type { AuditJson } from './audit-mask.js';

export interface AuditRow {
  actorKind: AuditActorKind;
  actorUserId: string | null;
  subjectUserId: string | null;
  impersonationId: string | null;
  sessionId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  /** undefined: no value (SQL NULL); null: a JSON null. */
  before: AuditJson | undefined;
  after: AuditJson | undefined;
  reason: string | null;
  requestId: string | null;
  ip: string | null;
  userAgent: string | null;
  meta: AuditJson | undefined;
}

function json(
  value: AuditJson | undefined,
): Prisma.InputJsonValue | typeof Prisma.DbNull | typeof Prisma.JsonNull {
  if (value === undefined) return Prisma.DbNull;
  if (value === null) return Prisma.JsonNull;
  return value;
}

/**
 * Writes audit_log (UL-542). Insert only, and only through the caller's transaction: there is no
 * method that updates, deletes or writes outside a transaction, and the table's trigger refuses
 * UPDATE and DELETE anyway. Reading for the admin journal (GET /admin/audit) comes with its route.
 */
@Injectable()
export class AuditRepository {
  async insert(tx: Prisma.TransactionClient, row: AuditRow): Promise<{ id: string }> {
    return tx.auditLog.create({
      data: {
        ...row,
        before: json(row.before),
        after: json(row.after),
        meta: json(row.meta),
      },
      select: { id: true },
    });
  }
}
