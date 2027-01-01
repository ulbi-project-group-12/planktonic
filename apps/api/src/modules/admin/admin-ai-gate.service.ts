import { Injectable, Logger } from '@nestjs/common';
import type { AdminAiGateRelease, AdminAiGateReleaseRequest } from '@app/contracts';
import { AuditService } from '../../core/audit/audit.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { AiGateWaiters } from '../ai/ai-gate-waiters.js';
import { ProviderGate, ProviderGateUnavailableError } from '../ai/provider-gate.js';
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
   * The pause ends inside the transaction, after its audit record: when the record cannot be written
   * nothing is released, and when Redis refuses nothing is recorded. The two stores have no common
   * commit, though: if Redis ran the script but its answer came too late, or the commit fails after
   * it, the gate is open without a record. The admin gets an error then, and a repeat records it. The
   * jobs wake after the commit; those still asleep when Redis fails only then wake with the repeat.
   */
  async release(
    { key, reason }: AdminAiGateReleaseRequest,
    caller: AdminCaller,
  ): Promise<AdminAiGateRelease> {
    try {
      const pause = await this.actions.transaction(async (tx) => {
        await checkLockedCaller(this.actions, tx, 'platform.queues.manage', caller);
        const before = await this.gate.pause(key);
        await this.audit.record(tx, {
          actor: { kind: 'user', userId: caller.userId, sessionId: caller.sessionId },
          action: 'admin.ai_gate.release',
          target: { type: 'ai_gate', id: key },
          reason,
          request: caller.request,
          before,
          after: { pauseMs: 0, daySpent: false },
        });
        await this.gate.release(key);
        return before;
      });
      const woken = await this.wake(key);
      this.logger.log(`AI gate released key=${key} woken=${String(woken)} admin=${caller.userId}`);
      return { key, ...pause, woken };
    } catch (error) {
      if (!(error instanceof ProviderGateUnavailableError)) throw error;
      throw apiError(503, 'service.unavailable');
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
