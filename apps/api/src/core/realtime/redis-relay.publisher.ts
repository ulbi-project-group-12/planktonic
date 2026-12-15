import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SERVER_TO_CLIENT_EVENT_SCHEMAS, type ServerToClientEvents } from '@app/contracts';
import { createClient } from 'redis';
import type { Env } from '../config/env.js';
import { INSTANCE_ID } from '../instance/instance-id.provider.js';
import { RealtimePublisher } from './realtime-publisher.js';
import {
  encodeRelayDisconnectSession,
  encodeRelayMessage,
  RT_RELAY_CHANNEL,
  type RelayTarget,
} from './relay-message.js';
import { userRoom } from './rooms.js';
import { SessionSockets } from './session-sockets.js';

const REDIS_SHUTDOWN_TIMEOUT_MS = 5_000;
const DISCONNECT_RETRY_BASE_MS = 500;
const DISCONNECT_RETRY_MAX_MS = 30_000;
const MAX_PENDING_DISCONNECTS = 10_000;

type RelayClient = Pick<
  ReturnType<typeof createClient>,
  'connect' | 'publish' | 'close' | 'destroy' | 'on' | 'isOpen' | 'isReady'
>;

/** Builds the publisher's Redis client; a test passes its own. */
export const RELAY_CLIENT_FACTORY = Symbol('RELAY_CLIENT_FACTORY');
export type RelayClientFactory = (url: string, name: string) => RelayClient;

export const defaultRelayClientFactory: RelayClientFactory = (url, name) =>
  // No offline queue, like the api's realtime client (ADR-0006, amendment): during an outage a
  // publish fails at once and the event is dropped instead of going out minutes later.
  createClient({ url, name, disableOfflineQueue: true });

/**
 * The worker's RealtimePublisher (UL-259, STACK §4.2): the worker has no sockets, so it publishes
 * `{ target, event, payload }` to the Redis channel `rt:relay`, and every api replica emits it to
 * its own sockets (RealtimeRelaySubscriber). Services inject `RealtimePublisher` as in the api.
 *
 * At most once, as every realtime emit: the payload is checked against the contracts first (a
 * wrong one is a bug, logged and dropped), and a publish that fails (Redis unreachable, not yet
 * connected) is logged and dropped. Neither method throws into the job that called it.
 * `publishToChannel` and `publishToTaskReaders` leave the reader lookup to the api replicas, which
 * have the sessions.
 */
