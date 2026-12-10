import { Injectable } from '@nestjs/common';
import type { AuditLogQuery } from '@app/contracts';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** A LIKE pattern that matches `value` literally (Postgres' default escape character is `\`). */
function likeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/**
 * Reads audit_log for the admin journal (UL-542, ADR-0007 §6). Read only: the journal is written
 * by AuditService.record alone and has no update or delete anywhere.
 */
@Injectable()
export class AuditLogRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Newest first by `id`: a uuidv7, so its order is the order of writing, and a keyset cursor on it
   * neither skips nor repeats rows written while the admin pages. Takes one row more than the page
   * to tell whether an older page exists.
   */
  page(query: AuditLogQuery) {
    const where: Prisma.AuditLogWhereInput = {};
    if (query.actor !== undefined) where.actorUserId = query.actor;
    if (query.actorKind !== undefined) where.actorKind = query.actorKind;
    if (query.action !== undefined) {
      where.action = query.action.endsWith('.*')
        ? // `admin_mode.*`: every action under `admin_mode.`. Prisma passes `startsWith` into LIKE
          // unescaped, so `_` would match any character (`adminxmode.enter`): escape it, and `%`
          // and the escape character itself, for Postgres' default LIKE escape `\`.
          { startsWith: likeLiteral(query.action.slice(0, -1)) }
        : query.action;
    }
    if (query.from !== undefined || query.to !== undefined) {
      where.createdAt = {
        ...(query.from === undefined ? {} : { gte: new Date(query.from) }),
        ...(query.to === undefined ? {} : { lt: new Date(query.to) }),
      };
    }
    if (query.before !== undefined) where.id = { lt: query.before };
    return this.prisma.auditLog.findMany({
      where,
      orderBy: { id: 'desc' },
      take: query.limit + 1,
    });
  }
}
