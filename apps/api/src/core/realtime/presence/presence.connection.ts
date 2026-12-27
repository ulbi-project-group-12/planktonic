import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type RedisClientType } from 'redis';
import type { Env } from '../../config/env.js';
import { PRESENCE_TIMINGS_TOKEN, type PresenceServiceTimings } from './presence.timings.js';
import { PresenceStore } from './presence.store.js';

const REDIS_OPERATION_TIMEOUT_MS = 2_000;

/**
 * Redis access of presence. Same connection handling as the rate limiter and the OAuth store: one
 * lazy client, a 2 s deadline per operation and a dropped client after a timeout. A failure
 * rejects; the callers decide (the gateway logs it, the snapshot answers 503).
 */
@Injectable()
export class PresenceConnection implements OnApplicationShutdown {
  private readonly logger = new Logger(PresenceConnection.name);
  private client?: RedisClientType;
  private connecting?: Promise<unknown>;

  constructor(
    private readonly config: ConfigService<Env, true>,
    @Inject(PRESENCE_TIMINGS_TOKEN) private readonly timings: PresenceServiceTimings,
  ) {}

  async run<T>(operation: (store: PresenceStore) => Promise<T>): Promise<T> {
    let timeout: NodeJS.Timeout | undefined;
    const client = (this.client ??= this.createClient());
    try {
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error('Presence Redis operation timed out'));
          if (this.client === client) {
            this.client = undefined;
            this.connecting = undefined;
            if (client.isOpen) client.destroy();
          }
        }, REDIS_OPERATION_TIMEOUT_MS);
      });
      return await Promise.race([deadline, this.runOnClient(client, operation)]);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async runOnClient<T>(
    client: RedisClientType,
    operation: (store: PresenceStore) => Promise<T>,
  ): Promise<T> {
    if (!client.isReady) {
      this.connecting ??= client.connect().finally(() => {
        if (this.client === client) this.connecting = undefined;
      });
      await this.connecting;
    }
    if (this.client !== client) throw new Error('Presence Redis client was replaced');
    return operation(new PresenceStore(client, this.timings));
  }

  onApplicationShutdown(): void {
    if (this.client?.isOpen) this.client.destroy();
    this.client = undefined;
  }

  private createClient(): RedisClientType {
    const client: RedisClientType = createClient({
      url: this.config.get('REDIS_URL', { infer: true }),
      disableOfflineQueue: true,
      socket: { connectTimeout: 1_000, reconnectStrategy: false },
    });
    client.on('error', () => {
      this.logger.warn('Presence Redis connection failed');
    });
    return client;
  }
}
