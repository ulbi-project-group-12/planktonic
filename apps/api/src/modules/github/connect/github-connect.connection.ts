import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type RedisClientType } from 'redis';
import type { Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { GithubConnectStore } from './github-connect.store.js';

const REDIS_OPERATION_TIMEOUT_MS = 2_000;

/**
 * Redis access of the connect flow, handled as the sign-in flow's (GithubOAuthConnection): one
 * lazy client, a 2 s deadline per operation, a dropped client after a timeout, and 503 when Redis
 * does not answer, so an unchecked state never passes.
 */
@Injectable()
export class GithubConnectConnection implements OnApplicationShutdown {
  private readonly logger = new Logger(GithubConnectConnection.name);
  private client?: RedisClientType;
  private connecting?: Promise<unknown>;

  constructor(private readonly config: ConfigService<Env, true>) {}

  async run<T>(operation: (store: GithubConnectStore) => Promise<T>): Promise<T> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      const client = (this.client ??= this.createClient());
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error('GitHub connect Redis operation timed out'));
          if (this.client === client) {
            this.client = undefined;
            this.connecting = undefined;
            if (client.isOpen) client.destroy();
          }
        }, REDIS_OPERATION_TIMEOUT_MS);
      });
      return await Promise.race([deadline, this.runOnClient(client, operation)]);
    } catch {
      throw apiError(503, 'service.unavailable');
    } finally {
      clearTimeout(timeout);
    }
  }

  private async runOnClient<T>(
    client: RedisClientType,
    operation: (store: GithubConnectStore) => Promise<T>,
  ): Promise<T> {
    if (!client.isReady) {
      this.connecting ??= client.connect().finally(() => {
        if (this.client === client) this.connecting = undefined;
      });
      await this.connecting;
    }
    if (this.client !== client) throw new Error('GitHub connect Redis client was replaced');
    return operation(new GithubConnectStore(client));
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
      this.logger.warn('GitHub connect Redis connection failed');
    });
    return client;
  }
}
