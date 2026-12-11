import { Injectable } from '@nestjs/common';
import type { AuditLogEntry, AuditLogPageResponse, AuditLogQuery } from '@app/contracts';
import { AuditLogRepository } from './audit-log.repository.js';

type AuditRow = Awaited<ReturnType<AuditLogRepository['page']>>[number];

function entry(row: AuditRow): AuditLogEntry {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    actorKind: row.actorKind,
    actorUserId: row.actorUserId,
    subjectUserId: row.subjectUserId,
    impersonationId: row.impersonationId,
    sessionId: row.sessionId,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    before: row.before,
    after: row.after,
    reason: row.reason,
    requestId: row.requestId,
    ip: row.ip,
    userAgent: row.userAgent,
    meta: row.meta,
  };
}

/** Reading the journal is not itself journaled (ADR-0007 §6: reading is not a change). */
@Injectable()
export class AuditLogService {
  constructor(private readonly repository: AuditLogRepository) {}

  async page(query: AuditLogQuery): Promise<AuditLogPageResponse> {
    const rows = await this.repository.page(query);
    const page = rows.slice(0, query.limit);
    const hasMore = rows.length > query.limit;
    return {
      entries: page.map(entry),
      nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null,
    };
  }
}
