import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ServerToClientEvents } from '@app/contracts';
import type { Namespace, Server } from 'socket.io';
import { AccessService } from '../../core/access/access.service.js';
import type { Env } from '../../core/config/env.js';
import { INSTANCE_ID } from '../../core/instance/instance-id.provider.js';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import type { LocalRealtimeEmitter } from '../../core/realtime/local-realtime-emitter.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { PeopleScope, TaskReadersScope } from '../../core/realtime/relay-message.js';
import { sessionRoom, userRoom } from '../../core/realtime/rooms.js';
import { SessionSockets } from '../../core/realtime/session-sockets.js';
import type { AppSocket } from './realtime.gateway.js';

type BroadcastOptions = Parameters<Namespace['adapter']['disconnectSockets']>[0];

/**
 * `disconnectSockets` as the cluster adapter implements it: publish to the other replicas, then
 * apply locally, returning a promise (the base type declares `void`; the in-memory adapter of a
 * single instance returns `undefined`).
 */
interface ClusterRoomOps {
  disconnectSockets(opts: BroadcastOptions, close: boolean): Promise<void> | undefined;
}

/**
 * The emit arguments of a relayed event. Its payload was parsed with the schema of its event
 * (relay-message.ts), which the type system cannot follow from a string read off Redis.
 */
function relayedArgs(
  payload: unknown,
): Parameters<ServerToClientEvents[keyof ServerToClientEvents]> {
  return [payload] as Parameters<ServerToClientEvents[keyof ServerToClientEvents]>;
}

/** Diagnostic room every socket joins while debug is on. Clients never choose rooms. */
export const DEBUG_ROOM = 'debug';
/** Diagnostic event; its payload names the replica that emitted it. */
export const DEBUG_EVENT = 'debug:ping';

/**
 * How often a replica looks for ended sessions among its own sockets (UL-810). With the time of one
 * check, this is the longest a socket outlives its session when the disconnect signal is lost and
 * the database answers. A check takes at most about 6 s: 2 s to get a connection
 * (Prisma's default `maxWait`) and LIVE_SESSIONS_STATEMENT_TIMEOUT_MS for the query.
 */
export const SESSION_CHECK_MS = 15_000;

/**
 * Postgres cannot cancel a check for us when the connection itself is dead, and such a query may
 * not return for minutes. One of them does not stop the next check; two do, until either settles,
 * so stuck checks never hold more than two pooled connections (as in prisma.health.ts).
 */
export const MAX_RUNNING_SESSION_CHECKS = 2;

export interface DebugPing {
  instanceId: string;
}

/**
 * The api's RealtimePublisher: emits through the Socket.IO server the gateway binds, and so
 * through the Redis Streams adapter to every replica. Services inject `RealtimePublisher`, never
 * this class or the gateway (an adapter in nest() terms).
 */
