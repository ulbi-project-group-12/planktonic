import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { StandupSchedulerService } from './standup-scheduler.service.js';

/** How often the worker repeats the reconcile: a sync lost to a Redis outage heals within this. */
const RECONCILE_MS = 10 * 60_000;

/**
 * Rebuilds the standup schedulers from the database (UL-371): when the worker starts and then
 * every {@link RECONCILE_MS}. After a lost sync (Redis refused it during a save), a Redis flush or
 * a restore, every enabled standup runs again without anybody saving its settings. Idempotent
 * and serialized with the saves per configuration, so several workers may run it at once. A
 * failure is logged and does not stop the worker: the next round or the next save repairs it.
 */
@Injectable()
export class StandupSchedulerReconciler implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(StandupSchedulerReconciler.name);
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(private readonly scheduler: StandupSchedulerService) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.reconcile();
    this.timer = setInterval(() => void this.reconcile(), RECONCILE_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** One round at a time: a slow round is not overlapped by the next tick. */
  private reconcile(): Promise<void> {
    this.running ??= this.round().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async round(): Promise<void> {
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
