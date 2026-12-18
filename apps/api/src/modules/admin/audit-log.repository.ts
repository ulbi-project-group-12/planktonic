import { Injectable } from '@nestjs/common';
import type { AuditLogExportRequest, AuditLogQuery } from '@app/contracts';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** A LIKE pattern that matches `value` literally (Postgres' default escape character is `\`). */
function likeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

type AuditLogFilters = AuditLogExportRequest;

/**
 * Reads audit_log for the admin journal (UL-542, ADR-0007 §6). Read only: the journal is written
 * by AuditService.record alone and has no update or delete anywhere.
 */
@Injectable()
export class AuditLogRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Runs `work` in one transaction: the export read and its audit record commit together. */
  transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(work);
  }

  /** The filters the page and the export share (`targetId` is read only with a `targetType`). */
  private where(filters: AuditLogFilters): Prisma.AuditLogWhereInput {
    const where: Prisma.AuditLogWhereInput = {};
    if (filters.actor !== undefined) where.actorUserId = filters.actor;
    if (filters.actorKind !== undefined) where.actorKind = filters.actorKind;
    if (filters.action !== undefined) {
      where.action = filters.action.endsWith('.*')
        ? // `admin_mode.*`: every action under `admin_mode.`. Prisma passes `startsWith` into LIKE
          // unescaped, so `_` would match any character (`adminxmode.enter`): escape it, and `%`
          // and the escape character itself, for Postgres' default LIKE escape `\`.
          { startsWith: likeLiteral(filters.action.slice(0, -1)) }
        : filters.action;
    }
    if (filters.targetType !== undefined) {
      where.targetType = filters.targetType;
      if (filters.targetId !== undefined) where.targetId = filters.targetId;
    }
    if (filters.from !== undefined || filters.to !== undefined) {
      where.createdAt = {
        ...(filters.from === undefined ? {} : { gte: new Date(filters.from) }),
        ...(filters.to === undefined ? {} : { lt: new Date(filters.to) }),
      };
    }
    return where;
  }

  /**
   * Newest first by `id`: a uuidv7, so its order is the order of writing, and a keyset cursor on it
   * neither skips nor repeats rows written while the admin pages. Takes one row more than the page
   * to tell whether an older page exists.
   */
  page(query: AuditLogQuery) {
    const where = this.where(query);
    if (query.before !== undefined) where.id = { lt: query.before };
    return this.prisma.auditLog.findMany({
      where,
      orderBy: { id: 'desc' },
      take: query.limit + 1,
    });
  }

  /** The export's row set: the same filters, no cursor, capped by the caller. */
  list(filters: AuditLogFilters, limit: number, client: Prisma.TransactionClient = this.prisma) {
    return client.auditLog.findMany({
      where: this.where(filters),
      orderBy: { id: 'desc' },
      take: limit,
    });
  }
}
