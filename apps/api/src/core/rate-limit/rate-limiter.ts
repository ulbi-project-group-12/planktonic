import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type RedisClientType } from 'redis';
import type { Env } from '../config/env.js';
import { apiError } from '../errors/api-error.js';
import {
  type AttemptDecision,
  type AttemptReceipt,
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
      return await this.withDeadline((store) => store.consume(buckets));
    } catch {
      throw apiError(503, 'service.unavailable');
    }
  }

  /**
   * Counts an attempt of a limit on failures (RateLimitStore.consumeAttempt): checked and counted
   * atomically like `consume`; the receipt lets a success give its hit back with `release`.
   */
  async consumeAttempt(buckets: readonly RateLimitBucket[]): Promise<AttemptDecision> {
    try {
      return await this.withDeadline((store) => store.consumeAttempt(buckets));
    } catch {
      throw apiError(503, 'service.unavailable');
    }
  }

  /**
   * Gives a successful attempt back, only to the windows it was counted in. Best effort: a failure
   * only leaves the attempt counted, it never fails the caller.
   */
  async release(receipt: AttemptReceipt): Promise<void> {
    try {
      await this.withDeadline((store) => store.release(receipt));
    } catch {
      this.logger.warn('Rate-limit release failed; the attempt stays counted');
    }
  }

  /**
   * Runs one store operation with a 2 s deadline. On a timeout the client is dropped (and
   * destroyed), so a stuck connection never serves the next call.
   */
  private async withDeadline<T>(operation: (store: RateLimitStore) => Promise<T>): Promise<T> {
    let timeout: NodeJS.Timeout | undefined;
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
    try {
      return await Promise.race([
        deadline,
        this.ready(client).then(() => operation(new RateLimitStore(client))),
      ]);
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
