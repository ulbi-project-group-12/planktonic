import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type RedisClientType } from 'redis';
import type { Env } from '../../core/config/env.js';

/** Redis pub/sub channel: the id of a RUNNING request its author cancelled (UL-384). */
export const AI_CANCEL_CHANNEL = 'ai:cancel';

/** The longest a publish may hold the cancel request after the row is CANCELLED. */
const PUBLISH_TIMEOUT_MS = 1_000;

/**
 * Tells the worker running a request to abort it. The row is CANCELLED before the publish, so a
 * lost message only costs the rest of that one generation: its result is then not stored, since
 * finishing moves only a RUNNING row. The api publishes; the worker holds one subscriber.
 */
@Injectable()
export class AiCancelBus implements OnApplicationShutdown {
  private readonly logger = new Logger(AiCancelBus.name);
  private subscriber?: RedisClientType;
  private publisher?: RedisClientType;
  private publisherReady?: Promise<unknown>;

  constructor(private readonly config: ConfigService<Env, true>) {}

  private client(name: string, publisher: boolean): RedisClientType {
    const client: RedisClientType = createClient({
      url: this.config.get('REDIS_URL', { infer: true }),
      name,
      disableOfflineQueue: publisher,
      socket: publisher
        ? { connectTimeout: PUBLISH_TIMEOUT_MS, reconnectStrategy: false }
        : { connectTimeout: 2_000 },
    });
    client.on('error', (error: Error) => {
      this.logger.warn(`AI cancel ${name} Redis connection: ${error.message}`);
    });
    return client;
  }

  /** Worker: calls `onCancel(requestId)` for every message; node-redis resubscribes by itself. */
  async listen(onCancel: (requestId: string) => void): Promise<void> {
    if (this.subscriber) return;
    const subscriber = this.client('ai-cancel-sub', false);
    this.subscriber = subscriber;
    try {
      await subscriber.connect();
      await subscriber.subscribe(AI_CANCEL_CHANNEL, onCancel);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`AI cancel subscription failed (${reason}); cancelled runs finish unstored`);
    }
  }

  /** Api, after the commit. Never throws: the cancel is already stored. */
  async publish(requestId: string): Promise<void> {
    const { client, ready } = this.acquire();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`no answer in ${String(PUBLISH_TIMEOUT_MS)} ms`));
      }, PUBLISH_TIMEOUT_MS);
    });
    try {
      await Promise.race([ready.then(() => client.publish(AI_CANCEL_CHANNEL, requestId)), timeout]);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`ai:cancel was not published (${reason})`);
      this.drop(client);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The open publisher, or a new one. Concurrent cancels while it connects share the same client
   * and wait for the same connect; a failure drops only the client that failed.
   */
  private acquire(): { client: RedisClientType; ready: Promise<unknown> } {
    if (this.publisher?.isOpen && this.publisherReady) {
      return { client: this.publisher, ready: this.publisherReady };
    }
    const client = this.client('ai-cancel-pub', true);
    const ready = client.connect();
    // Rejections are handled by the publish that awaits it; this keeps a dropped one quiet.
    ready.catch(() => undefined);
    this.publisher = client;
    this.publisherReady = ready;
    return { client, ready };
  }

  private drop(client: RedisClientType): void {
    if (this.publisher === client) {
      this.publisher = undefined;
      this.publisherReady = undefined;
    }
    try {
      client.destroy();
    } catch {
      // Already closed.
    }
  }

  onApplicationShutdown(): void {
    for (const client of [this.subscriber, this.publisher]) {
      try {
        client?.destroy();
      } catch {
        // Already closed.
      }
    }
  }
}
