import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '../../generated/prisma/client.js';
import { AuditService } from '../audit/audit.service.js';
import type { Env } from '../config/env.js';
import { apiError } from '../errors/api-error.js';
import { SettingsBus } from './settings.bus.js';
import {
  type DbDefinition,
  definitionOf,
  isSettingKey,
  type SettingKey,
} from './settings.registry.js';
import { SettingsRepository } from './settings.repository.js';
import { envView } from './settings.resolve.js';
import { SettingsService } from './settings.service.js';

export interface SettingsActor {
  userId: string;
  sessionId: string;
  request: { requestId?: string | null; ip?: string | null; userAgent?: string | null };
}

/**
 * How a setting's database state is journaled: `{ overridden: false }` when the key had no
 * override (it resolved to env or its default), `{ overridden: true, value }` otherwise. A bare
 * value could not tell "no override" from an override that is `null`, and the rollback needs that.
 */
export type SettingState = { overridden: false } | { overridden: true; value: unknown };

const settingStateSchema = {
  parse(value: unknown): SettingState | null {
    if (value === null || typeof value !== 'object') return null;
    const state = value as Record<string, unknown>;
    if (state.overridden === false) return { overridden: false };
    if (state.overridden === true && 'value' in state)
      return { overridden: true, value: state.value };
    return null;
  },
};

/**
 * A hook that runs inside the transaction of a write, before the commit (fail-closed with it).
 * `impersonation.enabled` switched off ends every active impersonation in the same transaction
 * (ADR-0007 §7.9): ImpersonationModule registers that hook (UL-550).
 */
export type WriteHook = (tx: Prisma.TransactionClient, after: SettingState) => Promise<void>;

/**
 * Changes system settings from the admin (UL-545): checks, write, audit record and hooks in one
 * transaction (a failed audit record rolls the change back), then `settings:changed` after the
 * commit. Only `DB` / `DB+ENV` keys not locked by env can change; `ENV` keys never do, which keeps
 * audit retention, Admin Mode, the admin IP allowlist and IMPERSONATION_ENABLED out of reach.
 */
@Injectable()
export class SettingsWriter {
  private readonly hooks = new Map<SettingKey, WriteHook>();

  /** One hook per key, set by the module that owns what the key switches. */
  registerHook(key: SettingKey, hook: WriteHook): void {
    if (this.hooks.has(key)) throw new Error(`SettingsWriter: a hook for ${key} is already set`);
    this.hooks.set(key, hook);
  }

  constructor(
    private readonly repository: SettingsRepository,
    private readonly settings: SettingsService,
    private readonly bus: SettingsBus,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** `next`: the state to write, or null when only a value can come (`update`). */
  private writable(
    key: string,
    next: SettingState | null = null,
  ): { key: SettingKey; definition: DbDefinition } {
    if (!isSettingKey(key)) throw apiError(404, 'settings.unknown_key');
    const definition = definitionOf(key);
    if (definition.storage === 'ENV') throw apiError(409, 'settings.env_only');
    if (this.settings.describe(key).lockedByEnv) throw apiError(409, 'settings.locked_by_env');
    // Nothing reads the key (UL-919): a saved value would sit in the database pretending to
    // work, so the write is refused until the first reader lands and the mark leaves. Removing an
    // override stored before the mark stays possible: otherwise it would wait in the database and
    // start to apply with that first reader.
    const removes = next?.overridden === false;
    if (definition.notApplied === true && !removes) throw apiError(409, 'settings.not_applied');
    return { key, definition };
  }

  private validate(definition: DbDefinition, value: unknown): unknown {
    const parsed = definition.schema.safeParse(value);
    if (!parsed.success) {
      throw apiError(400, 'settings.invalid_value', {
        message: parsed.error.issues[0]?.message ?? 'Invalid setting value',
      });
    }
    const env = envView(this.config);
    const problem = definition.check?.(parsed.data, env);
    if (problem) throw apiError(400, 'settings.invalid_value', { message: problem });
    return parsed.data;
  }

  /** `PUT /admin/settings/:key`. */
  async update(
    actor: SettingsActor,
    key: string,
    value: unknown,
    reason?: string,
  ): Promise<SettingKey> {
    const target = this.writable(key);
    if (target.definition.requiresReason && !reason)
      throw apiError(400, 'settings.reason_required');
    const next = this.validate(target.definition, value);
    await this.commit(
      actor,
      target.key,
      { overridden: true, value: next },
      reason,
      'settings.update',
    );
    return target.key;
  }

  /**
   * `POST /admin/settings/restore`: writes back the `before` state of a settings audit record, as
   * a new change that is journaled itself (`settings.restore`, with the record it came from).
   *
   * For a key marked `notApplied` only a record with no override before it can be restored: that
   * removes the stored value. The key's first change is always such a record. Should it be missing
   * from the journal, the key's env variable (`envNameOf`) overrides the stored value.
   */
  async restore(actor: SettingsActor, auditId: string, reason?: string): Promise<SettingKey> {
    const record = await this.repository.findAuditRecord(auditId);
    const before = record ? settingStateSchema.parse(record.before) : null;
    if (
      !record ||
      !before ||
      record.targetType !== 'setting' ||
      !record.targetId ||
      !['settings.update', 'settings.restore'].includes(record.action)
    ) {
      throw apiError(409, 'settings.not_restorable');
    }
    const target = this.writable(record.targetId, before);
    if (target.definition.requiresReason && !reason)
      throw apiError(400, 'settings.reason_required');
    const state: SettingState = before.overridden
      ? { overridden: true, value: this.validate(target.definition, before.value) }
      : { overridden: false };
    await this.commit(actor, target.key, state, reason, 'settings.restore', {
      fromAuditId: auditId,
    });
    return target.key;
  }

  private async commit(
    actor: SettingsActor,
    key: SettingKey,
    next: SettingState,
    reason: string | undefined,
    action: 'settings.update' | 'settings.restore',
    meta?: Record<string, unknown>,
  ): Promise<void> {
    const version = await this.repository.transaction(async (tx) => {
      const current = await this.repository.lockKey(tx, key);
      const before: SettingState = current
        ? { overridden: true, value: current.value }
        : { overridden: false };
      let written: number | null = null;
      if (next.overridden) written = await this.repository.write(tx, key, next.value, actor.userId);
      else await this.repository.remove(tx, key);
      await this.audit.record(tx, {
        actor: { kind: 'user', userId: actor.userId, sessionId: actor.sessionId },
        action,
        target: { type: 'setting', id: key },
        before,
        after: next,
        // Registry values have schemas and no secrets (secrets are ENV keys and never written
        // here): `access.login_methods.password` is a flag, and restore needs it as it was.
        maskFieldNames: false,
        reason: reason ?? null,
        request: actor.request,
        meta,
      });
      await this.hooks.get(key)?.(tx, next);
      return written;
    });
    // This process sees its own change at once; the others on the message (or the TTL).
    await this.settings.reload();
    await this.bus.publish({ key, version });
  }
}
