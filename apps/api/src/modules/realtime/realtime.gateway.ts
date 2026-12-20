import { Logger } from '@nestjs/common';
import { WebSocketGateway, WebSocketServer, type OnGatewayInit } from '@nestjs/websockets';
import {
  type ClientToServerEvents,
  errorMessage,
  type ServerToClientEvents,
  SOCKET_PATH,
  type SocketConnectErrorCode,
  type SocketConnectErrorData,
  SocketHandshakeAuth,
} from '@app/contracts';
import type { DefaultEventsMap, Server, Socket } from 'socket.io';
import { reportSocketError } from '../../core/errors/report-error.js';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { PresenceService } from '../../core/realtime/presence/presence.service.js';
import { socketRateLimit } from '../../core/rate-limit/socket-rate-limit.js';
import { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import { sessionRoom, userRoom } from '../../core/realtime/rooms.js';
import { AccessTokenVerifier } from '../auth/access-token.verifier.js';
import { DEBUG_ROOM, RealtimeService } from './realtime.service.js';
import { TypingHandlers } from './typing.gateway-handlers.js';

/** What the handshake leaves on an accepted socket (`socket.data`). */
export interface SocketData {
  userId: string;
  sessionId: string;
  /**
   * An admin reading as `userId` (ADR-0007 §7.5). Such a socket is not the user: it never counts
   * for their presence (UL-237).
   */
  impersonating?: true;
  /** Set once presence tracks the socket (UL-237): the heartbeat refreshes only these. */
  present?: true;
}

/** A socket as the handshake sees it: the contracts' event maps and typed `socket.data`. */
export type AppSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  DefaultEventsMap,
  SocketData
>;

/** The error socket.io sends to the client as `connect_error` with this `data` (contracts). */
function connectError(code: SocketConnectErrorCode): Error {
  const data: SocketConnectErrorData = { code };
  return Object.assign(new Error(errorMessage(code)), { data });
}

/**
 * WS adapter: binds the server for RealtimeService, authenticates every socket and assigns its
 * rooms on the server side only.
 */
@WebSocketGateway({
  path: SOCKET_PATH,
})
export class RealtimeGateway implements OnGatewayInit {
  private readonly logger = new Logger(RealtimeGateway.name);

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly realtime: RealtimeService,
    private readonly verifier: AccessTokenVerifier,
    private readonly metrics: MetricsService,
    private readonly typing: TypingHandlers,
    private readonly presence: PresenceService,
    private readonly limits: UserRateLimits,
  ) {}

  afterInit(server: Server): void {
    this.realtime.bindServer(server);
    // Middleware, not a guard on handleConnection (STACK §4.6): socket.io sends CONNECT only
    // after every middleware has called next(), so nothing reaches a socket that failed the
    // check, and a client that sees `connect` is signed in and already in its session room, which
    // every channel event targets (ADR-0006). Its catch-up (GET on `connect`, STACK §4.4) then
    // cannot miss a message committed between the GET and the join. If the client drops
    // meanwhile, socket.io's cleanup leaves the rooms again.
    server.use((socket, next) => {
      this.admit(socket as AppSocket).then(
        (refusal) => {
          next(refusal && connectError(refusal));
        },
        (error: unknown) => {
          this.logger.error(
            `Failed to admit socket ${socket.id}`,
            error instanceof Error ? error.stack : String(error),
          );
          reportSocketError(error, 'handshake');
          // Not a verdict on the token: the client keeps its session and retries later, instead
          // of getting a connection that silently misses events.
          next(connectError('service.unavailable'));
        },
      );
    });
    // A session revoked while the middleware ran is not reached by its disconnect: Socket.IO
    // registers a socket in the namespace only after next(), and disconnectSockets looks sockets
    // up there. So the session is checked once more here, after registration: a revocation that
    // committed before this check is caught by it, one that commits later finds the socket.
    server.on('connection', (socket: AppSocket) => {
      // Per-user limits on client events (UL-417), before any handler sees them.
      socket.use(socketRateLimit(this.limits, socket.data.userId));
      this.countConnection(socket);
      // Client events are bound synchronously here, before the client can have seen `connect`,
      // so none of its events arrives unhandled. Each handler checks access on its own.
      this.typing.bind(socket);
      // Presence starts only once the re-check has kept the socket (UL-237): a socket it drops
      // never makes its user online, and presence's own reads cannot delay the re-check.
      void this.confirm(socket).then((live) => {
        if (live && socket.connected) this.trackPresence(socket);
      });
    });
    // The heartbeat refreshes this replica's own sockets only; the others refresh theirs.
    this.presence.startHeartbeat(() => server.of('/').sockets.values());
    this.realtime.startSessionCheck();
  }

  /**
   * `ws_connections` (MetricsService): only admitted sockets reach `connection`, so a refused
   * handshake is never counted, and every counted socket emits `disconnect` exactly once, also when
   * the server drops it (`confirm`, a revoked session) or shuts down.
   */
  private countConnection(socket: AppSocket): void {
    this.metrics.wsConnections.inc();
    socket.once('disconnect', () => {
      this.metrics.wsConnections.dec();
    });
  }

  /**
   * Presence (UL-237), for a socket the re-check kept and that is still open. The disconnect is
   * registered before the open is recorded, so a socket that closes at once is still released.
   * Both go through one Redis connection in this order, so the release is applied after the open.
   * `data.present` lets the heartbeat refresh only the sockets presence knows about.
   */
  private trackPresence(socket: AppSocket): void {
    // An admin reading as the user is not the user coming online (ADR-0007 §7.5).
    if (socket.data.impersonating) return;
    socket.data.present = true;
    socket.once('disconnect', () => {
      void this.presence.disconnected(socket);
    });
    void this.presence.connected(socket);
  }

  /**
   * The check after registration; a socket whose session ended meanwhile is disconnected.
   * Resolves with whether the socket was kept.
   */
  private async confirm(socket: AppSocket): Promise<boolean> {
    const auth = SocketHandshakeAuth.safeParse(socket.handshake.auth);
    let live = false;
    try {
      live = auth.success && (await this.verifier.verify(auth.data.token)) !== null;
    } catch (error) {
      // Fail safe: without an answer the socket goes, and its reconnect is checked afresh.
      this.logger.error(
        `Failed to re-check socket ${socket.id}; disconnecting it`,
        error instanceof Error ? error.stack : String(error),
      );
      reportSocketError(error, 'recheck');
    }
    if (!live) socket.disconnect(true);
    return live;
  }

  /**
   * The whole handshake: who is it, then which rooms. Resolves with the refusal code, or with
   * nothing once the socket is in its rooms. Rejects when the database or the join fails.
   */
  async admit(socket: AppSocket): Promise<SocketConnectErrorCode | undefined> {
    const auth = SocketHandshakeAuth.safeParse(socket.handshake.auth);
    if (!auth.success) return 'auth.unauthorized';
    const access = await this.verifier.verify(auth.data.token);
    if (!access) return 'auth.unauthorized';
    // Same gate as the REST guard (UL-158): an unconfirmed account must not receive the feed
    // either. The web client treats the code as a non-auth refusal, so it keeps the session.
    if (!access.user.emailVerified) return 'auth.email_not_verified';

    socket.data.userId = access.user.id;
    socket.data.sessionId = access.sessionId;
    if (access.impersonation) {
      socket.data.impersonating = true;
      // ADR-0007 §7.5: an impersonation socket is not in `user:{id}` (events about the user's
      // account are not for the admin) and sends nothing; channel events reach it through its
      // session room, for PUBLIC channels only (listReaderSessionIds).
      socket.use((_packet, next) => {
        next(new Error('impersonation.read_only'));
      });
      await socket.join([sessionRoom(access.sessionId)]);
      return undefined;
    }
    await this.joinRooms(socket, access.user.id, access.sessionId);
    return undefined;
  }

  /**
   * Joins `user:{id}` and `session:{id}` (core/realtime/rooms.ts). Both follow from who the socket
   * is, never from what it may read: channel events are addressed to the live sessions of the
   * channel's readers at emit time (ADR-0006), so no room has to follow access changes. Nothing
   * the client sends picks a room.
   */
  private async joinRooms(socket: AppSocket, userId: string, sessionId: string): Promise<void> {
    const rooms: string[] = [userRoom(userId), sessionRoom(sessionId)];
    if (this.realtime.debugEnabled) rooms.push(DEBUG_ROOM);
    await socket.join(rooms);
  }
}
