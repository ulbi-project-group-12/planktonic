import { isIP } from 'node:net';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { maskAuditValue } from './audit-mask.js';
import { AuditRepository, type AuditRow } from './audit.repository.js';

/**
 * Who acted (ADR-0007 §6): a signed-in user (the real admin, even inside an impersonation
 * session), a CLI command run on the server, or the system itself (a job, a migration of data).
 */
export type AuditActor =
  | { kind: 'user'; userId: string; sessionId?: string | null }
  | { kind: 'cli'; host: string; osUser: string }
  | { kind: 'system'; name: string };

export interface AuditEntry {
  actor: AuditActor;
  /** Dotted lower-case name: `settings.update`, `platform_role.grant`, `admin_mode.enter`. */
  action: string;
  target?: { type: string; id: string } | null;
  /** The user the action is about, when there is one (a role grant, an impersonation). */
  subjectUserId?: string | null;
  impersonationId?: string | null;
  /**
   * The values before and after the change: identifiers and settings, never message texts or
   * request bodies (ADR-0007 §6). Secrets are masked before the write (audit-mask.ts).
   */
  before?: unknown;
  after?: unknown;
  /** before and after are secrets as a whole (a secret setting of the settings registry). */
  secret?: boolean;
  /** Field names to mask on top of the built-in secret names. */
  secretFields?: readonly string[];
  /** false: before/after field names are not secret words (audit-mask.ts `fieldNames`). */
  maskFieldNames?: boolean;
  reason?: string | null;
  request?: { requestId?: string | null; ip?: string | null; userAgent?: string | null };
  /** Extra identifiers; masked like before and after. */
  meta?: Record<string, unknown>;
}

const ACTION = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

const EntrySchema = z.object({
  actor: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('user'), userId: z.uuid(), sessionId: z.uuid().nullish() }),
    z.object({
      kind: z.literal('cli'),
      host: z.string().min(1).max(255),
      osUser: z.string().min(1).max(255),
    }),
    z.object({ kind: z.literal('system'), name: z.string().min(1).max(255) }),
  ]),
  action: z.string().max(128).regex(ACTION),
  target: z.object({ type: z.string().min(1).max(64), id: z.string().min(1).max(256) }).nullish(),
  subjectUserId: z.uuid().nullish(),
  impersonationId: z.uuid().nullish(),
  reason: z.string().max(2000).nullish(),
});

const KIND = { user: 'USER', cli: 'CLI', system: 'SYSTEM' } as const;

function clip(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined || value === '') return null;
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * A malformed address (a spoofed header, a proxy quirk) is dropped, never a failed change. So is
 * a zoned IPv6 address (`fe80::1%eth0`): isIP accepts it, but the inet column does not.
 */
function ipOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.includes('%')) return null;
  return isIP(value) !== 0 ? value : null;
}

export class AuditOutsideTransactionError extends Error {
  constructor() {
    super(
      'AuditService.record must run inside the transaction of the change it records: pass the ' +
        'transaction client of prisma.$transaction(async (tx) => …), not PrismaService',
    );
    this.name = 'AuditOutsideTransactionError';
  }
}

/**
 * The platform audit journal (UL-542, ADR-0007 §6).
 *
 * `record` is the only way in. It takes the transaction client of the change it records, so the
 * row and the change commit or roll back together: if the record cannot be written (an invalid
 * entry, a database error), it throws, the transaction rolls back and the change does not happen
 * (fail-closed). There is no update or delete: the journal is append-only, in code and in the
 * database (the audit_log_append_only trigger).
 */
@Injectable()
export class AuditService {
  constructor(private readonly repository: AuditRepository) {}

  async record(tx: Prisma.TransactionClient, entry: AuditEntry): Promise<{ id: string }> {
    // The root client has $connect; a transaction client does not (Prisma hides $connect,
    // $disconnect, $on, $use and $extends there, as Prisma.TransactionClient's type says). Writing
    // through the root client would commit the record on its own, whatever happens to the change.
    if ('$connect' in tx) throw new AuditOutsideTransactionError();
    const valid = EntrySchema.parse(entry);
    const mask = {
      secret: entry.secret,
      secretFields: entry.secretFields,
      fieldNames: entry.maskFieldNames,
    };
    const actor = valid.actor;
    const meta: Record<string, unknown> = { ...entry.meta };
    if (actor.kind === 'cli') Object.assign(meta, { host: actor.host, osUser: actor.osUser });
    if (actor.kind === 'system') Object.assign(meta, { system: actor.name });

    const row: AuditRow = {
      actorKind: KIND[actor.kind],
      actorUserId: actor.kind === 'user' ? actor.userId : null,
      sessionId: actor.kind === 'user' ? (actor.sessionId ?? null) : null,
      subjectUserId: valid.subjectUserId ?? null,
      impersonationId: valid.impersonationId ?? null,
      action: valid.action,
      targetType: valid.target?.type ?? null,
      targetId: valid.target?.id ?? null,
      before: maskAuditValue(entry.before, mask),
      after: maskAuditValue(entry.after, mask),
      reason: valid.reason ?? null,
      requestId: clip(entry.request?.requestId, 128),
      ip: ipOrNull(entry.request?.ip),
      userAgent: clip(entry.request?.userAgent, 512),
      meta:
        Object.keys(meta).length > 0
          ? maskAuditValue(meta, { secretFields: entry.secretFields })
          : undefined,
    };
    return this.repository.insert(tx, row);
  }
}
