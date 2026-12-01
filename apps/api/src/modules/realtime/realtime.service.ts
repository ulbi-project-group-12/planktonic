import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ServerToClientEvents } from '@app/contracts';
import type { Namespace, Server } from 'socket.io';

type BroadcastOptions = Parameters<Namespace['adapter']['addSockets']>[0];

/**
 * The room methods of the adapter as the cluster adapter implements them: they publish to the
 * other replicas, apply locally and return a promise (the base type declares `void`; the
 * in-memory adapter of a single instance returns `undefined`).
 */
/** How long a request waits for a room change to reach Redis before it answers anyway. */
export const ROOM_CHANGE_TIMEOUT_MS = 2_000;

/** Adapter options that target the sockets in these rooms; `local` skips the other replicas. */
function targets(rooms: readonly string[], local = false): BroadcastOptions {
  return { rooms: new Set(rooms), except: new Set(), flags: local ? { local: true } : {} };
}

interface RoomChanges {
  addSockets(opts: BroadcastOptions, rooms: string[]): Promise<void> | undefined;
  delSockets(opts: BroadcastOptions, rooms: string[]): Promise<void> | undefined;
  disconnectSockets(opts: BroadcastOptions, close: boolean): Promise<void> | undefined;
}
import type { Env } from '../../core/config/env.js';
import { INSTANCE_ID } from '../../core/instance/instance-id.provider.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { RealtimeRooms } from '../../core/realtime/realtime-rooms.js';
import { channelRoom, userRoom } from '../../core/realtime/rooms.js';

/**
 * Diagnostic room every socket joins while debug is on. Clients never choose rooms. Not a
 * `channel:{id}` room (core/realtime/rooms.ts), so it never receives channel events.
 */
export const DEBUG_ROOM = 'debug';
/** Diagnostic event; its payload names the replica that emitted it. */
export const DEBUG_EVENT = 'debug:ping';

export interface DebugPing {
  instanceId: string;
}

/**
 * The api's RealtimePublisher: emits through the Socket.IO server the gateway binds, and so
 * through the Redis Streams adapter to every replica. Services inject `RealtimePublisher`, never
 * this class or the gateway (an adapter in nest() terms).
 */
@Injectable()
export class RealtimeService extends RealtimePublisher implements RealtimeRooms {
  readonly debugEnabled: boolean;

  private readonly logger = new Logger(RealtimeService.name);
  private server?: Server;

  constructor(
    @Inject(INSTANCE_ID) private readonly instanceId: string,
    config: ConfigService<Env, true>,
  ) {
    super();
    this.debugEnabled =
      config.get('NODE_ENV', { infer: true }) === 'test' ||
      config.get('REALTIME_DEBUG', { infer: true });
  }

  bindServer(server: Server): void {
    this.server = server;
  }

  publish<E extends keyof ServerToClientEvents>(
    room: string,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): void {
    if (!this.server) {
      this.logger.warn(`Dropped ${event} to ${room}: the Socket.IO server is not bound yet`);
      return;
    }
    // At most once by design (STACK §4.3): the data is committed and the client heals a gap.
    // The Redis Streams adapter broadcasts asynchronously and swallows an XADD failure itself
    // (socket.io-adapter ClusterAdapter), so the catch below only sees synchronous throws, such
    // as a payload that fails to encode. During a Redis outage the XADD waits in the client's
    // offline queue, and delivery, local sockets included, waits with it.
    try {
      this.server.to(room).emit(event, ...args);
    } catch (error) {
      this.logger.error(
        `Failed to publish ${event} to ${room}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * Puts every open socket of these users into the channel's room, on every replica. Used when a
   * channel appears or a user gains access after their handshake; a socket that connects later
   * joins the room there.
   */
  async joinUsersToChannel(userIds: readonly string[], channelId: string): Promise<void> {
    if (userIds.length === 0) return;
    const room = channelRoom(channelId);
    await this.changeRooms(`join users to ${room}`, (adapter) =>
      adapter.addSockets(targets(userIds.map(userRoom)), [room]),
    );
  }

  /**
   * Takes every open socket of the user out of these channels' rooms, on every replica, so a user
   * who lost access stops receiving the channels' events without a reconnect. This replica's
   * sockets leave at once, before the change goes through Redis.
   */
  async leaveUserFromChannels(userId: string, channelIds: readonly string[]): Promise<void> {
    if (channelIds.length === 0) return;
    const rooms = channelIds.map(channelRoom);
    await this.changeRooms(
      `remove ${userRoom(userId)} from ${String(rooms.length)} channel room(s)`,
      (adapter) => adapter.delSockets(targets([userRoom(userId)]), rooms),
      (adapter) => adapter.delSockets(targets([userRoom(userId)], true), rooms),
    );
  }

  /**
   * Disconnects every open socket of the user, on every replica; the client reconnects. This
   * replica's sockets go at once, before the change goes through Redis.
   */
  async disconnectUser(userId: string): Promise<void> {
    await this.changeRooms(
      `disconnect ${userRoom(userId)}`,
      (adapter) => adapter.disconnectSockets(targets([userRoom(userId)]), false),
      (adapter) => adapter.disconnectSockets(targets([userRoom(userId)], true), false),
    );
  }

  /**
   * Runs one room change through the adapter and waits for it, at most `ROOM_CHANGE_TIMEOUT_MS`.
   * The cluster adapter's methods return a promise (publish to Redis, then apply locally) although
   * the base type says `void`. While Redis is down the publish waits in the client's offline
   * queue, so without the bound a request that changed access would hang after its commit; on
   * timeout the change stays queued and applies once Redis is back, and a reconnect reads the
   * rooms from the database anyway. `local`, when given, runs first and synchronously on this
   * replica only (no Redis), so a leave takes effect here even during an outage. Never rejects:
   * the adapter swallows a failed publish itself, only a synchronous throw reaches the catch.
   */
  private async changeRooms(
    what: string,
    change: (adapter: RoomChanges) => Promise<void> | undefined,
    local?: (adapter: RoomChanges) => Promise<void> | undefined,
  ): Promise<void> {
    if (!this.server) {
      this.logger.warn(`Could not ${what}: the Socket.IO server is not bound yet`);
      return;
    }
    const adapter = this.server.of('/').adapter as unknown as RoomChanges;
    let timer: NodeJS.Timeout | undefined;
    try {
      if (local) await local(adapter);
      const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          resolve('timeout');
        }, ROOM_CHANGE_TIMEOUT_MS);
        timer.unref();
      });
      const outcome = await Promise.race([Promise.resolve(change(adapter)), timedOut]);
      if (outcome === 'timeout') {
        this.logger.warn(
          `Did not ${what} within ${String(ROOM_CHANGE_TIMEOUT_MS)} ms (is Redis reachable?); the change stays queued`,
        );
      }
    } catch (error) {
      this.logger.error(`Failed to ${what}`, error instanceof Error ? error.stack : String(error));
    } finally {
      clearTimeout(timer);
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
