import { Injectable, Logger } from '@nestjs/common';
import type { AdminAiGateRelease, AdminAiGateReleaseRequest } from '@app/contracts';
import { type AuditEntry, AuditService } from '../../core/audit/audit.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { AiGateWaiters } from '../ai/ai-gate-waiters.js';
import {
  ProviderGate,
  ProviderGateUnavailableError,
  type ProviderPause,
} from '../ai/provider-gate.js';
import { type AdminCaller, checkLockedCaller } from './admin-caller.js';
import { AdminUserActionsRepository } from './admin-user-actions.repository.js';

/** A platform admin ends a mistaken pause of a shared AI provider (UL-848). */
@Injectable()
export class AdminAiGateService {
  private readonly logger = new Logger(AdminAiGateService.name);

  constructor(
    private readonly actions: AdminUserActionsRepository,
    private readonly gate: ProviderGate,
    private readonly waiters: AiGateWaiters,
    private readonly audit: AuditService,
  ) {}

  /**
   * Redis and the journal have no common commit, so the journal comes first: `release_requested` says
   * who, why and which key, and only once it is stored does Redis end the pause. What came of it is a
   * second record that names the first: `release` with the pause that was ended, or `release_failed`
   * when Redis did not confirm (it may have run the script all the same). A request without a second
   * record means that nobody knows. A repeat is a new request and harmless: it ends what is left.
   */
  async release(
    { key, reason }: AdminAiGateReleaseRequest,
    caller: AdminCaller,
  ): Promise<AdminAiGateRelease> {
    const entry = (action: string): AuditEntry => ({
      actor: { kind: 'user', userId: caller.userId, sessionId: caller.sessionId },
      action: `admin.ai_gate.${action}`,
      target: { type: 'ai_gate', id: key },
      reason,
      request: caller.request,
    });
    const { id: requestedBy } = await this.actions.transaction(async (tx) => {
      await checkLockedCaller(this.actions, tx, 'platform.queues.manage', caller);
      return this.audit.record(tx, entry('release_requested'));
    });
    const meta = { requestAuditId: requestedBy };

    let pause: ProviderPause;
    try {
      pause = await this.gate.release(key);
    } catch (error) {
      await this.recordOutcome({ ...entry('release_failed'), meta });
      if (!(error instanceof ProviderGateUnavailableError)) throw error;
      throw apiError(503, 'service.unavailable');
    }
    await this.recordOutcome({
      ...entry('release'),
      before: pause,
      after: { pauseMs: 0, daySpent: false },
      meta,
    });
    const woken = await this.wake(key);
    this.logger.log(`AI gate released key=${key} woken=${String(woken)} admin=${caller.userId}`);
    return { key, ...pause, woken };
  }

  /** Never throws: the gate is as it is, its request is in the journal, and the jobs have to wake. */
  private async recordOutcome(entry: AuditEntry): Promise<void> {
    try {
      await this.actions.transaction((tx) => this.audit.record(tx, entry));
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.logger.error(`${entry.action} of ${entry.target?.id ?? ''} was not recorded: ${why}`);
    }
  }

  private async wake(key: AdminAiGateReleaseRequest['key']): Promise<number> {
    try {
      return await this.waiters.wake(key);
    } catch (error) {
      this.logger.warn(
        `AI gate released key=${key}, but its jobs were not all woken: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw apiError(503, 'service.unavailable');
    }
  }
}
