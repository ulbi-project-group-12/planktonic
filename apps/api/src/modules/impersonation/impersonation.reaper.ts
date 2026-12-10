import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AuditService } from '../../core/audit/audit.service.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import { type SettingState, SettingsWriter } from '../../core/settings/settings.writer.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { ImpersonationRepository, type EndedImpersonation } from './impersonation.repository.js';
import { ImpersonationService } from './impersonation.service.js';

/** Criterion 4: a socket of an expired sign-in drops within 60 s. */
const SWEEP_MS = 15_000;
/** The first sweep after boot: IMPERSONATION_ENABLED may have been switched off meanwhile. */
const FIRST_SWEEP_MS = 2_000;

/**
 * Ends the impersonations that no longer hold (ADR-0007 §7.9). The verifier already refuses them on
 * every request, so this is the bookkeeping: the row gets its end, the session its revocation, the
 * journal its record, sockets drop and the user is told.
 *
 * - The setting switched off ends every open one inside the setting's own transaction (the hook).
 * - IMPERSONATION_ENABLED off, an expired 30 minutes or Admin Mode, an ended parent session, a
 *   revoked role: the sweep, every 30 s and at once on a change of the setting.
 */
@Injectable()
export class ImpersonationReaper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ImpersonationReaper.name);
  private timer: NodeJS.Timeout | undefined;
  private unsubscribe: (() => void) | undefined;
  private sweeping: Promise<void> | undefined;
  /** Ended by the hook; their sockets drop once the setting's change is seen (after the commit). */
  private endedBySwitch: EndedImpersonation[] = [];

  constructor(
    private readonly repository: ImpersonationRepository,
    private readonly impersonations: ImpersonationService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly writer: SettingsWriter,
  ) {}

  onModuleInit(): void {
    this.writer.registerHook('impersonation.enabled', (tx, after) => this.onSwitch(tx, after));
    this.unsubscribe = this.settings.onChange((keys) => {
      if (!keys.has('impersonation.enabled')) return;
      this.flushSwitched();
      void this.sweep();
    });
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref();
    setTimeout(() => void this.sweep(), FIRST_SWEEP_MS).unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
    this.unsubscribe?.();
  }

  /** The `impersonation.enabled` hook: switched off, every open sign-in ends in this transaction. */
  private async onSwitch(tx: Prisma.TransactionClient, after: SettingState): Promise<void> {
    // Removing the override falls back to IMPERSONATION_ENABLED; the sweep handles an env "off".
    if (!after.overridden || after.value !== false) return;
    for (const id of await this.repository.listOpenIds(tx)) {
      const row = await this.repository.end(tx, id, 'DISABLED');
      if (!row) continue;
      await this.audit.record(tx, {
        actor: { kind: 'system', name: 'impersonation' },
        action: 'impersonation.end',
        target: { type: 'impersonation', id: row.id },
        subjectUserId: row.targetUserId,
        impersonationId: row.id,
        maskFieldNames: false,
        after: { endReason: 'DISABLED' },
      });
      this.endedBySwitch.push(row);
    }
  }

  private flushSwitched(): void {
    const ended = this.endedBySwitch;
    this.endedBySwitch = [];
    for (const row of ended) {
      this.impersonations.afterEnd(row.sessionId, row.targetUserId, row.id, 'DISABLED');
    }
  }

  /** One sweep at a time; a tick during a sweep is skipped. Never throws. */
  sweep(): Promise<void> {
    this.sweeping ??= this.runSweep().finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  private async runSweep(): Promise<void> {
    try {
      const stale = this.impersonations.enabled
        ? await this.repository.listStale()
        : (await this.repository.listOpenIds()).map((id) => ({ id, reason: 'DISABLED' as const }));
      for (const { id, reason } of stale) await this.impersonations.end(id, reason);
    } catch (error) {
      this.logger.error(
        'Impersonation sweep failed; the verifier still refuses ended sign-ins',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
