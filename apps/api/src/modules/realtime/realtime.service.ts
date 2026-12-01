import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ServerToClientEvents } from '@app/contracts';
import type { Server } from 'socket.io';
import { AccessService } from '../../core/access/access.service.js';
import type { Env } from '../../core/config/env.js';
import { INSTANCE_ID } from '../../core/instance/instance-id.provider.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { sessionRoom, userRoom } from '../../core/realtime/rooms.js';
import { SessionSockets } from '../../core/realtime/session-sockets.js';

/** Diagnostic room every socket joins while debug is on. Clients never choose rooms. */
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
export class RealtimeService extends RealtimePublisher implements SessionSockets {
  readonly debugEnabled: boolean;

  private readonly logger = new Logger(RealtimeService.name);
  private server?: Server;

  constructor(
    @Inject(INSTANCE_ID) private readonly instanceId: string,
    config: ConfigService<Env, true>,
    private readonly access: AccessService,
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
    this.emit([room], event, ...args);
  }

  private emit<E extends keyof ServerToClientEvents>(
    rooms: string[],
    event: E,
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
    // as a payload that fails to encode. During a Redis outage the XADD waits in the client's
    // offline queue, and delivery, local sockets included, waits with it; the request does not.
    // One emit to several rooms reaches a socket in more than one of them once.
    try {
      this.server.to(rooms).emit(event, ...args);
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
    let readers: string[];
    try {
      // After the caller's commit, in a statement of its own: every access change committed
      // before this read counts, on whichever replica it happened.
      readers = await this.access.listReadableUserIds(channelId);
    } catch (error) {
      this.logger.error(
        `Dropped ${event} for channel ${channelId}: could not read its readers`,
        error instanceof Error ? error.stack : String(error),
      );
      return;
    }
    if (readers.length === 0) return;
    this.emit(readers.map(userRoom), event, ...args);
  }

  /**
   * Disconnects the session's sockets on this replica at once (no Redis needed) and on the others
   * through the adapter, without waiting for it: a Redis outage must not hold the request.
   */
  disconnectSession(sessionId: string): void {
    if (!this.server) return;
    const room = sessionRoom(sessionId);
    try {
      this.server.local.in(room).disconnectSockets();
      this.server.in(room).disconnectSockets();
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
