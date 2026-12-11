import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { StandupSchedulerService } from './standup-scheduler.service.js';

/**
 * Rebuilds the standup schedulers from the database when the worker starts (UL-371): after a
 * lost sync, a Redis flush or a restore, every enabled standup runs again without anybody saving
 * its settings. Idempotent, so several workers may run it at once. A failure is logged and does
 * not stop the worker: the next save of each configuration repairs its scheduler too.
 */
@Injectable()
export class StandupSchedulerReconciler implements OnApplicationBootstrap {
  private readonly logger = new Logger(StandupSchedulerReconciler.name);

  constructor(private readonly scheduler: StandupSchedulerService) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      const { upserted, removed } = await this.scheduler.reconcile();
      this.logger.log(
        `Standup schedulers reconciled: ${String(upserted)} kept, ${String(removed)} removed`,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(`Standup schedulers not reconciled: ${reason}`);
    }
  }
}
