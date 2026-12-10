import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type RedisClientType } from 'redis';
import type { Env } from '../config/env.js';

/** Redis pub/sub channel of settings changes (ADR-0007 §5). */
export const SETTINGS_CHANNEL = 'settings:changed';

export interface SettingsChanged {
  key: string;
  version: number | null;
}

export interface SettingsBusListener {
  /** A `settings:changed` message arrived. */
  changed(message: SettingsChanged): void;
  /** The subscriber connection came back after a drop: messages may have been lost meanwhile. */
  reconnected(): void;
}

/**
 * The cross-process signal of UL-545: `PUBLISH settings:changed` after a commit, and one dedicated
 * subscriber connection per process (a subscribed connection can do nothing else). Pub/sub does not
 * guarantee delivery, so the snapshot also expires on its own (SettingsService), and a reconnect
 * triggers a full reload. A Redis outage never fails a setting write or a boot: it only delays
 * other processes until their snapshot expires.
 */
@Injectable()
export class SettingsBus implements OnApplicationShutdown {
  private readonly logger = new Logger(SettingsBus.name);
  private subscriber?: RedisClientType;
  private publisher?: RedisClientType;
  private publisherReady?: Promise<unknown>;

  constructor(private readonly config: ConfigService<Env, true>) {}

  private client(name: string): RedisClientType {
    const client: RedisClientType = createClient({
      url: this.config.get('REDIS_URL', { infer: true }),
      name,
      socket: { connectTimeout: 2_000 },
    });
    client.on('error', (error: Error) => {
      this.logger.warn(`Settings ${name} Redis connection: ${error.message}`);
    });
    return client;
  }

  /** Starts listening; resolves once subscribed, or at once if Redis is not reachable yet. */
  async listen(listener: SettingsBusListener): Promise<void> {
    if (this.subscriber) return;
    const subscriber = this.client('settings-sub');
    this.subscriber = subscriber;
    let connectedOnce = false;
    subscriber.on('ready', () => {
      // node-redis restores the subscription by itself; what was published meanwhile is lost.
      if (connectedOnce) listener.reconnected();
      connectedOnce = true;
    });
    try {
      await subscriber.connect();
      await subscriber.subscribe(SETTINGS_CHANNEL, (raw) => {
        try {
          listener.changed(JSON.parse(raw) as SettingsChanged);
        } catch {
          listener.changed({ key: '*', version: null });
        }
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Settings subscription is not up yet (${reason}); the snapshot TTL covers`);
    }
  }

  /** After the commit. A failure is logged, never thrown: the change is already committed. */
  async publish(message: SettingsChanged): Promise<void> {
    try {
      const publisher = (this.publisher ??= this.client('settings-pub'));
      this.publisherReady ??= publisher.connect();
      await this.publisherReady;
      await publisher.publish(SETTINGS_CHANNEL, JSON.stringify(message));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`settings:changed was not published (${reason}); readers catch up by TTL`);
    }
  }

  onApplicationShutdown(): void {
    for (const client of [this.subscriber, this.publisher]) {
      try {
        // Also while it is still connecting or reconnecting: that stops the retry loop.
        client?.destroy();
      } catch {
        // Already closed.
      }
    }
  }
}
