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
import { sessionRoom, userRoom } from '../../core/realtime/rooms.js';
import { AccessTokenVerifier } from '../auth/access-token.verifier.js';
import { DEBUG_ROOM, RealtimeService } from './realtime.service.js';

/** What the handshake leaves on an accepted socket (`socket.data`). */
export interface SocketData {
  userId: string;
  sessionId: string;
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
  ) {}

  afterInit(server: Server): void {
    this.realtime.bindServer(server);
    // Middleware, not a guard on handleConnection (STACK §4.6): socket.io sends CONNECT only
    // after every middleware has called next(), so nothing reaches a socket that failed the
    // check, and a client that sees `connect` is signed in and already in its user room, which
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
          // Not a verdict on the token: the client keeps its session and retries later, instead
          // of getting a connection that silently misses events.
          next(connectError('service.unavailable'));
        },
      );
    });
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

    socket.data.userId = access.user.id;
    socket.data.sessionId = access.sessionId;
    await this.joinRooms(socket, access.user.id, access.sessionId);
    // A session revoked between the check above and the join sent its disconnect before this
    // socket was in `session:{id}`: check again now that a later revocation would reach it.
    if (!(await this.verifier.verify(auth.data.token))) return 'auth.unauthorized';
    return undefined;
  }

  /**
   * Joins `user:{id}` and `session:{id}` (core/realtime/rooms.ts). Both follow from who the socket
   * is, never from what it may read: channel events are addressed to the readers' user rooms at
   * emit time (ADR-0006), so no room has to follow access changes. Nothing the client sends picks
   * a room.
   */
  private async joinRooms(socket: AppSocket, userId: string, sessionId: string): Promise<void> {
    const rooms: string[] = [userRoom(userId), sessionRoom(sessionId)];
    if (this.realtime.debugEnabled) rooms.push(DEBUG_ROOM);
    await socket.join(rooms);
  }
}
