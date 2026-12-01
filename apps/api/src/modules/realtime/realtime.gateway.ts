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
import { channelRoom, userRoom } from '../../core/realtime/rooms.js';
import { AccessTokenVerifier } from '../auth/access-token.verifier.js';
import { AccessService } from '../../core/access/access.service.js';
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
    private readonly access: AccessService,
    private readonly verifier: AccessTokenVerifier,
  ) {}

  afterInit(server: Server): void {
    this.realtime.bindServer(server);
    // Middleware, not a guard on handleConnection (STACK §4.6): socket.io sends CONNECT only
    // after every middleware has called next(), so nothing reaches a socket that failed the
    // check, and a client that sees `connect` is signed in and already in its rooms. Its
    // reconnect catch-up (GET ?afterSeq on `connect`, STACK §4.4) then cannot miss a message
    // committed between the GET and the join. If the client drops meanwhile, socket.io's cleanup
    // leaves the rooms again.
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
    const access = auth.success ? await this.verifier.verify(auth.data.token) : null;
    if (!access) return 'auth.unauthorized';

    socket.data.userId = access.user.id;
    socket.data.sessionId = access.sessionId;
    await this.joinRooms(socket, access.user.id);
    return undefined;
  }

  /**
   * Joins `user:{id}` and `channel:{id}` for each channel the user may read (STACK §4.1), from
   * the database as it is now. Nothing the client sends picks a room.
   */
  private async joinRooms(socket: AppSocket, userId: string): Promise<void> {
    const channelIds = await this.access.listAllReadableChannelIds({ id: userId });
    const rooms: string[] = [userRoom(userId), ...channelIds.map(channelRoom)];
    if (this.realtime.debugEnabled) rooms.push(DEBUG_ROOM);
    await socket.join(rooms);
    this.logger.debug(`Socket ${socket.id} joined ${String(channelIds.length)} channel rooms`);
  }
}
