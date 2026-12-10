import { WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { SettingsService } from './settings.service.js';

/**
 * The worker side of maintenance mode (UL-545, category H): while `maintenance.enabled` is on,
 * every BullMQ worker of this process is paused (running jobs finish, no new one starts), and
 * resumed when it goes off. Follows the settings snapshot, so it reacts within the same 2 s / 60 s
 * as any setting.
 *
 * Changes are applied one after another, each re-reading the setting, so a quick on → off cannot
 * leave the workers paused; all workers stop taking jobs at once, without waiting for one
 * worker's long job before pausing the next.
 */
@Injectable()
export class WorkerMaintenance implements OnApplicationBootstrap {
  private readonly logger = new Logger(WorkerMaintenance.name);
  private paused = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly settings: SettingsService,
    private readonly discovery: DiscoveryService,
  ) {}

  onApplicationBootstrap(): void {
    this.settings.onChange((keys) => {
      if (keys.has('maintenance.enabled')) void this.apply();
    });
    void this.apply();
  }

  /** Brings the workers in line with the current setting. Never rejects. */
  apply(): Promise<void> {
    this.queue = this.queue.then(() => this.sync());
    return this.queue;
  }

  private async sync(): Promise<void> {
    const pause = this.settings.get('maintenance.enabled');
    if (pause === this.paused) return;
    const workers = this.discovery
      .getProviders()
      .map((wrapper) => wrapper.instance as unknown)
      .filter((instance): instance is WorkerHost => instance instanceof WorkerHost)
      .map((host) => host.worker);
    try {
      if (pause) {
        // Stop taking jobs everywhere first, then let the running ones finish.
        await Promise.all(workers.map((worker) => worker.pause(true)));
        this.paused = true;
        await Promise.all(workers.map((worker) => worker.pause()));
      } else {
        await Promise.all(workers.map((worker) => worker.resume()));
        this.paused = false;
      }
      this.logger.log(
        pause
          ? `Maintenance mode: paused ${String(workers.length)} queue worker(s)`
          : `Maintenance mode off: resumed ${String(workers.length)} queue worker(s)`,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(`Queue workers were not ${pause ? 'paused' : 'resumed'}: ${reason}`);
    }
  }
}
