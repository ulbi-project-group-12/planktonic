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
  type PeopleScope,
  type RelayTarget,
} from './relay-message.js';
import { userRoom } from './rooms.js';
import { SessionSockets } from './session-sockets.js';

const REDIS_SHUTDOWN_TIMEOUT_MS = 5_000;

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
 * `publishToChannel`, `publishToPeople` and `publishToTaskReaders` leave the reader lookup to the api replicas, which
 * have the sessions.
 */
@Injectable()
export class RedisRelayPublisher
  extends RealtimePublisher
  implements SessionSockets, OnApplicationShutdown
{
  private readonly logger = new Logger(RedisRelayPublisher.name);
  private readonly client: RelayClient;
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
    // Connects in the background: the worker starts without Redis (BullMQ waits for it too), and
    // until the connection is ready a best-effort publish is dropped.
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

  publishToPeople<E extends keyof ServerToClientEvents>(
    scope: PeopleScope,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): Promise<void> {
    this.send({ people: scope }, event, args[0]);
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
   * Best-effort fire-and-forget session disconnect through the relay. Durable session disconnects
   * go through the outbox (`disconnectSessionNow`) so they survive Redis outages and worker stops.
   */
  disconnectSession(sessionId: string): void {
    if (this.shuttingDown) return;
    if (!this.client.isReady) {
      this.logger.warn('Dropped session disconnect: Redis is not connected');
      return;
    }
    this.client
      .publish(RT_RELAY_CHANNEL, encodeRelayDisconnectSession(sessionId))
      .catch((error: unknown) => {
        this.logger.error(
          `Dropped session disconnect: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  /**
   * Reliable disconnect for outbox-backed worker jobs: rejects if Redis is not ready or the
   * publish fails so BullMQ retries instead of holding pending state in process memory.
   */
  async disconnectSessionNow(sessionId: string): Promise<void> {
    if (this.shuttingDown || !this.client.isReady) {
      throw new Error('Redis relay is not ready to disconnect session');
    }
    await this.client.publish(RT_RELAY_CHANNEL, encodeRelayDisconnectSession(sessionId));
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
          : 'people' in target
            ? `people of channel ${target.people.channelId}`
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
