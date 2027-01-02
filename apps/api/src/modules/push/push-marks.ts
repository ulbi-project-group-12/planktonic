import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type RedisClientType } from 'redis';
import type { Env } from '../../core/config/env.js';

const REDIS_TIMEOUT_MS = 2_000;

/** How long a mark is kept after the last push to the person. */
export const PUSH_MARK_TTL_S = 7 * 24 * 60 * 60;

/** A HASH per person: channel id → when a push about it last reached a device of theirs (epoch ms). */
export function pushedKey(userId: string): string {
  return `push:pushed:${userId}`;
}

/**
 * Remembers which channels a person's phone may be showing a notification of (UL-724), so that it can
 * be taken back once the channel is read (UL-725). In Redis and best effort: a lost mark only leaves
 * an old notification on a phone.
 */
@Injectable()
export class PushMarks implements OnApplicationShutdown {
  private readonly logger = new Logger(PushMarks.name);
  private connection?: { client: RedisClientType; ready: Promise<unknown> };

  constructor(private readonly config: ConfigService<Env, true>) {}

  /** Never throws and never waits longer than the deadline: the push has gone out already. */
  async pushed(userIds: readonly string[], channelId: string, at: Date): Promise<void> {
    if (userIds.length === 0) return;
    const connection = (this.connection ??= this.connect());
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`no answer of Redis in ${String(REDIS_TIMEOUT_MS)} ms`));
      }, REDIS_TIMEOUT_MS);
    });
    try {
      await Promise.race([
        deadline,
        connection.ready.then(() => {
          const write = connection.client.multi();
          for (const userId of userIds) {
            write.hSet(pushedKey(userId), channelId, String(at.getTime()));
            write.expire(pushedKey(userId), PUSH_MARK_TTL_S);
          }
          return write.exec();
        }),
      ]);
    } catch (error) {
      // The next call opens a new connection.
      if (this.connection === connection) this.connection = undefined;
      destroy(connection.client);
      this.logger.warn(
        `Push marks not written: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  onApplicationShutdown(): void {
    if (this.connection) destroy(this.connection.client);
    this.connection = undefined;
  }

  private connect(): { client: RedisClientType; ready: Promise<unknown> } {
    const client: RedisClientType = createClient({
      url: this.config.get('REDIS_URL', { infer: true }),
      name: 'push-marks',
      disableOfflineQueue: true,
      socket: { connectTimeout: 1_000, reconnectStrategy: false },
    });
    client.on('error', (error: Error) => {
      this.logger.warn(`Push marks Redis connection: ${error.message}`);
    });
    const ready = client.connect();
    // Handled by the write that awaits it; this keeps a dropped one quiet.
    ready.catch(() => undefined);
    return { client, ready };
  }
}

function destroy(client: RedisClientType): void {
  try {
    client.destroy();
  } catch {
    // Already closed.
  }
}
