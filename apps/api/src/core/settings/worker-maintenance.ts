import { WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { SettingsService } from './settings.service.js';

/**
 * The worker side of maintenance mode (UL-545, category H): while `maintenance.enabled` is on,
 * every BullMQ worker of this process is paused (a running job finishes, no new one starts), and
 * resumed when it goes off. Follows the settings snapshot, so it reacts within the same 2 s / 60 s
 * as any setting.
 */
@Injectable()
export class WorkerMaintenance implements OnApplicationBootstrap {
  private readonly logger = new Logger(WorkerMaintenance.name);
  private paused = false;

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

  /** Brings the workers in line with the current setting. */
  async apply(): Promise<void> {
    const pause = this.settings.get('maintenance.enabled');
    if (pause === this.paused) return;
    this.paused = pause;
    const workers = this.discovery
      .getProviders()
      .map((wrapper) => wrapper.instance as unknown)
      .filter((instance): instance is WorkerHost => instance instanceof WorkerHost)
      .map((host) => host.worker);
    for (const worker of workers) {
      if (pause) await worker.pause();
      else await worker.resume();
    }
    this.logger.log(
      pause
        ? `Maintenance mode: paused ${String(workers.length)} queue worker(s)`
        : `Maintenance mode off: resumed ${String(workers.length)} queue worker(s)`,
    );
  }
}
