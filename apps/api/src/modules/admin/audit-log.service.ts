import { Injectable } from '@nestjs/common';
import {
  AUDIT_LOG_EXPORT_LIMIT,
  type AuditLogEntry,
  type AuditLogExportRequest,
  type AuditLogExportResponse,
  type AuditLogPageResponse,
  type AuditLogQuery,
} from '@app/contracts';
import { AuditService } from '../../core/audit/audit.service.js';
import type { AdminRequestFacts } from './admin-mode.service.js';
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

interface ExportCaller {
  userId: string;
  sessionId: string;
  request: AdminRequestFacts;
}

const CSV_COLUMNS = [
  'id',
  'created_at',
  'actor_kind',
  'actor_user_id',
  'subject_user_id',
  'impersonation_id',
  'session_id',
  'action',
  'target_type',
  'target_id',
  'reason',
  'request_id',
  'ip',
  'user_agent',
  'before',
  'after',
  'meta',
] as const;

/** A leading `=`, `+`, `-`, `@`, tab or CR makes a spreadsheet read the cell as a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * One CSV cell: JSON for values that are not text already, `"` escaped the RFC 4180 way. Text
 * that a spreadsheet would run as a formula (a reason or a user agent is free text) gets a `'`
 * in front, the OWASP CSV-injection defence.
 */
function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  const text = FORMULA_START.test(raw) ? `'${raw}` : raw;
  return `"${text.replaceAll('"', '""')}"`;
}

function toCsv(rows: readonly AuditRow[]): string {
  const lines = [
    CSV_COLUMNS.map(cell).join(','),
    ...rows.map((row) =>
      [
        row.id,
        row.createdAt.toISOString(),
        row.actorKind,
        row.actorUserId,
        row.subjectUserId,
        row.impersonationId,
        row.sessionId,
        row.action,
        row.targetType,
        row.targetId,
        row.reason,
        row.requestId,
        row.ip,
        row.userAgent,
        row.before,
        row.after,
        row.meta,
      ]
        .map(cell)
        .join(','),
    ),
  ];
  return `${lines.join('\r\n')}\r\n`;
}

/** The filters the export actually ran with, for its audit record: applied fields only. */
function appliedFilters(query: AuditLogExportRequest): Record<string, string> {
  const filters: Record<string, string> = {};
  for (const key of [
    'actor',
    'actorKind',
    'action',
    'targetType',
    'targetId',
    'from',
    'to',
  ] as const) {
    if (query[key] !== undefined) filters[key] = query[key];
  }
  // A bare targetId is not applied (the repository reads it only with a targetType).
  if (query.targetType === undefined) delete filters.targetId;
  return filters;
}

/** Reading the journal is not itself journaled; exporting it is (ADR-0007 §6: `audit.export`). */
@Injectable()
export class AuditLogService {
  constructor(
    private readonly repository: AuditLogRepository,
    private readonly audit: AuditService,
  ) {}

  async page(query: AuditLogQuery): Promise<AuditLogPageResponse> {
    const rows = await this.repository.page(query);
    const page = rows.slice(0, query.limit);
    const hasMore = rows.length > query.limit;
    return {
      entries: page.map(entry),
      nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async export(
    query: AuditLogExportRequest,
    { userId, sessionId, request }: ExportCaller,
  ): Promise<AuditLogExportResponse> {
    // The read and its audit record share one transaction: no file leaves without its record.
    const rows = await this.repository.transaction(async (tx) => {
      const found = await this.repository.list(query, AUDIT_LOG_EXPORT_LIMIT, tx);
      await this.audit.record(tx, {
        actor: { kind: 'user', userId, sessionId },
        action: 'audit.export',
        request,
        meta: { filters: appliedFilters(query), count: found.length },
      });
      return found;
    });
    const date = new Date().toISOString().slice(0, 10);
    return { csv: toCsv(rows), filename: `audit-${date}.csv` };
  }
}
