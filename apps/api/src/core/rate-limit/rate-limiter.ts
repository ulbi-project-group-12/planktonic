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
    try {
      return await this.runOnClient((client) => new RateLimitStore(client).consume(buckets));
    } catch {
      throw apiError(503, 'service.unavailable');
    }
  }

  /**
   * Best-effort return of one hit per bucket, for a spend that turned out to be wasted. Unlike
   * consume this throws the underlying failure: the caller decides what it means (a refund is a
   * courtesy, never worth a 503).
   */
  async refund(buckets: readonly RateLimitBucket[]): Promise<void> {
    await this.runOnClient((client) => new RateLimitStore(client).refund(buckets));
  }

  private async runOnClient<T>(operation: (client: RedisClientType) => Promise<T>): Promise<T> {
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
      return await Promise.race([deadline, this.withConnection(client, operation)]);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async withConnection<T>(
    client: RedisClientType,
    operation: (client: RedisClientType) => Promise<T>,
  ): Promise<T> {
    if (!client.isReady) {
      this.connecting ??= client.connect().finally(() => {
        if (this.client === client) this.connecting = undefined;
      });
      await this.connecting;
    }
    if (this.client !== client) throw new Error('Rate-limit Redis client was replaced');
    return operation(client);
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