@Injectable()
export class RedisRelayPublisher
  extends RealtimePublisher
  implements SessionSockets, OnApplicationShutdown
{
  private readonly logger = new Logger(RedisRelayPublisher.name);
  private readonly client: RelayClient;
  private readonly pendingDisconnects = new Set<string>();
  private readonly inFlightDisconnects = new Set<string>();
  private disconnectRetryTimer: NodeJS.Timeout | undefined;
  private disconnectRetryAttempt = 0;
  private shuttingDown = false;

  constructor(
    config: ConfigService<Env, true>,
    @Inject(INSTANCE_ID) instanceId: string,
    @Inject(RELAY_CLIENT_FACTORY) factory: RelayClientFactory,
  ) {
    super();
    this.client = factory(
      config.get('REDIS_URL', { infer: true }),
      `worker:${instanceId}:rt-relay`,
    );
    this.client.on('error', (error: Error) => {
      this.logger.error(`Redis error: ${error.message}`);
    });
    this.client.on('ready', () => {
      this.disconnectRetryAttempt = 0;
      this.flushPendingDisconnects();
    });
    // Connects in the background: the worker starts without Redis (BullMQ waits for it too), and
    // until the connection is ready a publish is dropped.
    this.client.connect().catch((error: unknown) => {
      this.logger.error(
        `Could not connect: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  /** Whether a publish would go out now (connected to Redis). */
  get ready(): boolean {
    return this.client.isReady;
  }

  publish<E extends keyof ServerToClientEvents>(
    room: string,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): void {
    this.send({ room }, event, args[0]);
  }

  /** One relay message per `user:{id}` room: a socket belongs to one user, so none gets two. */
  publishToUsers<E extends keyof ServerToClientEvents>(
    userIds: readonly string[],
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): void {
    for (const userId of new Set(userIds)) this.send({ room: userRoom(userId) }, event, args[0]);
  }

  publishToChannel<E extends keyof ServerToClientEvents>(
    channelId: string,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): Promise<void> {
    this.send({ channelId }, event, args[0]);
    return Promise.resolve();
  }

  publishToTaskReaders<E extends keyof ServerToClientEvents>(
    scope: { projectId: string; channelId?: string },
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): Promise<void> {
    const target =
      scope.channelId === undefined
        ? { projectId: scope.projectId }
        : { projectId: scope.projectId, channelId: scope.channelId };
    this.send(target, event, args[0]);
    return Promise.resolve();
  }

  /**
   * Ends the session's sockets through the relay: every api replica receives the control message
   * and disconnects its own. Unlike ordinary realtime events, a lost disconnect leaves a revoked
   * socket inside `user:{id}`, so a disconnect queued before Redis is ready or after a failed
   * publish is retried until accepted or shutdown.
   */
  disconnectSession(sessionId: string): void {
    if (this.shuttingDown) return;
    this.queueDisconnect(sessionId);
    if (!this.client.isReady) {
      this.logger.warn('Queued a session disconnect until Redis is ready');
      this.scheduleDisconnectRetry();
      return;
    }
    this.publishDisconnect(sessionId);
  }

  private queueDisconnect(sessionId: string): void {
    if (
      !this.pendingDisconnects.has(sessionId) &&
      this.pendingDisconnects.size >= MAX_PENDING_DISCONNECTS
    ) {
      const oldest = this.pendingDisconnects.values().next().value;
      if (oldest !== undefined) this.pendingDisconnects.delete(oldest);
    }
    this.pendingDisconnects.add(sessionId);
  }

  private publishDisconnect(sessionId: string): void {
    if (this.shuttingDown || this.inFlightDisconnects.has(sessionId)) return;
    this.inFlightDisconnects.add(sessionId);
    this.client
      .publish(RT_RELAY_CHANNEL, encodeRelayDisconnectSession(sessionId))
      .then(() => {
        this.inFlightDisconnects.delete(sessionId);
        this.pendingDisconnects.delete(sessionId);
        if (this.pendingDisconnects.size === 0) {
          this.disconnectRetryAttempt = 0;
          this.clearDisconnectRetry();
        }
      })
      .catch((error: unknown) => {
        this.inFlightDisconnects.delete(sessionId);
        this.logger.error(
          `Retrying a session disconnect: ${error instanceof Error ? error.message : String(error)}`,
        );
        if (!this.shuttingDown) this.scheduleDisconnectRetry();
      });
  }

  private flushPendingDisconnects(): void {
    this.clearDisconnectRetry();
    if (this.shuttingDown || !this.client.isReady || this.pendingDisconnects.size === 0) return;
    for (const sessionId of this.pendingDisconnects) {
      this.publishDisconnect(sessionId);
    }
  }

  private scheduleDisconnectRetry(): void {
    if (
      this.shuttingDown ||
      this.disconnectRetryTimer !== undefined ||
      this.pendingDisconnects.size === 0
    ) {
      return;
    }
    const delay = Math.min(
      DISCONNECT_RETRY_MAX_MS,
      DISCONNECT_RETRY_BASE_MS * 2 ** Math.min(this.disconnectRetryAttempt, 6),
    );
    this.disconnectRetryAttempt += 1;
    this.disconnectRetryTimer = setTimeout(() => {
      this.disconnectRetryTimer = undefined;
      if (this.shuttingDown) return;
      if (this.client.isReady) this.flushPendingDisconnects();
      else this.scheduleDisconnectRetry();
    }, delay);
    this.disconnectRetryTimer.unref();
  }

  private clearDisconnectRetry(): void {
    if (this.disconnectRetryTimer !== undefined) {
      clearTimeout(this.disconnectRetryTimer);
      this.disconnectRetryTimer = undefined;
    }
  }

  private send<E extends keyof ServerToClientEvents>(
    target: RelayTarget,
    event: E,
    payload: Parameters<ServerToClientEvents[E]>[0],
  ): void {
    const where =
      'room' in target
        ? target.room
        : 'projectId' in target
          ? `task readers of project ${target.projectId}`
          : `channel ${target.channelId}`;
    // The api checks it too; checking here puts the error next to the code that made it.
    if (!SERVER_TO_CLIENT_EVENT_SCHEMAS[event].safeParse(payload).success) {
      this.logger.error(`Dropped ${event} to ${where}: the payload does not match the contract`);
      return;
    }
    if (!this.client.isReady) {
      this.logger.warn(`Dropped ${event} to ${where}: Redis is not connected`);
      return;
    }
    this.client
      .publish(RT_RELAY_CHANNEL, encodeRelayMessage(target, event, payload))
      .catch((error: unknown) => {
        this.logger.error(
          `Dropped ${event} to ${where}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  /**
   * Closes the connection within a deadline, destroying it after that: a client still trying to
   * reach Redis must not hold the worker's shutdown (UL-255).
   */
  async onApplicationShutdown(): Promise<void> {
    this.shuttingDown = true;
    this.clearDisconnectRetry();
    this.pendingDisconnects.clear();
    if (!this.client.isOpen) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.client.close(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Redis shutdown timed out'));
          }, REDIS_SHUTDOWN_TIMEOUT_MS);
        }),
      ]);
    } catch {
      this.client.destroy();
    } finally {
      clearTimeout(timer);
    }
  }
}
