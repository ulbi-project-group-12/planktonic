import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type RedisClientType } from 'redis';
import type { Env } from '../config/env.js';
import { apiError } from '../errors/api-error.js';
import {
  type RateLimitBucket,
  type RateLimitDecision,
  RateLimitStore,
} from './rate-limit.store.js';

const REDIS_OPERATION_TIMEOUT_MS = 2_000;

/**
 * Fixed-window rate limits in Redis, so every api replica counts against the same buckets. Fails
 * closed: without Redis the caller gets 503, never an unlimited pass. Same connection handling as
 * the login limiter (LoginAttemptsConnection): one lazy client, a 2 s deadline per operation, and
 * a dropped client after a timeout.
 */
@Injectable()
export class RateLimiter implements OnApplicationShutdown {
  private readonly logger = new Logger(RateLimiter.name);
  private client?: RedisClientType;
  private connecting?: Promise<unknown>;

  constructor(private readonly config: ConfigService<Env, true>) {}

  async consume(buckets: readonly RateLimitBucket[]): Promise<RateLimitDecision> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      const client = (this.client ??= this.createClient());
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error('Rate-limit Redis operation timed out'));
          if (this.client === client) {
            this.client = undefined;
            this.connecting = undefined;
            if (client.isOpen) client.destroy();
          }
        }, REDIS_OPERATION_TIMEOUT_MS);
      });
      return await Promise.race([deadline, this.consumeOnClient(client, buckets)]);
    } catch {
      throw apiError(503, 'service.unavailable');
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Gives one hit back to each bucket (RateLimitStore.release): a limit on failures counts every
   * attempt in `consume` and releases the ones that succeeded. Best effort: a failure only leaves
   * the attempt counted, it never fails the caller.
   */
  async release(buckets: readonly RateLimitBucket[]): Promise<void> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      const client = (this.client ??= this.createClient());
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error('Rate-limit Redis operation timed out'));
        }, REDIS_OPERATION_TIMEOUT_MS);
      });
      await Promise.race([
        deadline,
        this.ready(client).then(() => new RateLimitStore(client).release(buckets)),
      ]);
    } catch {
      this.logger.warn('Rate-limit release failed; the attempt stays counted');
    } finally {
      clearTimeout(timeout);
    }
  }

  private async ready(client: RedisClientType): Promise<void> {
    if (!client.isReady) {
      this.connecting ??= client.connect().finally(() => {
        if (this.client === client) this.connecting = undefined;
      });
      await this.connecting;
    }
    if (this.client !== client) throw new Error('Rate-limit Redis client was replaced');
  }

  private async consumeOnClient(
    client: RedisClientType,
    buckets: readonly RateLimitBucket[],
  ): Promise<RateLimitDecision> {
    await this.ready(client);
    return new RateLimitStore(client).consume(buckets);
  }

  onApplicationShutdown(): void {
    if (this.client?.isOpen) this.client.destroy();
  }

  private createClient(): RedisClientType {
    const client: RedisClientType = createClient({
      url: this.config.get('REDIS_URL', { infer: true }),
      disableOfflineQueue: true,
      socket: { connectTimeout: 1_000, reconnectStrategy: false },
    });
    client.on('error', () => {
      this.logger.warn('Rate-limit Redis connection failed');
    });
    return client;
  }
}
