import { Injectable, Logger, type OnApplicationShutdown, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type RedisClientType } from 'redis';
import type { Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';

/** Matches the 15-minute access token lifetime in `SessionIssuer`. */
export const SESSION_REVOCATION_TTL_SECONDS = 15 * 60;
const REDIS_OPERATION_TIMEOUT_MS = 2_000;

function revokedKey(sessionId: string): string {
  return `auth:session:revoked:${sessionId}`;
}

@Injectable()
export class SessionRevocationStore implements OnApplicationShutdown {
  private readonly logger = new Logger(SessionRevocationStore.name);
  private client?: RedisClientType;
  private connecting?: Promise<unknown>;

  constructor(@Optional() private readonly config?: ConfigService<Env>) {}

  async markRevoked(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    await this.run(async (client) => {
      const multi = client.multi();
      for (const id of sessionIds) {
        multi.set(revokedKey(id), '1', { EX: SESSION_REVOCATION_TTL_SECONDS });
      }
      await multi.exec();
    });
  }

  async isRevoked(sessionId: string): Promise<boolean> {
    return this.run(async (client) => {
      const value = await client.get(revokedKey(sessionId));
      return value !== null;
    });
  }

  private async run<T>(operation: (client: RedisClientType) => Promise<T>): Promise<T> {
    const url = this.config?.get('REDIS_URL', { infer: true });
    if (!url) {
      throw apiError(503, 'service.unavailable', { message: 'Session check is unavailable' });
    }

    let timeout: NodeJS.Timeout | undefined;
    try {
      const client = (this.client ??= this.createClient(url));
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error('Session revocation Redis operation timed out'));
          if (this.client === client) {
            this.client = undefined;
            this.connecting = undefined;
            if (client.isOpen) client.destroy();
          }
        }, REDIS_OPERATION_TIMEOUT_MS);
      });
      return await Promise.race([deadline, this.runOnClient(client, operation)]);
    } catch (error) {
      if (error instanceof Error && 'getStatus' in error) throw error;
      throw apiError(503, 'service.unavailable', { message: 'Session check is unavailable' });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async runOnClient<T>(
    client: RedisClientType,
    operation: (client: RedisClientType) => Promise<T>,
  ): Promise<T> {
    if (!client.isReady) {
      this.connecting ??= client.connect().finally(() => {
        if (this.client === client) this.connecting = undefined;
      });
      await this.connecting;
    }
    if (this.client !== client) throw new Error('Session revocation Redis client was replaced');
    return operation(client);
  }

  onApplicationShutdown(): void {
    if (this.client?.isOpen) this.client.destroy();
  }

  private createClient(url: string): RedisClientType {
    const client: RedisClientType = createClient({
      url,
      disableOfflineQueue: true,
      socket: { connectTimeout: 1_000, reconnectStrategy: false },
    });
    client.on('error', () => {
      this.logger.warn('Session revocation Redis connection failed');
    });
    return client;
  }
}