@Injectable()
export class RealtimeService
  extends RealtimePublisher
  implements SessionSockets, LocalRealtimeEmitter, OnApplicationShutdown
{
  readonly debugEnabled: boolean;

  private readonly logger = new Logger(RealtimeService.name);
  private server?: Server;
  private sessionCheck?: NodeJS.Timeout;
  private runningChecks = 0;

  constructor(
    @Inject(INSTANCE_ID) private readonly instanceId: string,
    config: ConfigService<Env, true>,
    private readonly access: AccessService,
    private readonly metrics: MetricsService,
  ) {
    super();
    this.debugEnabled =
      config.get('NODE_ENV', { infer: true }) === 'test' ||
      config.get('REALTIME_DEBUG', { infer: true });
  }

  bindServer(server: Server): void {
    this.server = server;
  }

  /** Starts the periodic check of this replica's sockets (ADR-0006, amendment of UL-810). */
  startSessionCheck(): void {
    clearInterval(this.sessionCheck);
    this.sessionCheck = setInterval(() => {
      void this.disconnectEndedSessions();
    }, SESSION_CHECK_MS);
    this.sessionCheck.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.sessionCheck);
  }

  /**
   * Disconnects this replica's sockets whose session has ended: revoked, with the disconnect signal
   * lost, or expired, which sends no signal. `user:{id}` events go to a room, not to live sessions,
   * so this bounds how long such a socket gets them. One query for all sockets, however many
   * events there are. An ended session never comes back, so acting after the read is safe, however
   * late the answer. Never rejects: without an answer the sockets stay, and the next round asks
   * again, also while this one still waits (MAX_RUNNING_SESSION_CHECKS). Every round without an
   * answer is counted in `realtime_session_check_failures_total`.
   */
  async disconnectEndedSessions(): Promise<void> {
    if (!this.server) return;
    const sockets = this.server.of('/').sockets.values() as Iterable<AppSocket>;
    const open = new Set(Array.from(sockets, (socket) => socket.data.sessionId));
    if (open.size === 0) return;
    if (this.runningChecks >= MAX_RUNNING_SESSION_CHECKS) {
      this.metrics.sessionCheckFailures.inc();
      this.logger.warn('Skipped a check of the open sockets: the earlier ones have no answer yet');
      return;
    }
    this.runningChecks += 1;
    try {
      const live = new Set(await this.access.listLiveSessionIds([...open]));
      const ended = [...open].filter((sessionId) => !live.has(sessionId));
      for (const sessionId of ended) this.disconnectLocalSession(sessionId);
      if (ended.length > 0) {
        this.logger.log(`Disconnected the sockets of ${String(ended.length)} ended session(s)`);
      }
    } catch (error) {
      this.metrics.sessionCheckFailures.inc();
      this.logger.error(
        'Failed to check the sessions of the open sockets',
        error instanceof Error ? error.stack : String(error),
      );
    } finally {
      this.runningChecks -= 1;
    }
  }

  publish<E extends keyof ServerToClientEvents>(
    room: string,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): void {
    this.emit([room], event, { local: false }, ...args);
  }

  publishToUsers<E extends keyof ServerToClientEvents>(
    userIds: readonly string[],
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): void {
    if (userIds.length === 0) return;
    this.emit(userIds.map(userRoom), event, { local: false }, ...args);
  }

  emitLocal(room: string, event: keyof ServerToClientEvents, payload: unknown): void {
    this.emit([room], event, { local: true }, ...relayedArgs(payload));
  }

  async emitLocalToChannel(
    channelId: string,
    event: keyof ServerToClientEvents,
    payload: unknown,
  ): Promise<void> {
    const sessions = await this.readerSessions(channelId, event);
    if (sessions.length === 0) return;
    this.emit(sessions.map(sessionRoom), event, { local: true }, ...relayedArgs(payload));
  }

  /**
   * `local`: this replica's sockets only (`server.local`), for an event every replica receives on
   * its own (the worker's relay, UL-259); otherwise through the adapter to every replica.
   */
  private emit<E extends keyof ServerToClientEvents>(
    rooms: string[],
    event: E,
    options: { local: boolean },
    ...args: Parameters<ServerToClientEvents[E]>
  ): void {
    const target = rooms.length === 1 ? rooms[0] : `${String(rooms.length)} rooms`;
    if (!this.server) {
      this.logger.warn(
        `Dropped ${event} to ${String(target)}: the Socket.IO server is not bound yet`,
      );
      return;
    }
    // At most once by design (STACK §4.3): the data is committed and the client heals a gap.
    // The Redis Streams adapter broadcasts asynchronously and swallows an XADD failure itself
    // (socket.io-adapter ClusterAdapter), so the catch below only sees synchronous throws, such
    // as a payload that fails to encode. During a Redis outage the publish client has no offline
    // queue (realtime.setup.ts): the XADD fails at once and the adapter drops the event, local
    // sockets included, rather than delivering it later to recipients chosen before the outage.
    // One emit to several rooms reaches a socket in more than one of them once.
    try {
      (options.local ? this.server.local : this.server).to(rooms).emit(event, ...args);
    } catch (error) {
      this.logger.error(
        `Failed to publish ${event} to ${String(target)}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  async publishToChannel<E extends keyof ServerToClientEvents>(
    channelId: string,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): Promise<void> {
    const sessions = await this.readerSessions(channelId, event);
    if (sessions.length === 0) return;
    this.emit(sessions.map(sessionRoom), event, { local: false }, ...args);
  }

  /** The channel's reader sessions; none (logged) if they cannot be read. */
  private async readerSessions(channelId: string, event: string): Promise<string[]> {
    try {
      // After the caller's commit, in a statement of its own: every access change and session
      // revocation committed before this read counts, on whichever replica it happened.
      return await this.access.listReaderSessionIds(channelId);
    } catch (error) {
      this.logger.error(
        `Dropped ${event} for channel ${channelId}: could not read its readers`,
        error instanceof Error ? error.stack : String(error),
      );
      return [];
    }
  }

  async publishToPeople<E extends keyof ServerToClientEvents>(
    scope: PeopleScope,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): Promise<void> {
    const sessions = await this.peopleSessions(scope, event);
    if (sessions.length === 0) return;
    this.emit(sessions.map(sessionRoom), event, { local: false }, ...args);
  }

  async emitLocalToPeople(
    scope: PeopleScope,
    event: keyof ServerToClientEvents,
    payload: unknown,
  ): Promise<void> {
    const sessions = await this.peopleSessions(scope, event);
    if (sessions.length === 0) return;
    this.emit(sessions.map(sessionRoom), event, { local: true }, ...relayedArgs(payload));
  }

  /** The sessions of the scope's people; none (logged) if they cannot be read. */
  private async peopleSessions(scope: PeopleScope, event: string): Promise<string[]> {
    try {
      return await this.access.listPeopleSessionIds(scope);
    } catch (error) {
      this.logger.error(
        `Dropped ${event} for the people of channel ${scope.channelId}: could not read them`,
        error instanceof Error ? error.stack : String(error),
      );
      return [];
    }
  }

  async publishToTaskReaders<E extends keyof ServerToClientEvents>(
    scope: TaskReadersScope,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): Promise<void> {
    const sessions = await this.taskReaderSessions(scope, event);
    if (sessions.length === 0) return;
    this.emit(sessions.map(sessionRoom), event, { local: false }, ...args);
  }

  async emitLocalToTaskReaders(
    scope: TaskReadersScope,
    event: keyof ServerToClientEvents,
    payload: unknown,
  ): Promise<void> {
    const sessions = await this.taskReaderSessions(scope, event);
    if (sessions.length === 0) return;
    this.emit(sessions.map(sessionRoom), event, { local: true }, ...relayedArgs(payload));
  }

  /** The scope's task reader sessions; none (logged) if they cannot be read. */
  private async taskReaderSessions(scope: TaskReadersScope, event: string): Promise<string[]> {
    try {
      // After the caller's commit, like publishToChannel: a membership change committed before
      // this read counts on every replica. One query reads the task readers and, with a channel,
      // keeps only those who may read it too, so both rules see the same snapshot.
      return await this.access.listProjectTaskReaderSessionIds(scope.projectId, scope.channelId);
    } catch (error) {
      this.logger.error(
        `Dropped ${event} for project ${scope.projectId}: could not read its task readers`,
        error instanceof Error ? error.stack : String(error),
      );
      return [];
    }
  }

  /**
   * Relays a transient client signal (`typing`, UL-240) to the live sessions of the channel's
   * readers, on every instance, except the sender's own sockets (`user:{id}`, so none of their
   * tabs or devices). `volatile`: a socket that cannot take it right now misses it, and an event
   * lost in a Redis outage is never caught up; both are fine for a signal that expires in seconds.
   *
   * The same read of reader sessions is the sender's liveness check: unless the sending session is
   * among them (the user still reads the channel and the session is not revoked), nothing is sent
   * and it resolves `false`. Rejects when the read fails; the caller decides what to log.
   */
  async relayToChannel<E extends keyof ServerToClientEvents>(
    channelId: string,
    from: { userId: string; sessionId: string },
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): Promise<boolean> {
    const sessions = await this.access.listReaderSessionIds(channelId);
    const sender = from.sessionId.toLowerCase();
    if (!sessions.some((id) => id.toLowerCase() === sender)) return false;
    if (!this.server) return false;
    const rooms = sessions.map(sessionRoom);
    // Synchronous throws only, as in emit(): the adapter swallows a failed XADD itself.
    this.server
      .to(rooms)
      .except(userRoom(from.userId))
      .volatile.emit(event, ...args);
    return true;
  }

  /**
   * Disconnects the session's sockets: on this replica at once (no Redis needed), on the others
   * through the adapter, without waiting for it (a Redis outage must not hold the request). This
   * is cleanup, not the access boundary: a revoked session is no longer among the recipients of
   * channel events (ADR-0006, amendment), and a socket the disconnect misses loses its personal
   * events within SESSION_CHECK_MS (`disconnectEndedSessions`).
   * The cluster adapter does not retry a failed publish and swallows its error (only its `debug`
   * output shows it); anything else it rejects with is logged here.
   */
  disconnectLocalSession(sessionId: string): void {
    this.server?.local.in(sessionRoom(sessionId)).disconnectSockets();
  }

  disconnectSession(sessionId: string): void {
    if (!this.server) return;
    const room = sessionRoom(sessionId);
    try {
      this.disconnectLocalSession(sessionId);
      const adapter = this.server.of('/').adapter as unknown as ClusterRoomOps;
      const pending = adapter.disconnectSockets(
        { rooms: new Set([room]), except: new Set(), flags: {} },
        false,
      );
      void Promise.resolve(pending).catch((error: unknown) => {
        this.logger.error(
          `Failed to disconnect ${room} on the other replicas`,
          error instanceof Error ? error.stack : String(error),
        );
      });
    } catch (error) {
      this.logger.error(
        `Failed to disconnect ${room}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /** Emits to the debug room through the adapter, so every replica's members receive it. */
  emitDebugPing(): DebugPing | undefined {
    if (!this.debugEnabled || !this.server) return undefined;
    const payload: DebugPing = { instanceId: this.instanceId };
    this.server.to(DEBUG_ROOM).emit(DEBUG_EVENT, payload);
    return payload;
  }
}
