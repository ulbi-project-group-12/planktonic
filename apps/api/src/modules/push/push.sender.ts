import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { PUSH_PROVIDERS, type PushProviders } from './push-providers.js';
import type { PushOutcome, PushPayload } from './push-provider.js';
import { type DeliverableDevice, PushRepository } from './push.repository.js';

export interface PushReport {
  sent: number;
  failed: number;
  removed: number;
  /** The users of whom at least one device accepted it. */
  reached: string[];
}

/**
 * Sends one notification to every live device of some users (UL-497) and deletes the tokens the
 * push service called dead. A platform without keys is skipped silently: its devices stay
 * registered for when the keys arrive.
 */
@Injectable()
export class PushSender implements OnApplicationShutdown {
  private readonly logger = new Logger(PushSender.name);

  constructor(
    private readonly repository: PushRepository,
    @Inject(PUSH_PROVIDERS) private readonly providers: PushProviders,
  ) {}

  get enabled(): boolean {
    return Object.keys(this.providers).length > 0;
  }

  /** The users among `userIds` with a device a push can go to now: a live session, a platform with keys. */
  async reachable(userIds: string[]): Promise<string[]> {
    const devices = await this.repository.findDeliverableDevices(userIds, new Date());
    const users = new Set(
      devices.filter(({ platform }) => this.providers[platform]).map(({ userId }) => userId),
    );
    return userIds.filter((userId) => users.has(userId));
  }

  /** A function gives each user a payload of their own, as for a text in their language. */
  async sendToUsers(
    userIds: string[],
    payload: PushPayload | ((userId: string) => PushPayload),
  ): Promise<PushReport> {
    const payloadFor = typeof payload === 'function' ? payload : () => payload;
    const report: PushReport = { sent: 0, failed: 0, removed: 0, reached: [] };
    if (!this.enabled || userIds.length === 0) return report;
    const devices = await this.repository.findDeliverableDevices(userIds, new Date());
    const outcomes = await Promise.all(
      devices.map(async (device): Promise<[DeliverableDevice, PushOutcome] | null> => {
        const provider = this.providers[device.platform];
        return provider
          ? [device, await provider.send(device.token, payloadFor(device.userId))]
          : null;
      }),
    );
    const dead: DeliverableDevice[] = [];
    const reached = new Set<string>();
    for (const entry of outcomes) {
      if (!entry) continue;
      const [device, outcome] = entry;
      if (outcome === 'sent') {
        report.sent += 1;
        reached.add(device.userId);
      } else if (outcome === 'dead') dead.push(device);
      else report.failed += 1;
    }
    report.reached = [...reached];
    report.removed = await this.removeDead(dead);
    return report;
  }

  /**
   * Never throws: the pushes are out, and the caller has to learn whom they reached. A token left
   * behind is called dead again at the next push. Of the error only the name is logged, as its
   * message may quote a token.
   */
  private async removeDead(dead: DeliverableDevice[]): Promise<number> {
    try {
      const removed = await this.repository.deleteDead(dead);
      if (removed > 0) this.logger.log(`Removed ${String(removed)} dead push token(s)`);
      return removed;
    } catch (error) {
      this.logger.warn(
        `${String(dead.length)} dead push token(s) not removed: ${error instanceof Error ? error.name : 'unknown'}`,
      );
      return 0;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.all(Object.values(this.providers).map((provider) => provider.close()));
  }
}
