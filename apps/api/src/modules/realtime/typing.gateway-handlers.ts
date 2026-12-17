import { Injectable, Logger } from '@nestjs/common';
import { TYPING_EVENT, TypingRequest } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { reportSocketError } from '../../core/errors/report-error.js';
import type { AppSocket } from './realtime.gateway.js';
import { RealtimeService } from './realtime.service.js';

/**
 * WS adapter for `typing` (UL-240), the first event a client sends. Each event is checked on its
 * own (STACK §4.6), never trusted from the handshake: the user must still be allowed to post in
 * the channel (`channel.message.send`, so not in an archived channel or a DM whose peer left), and
 * the socket's session must still be live (RealtimeService.relayToChannel). An event that fails a
 * check, or whose payload is malformed, is dropped without an answer, so a client learns nothing
 * about a channel it cannot see. Nothing is stored; the relay is `volatile`.
 */
@Injectable()
export class TypingHandlers {
  private readonly logger = new Logger(TypingHandlers.name);

  constructor(
    private readonly access: AccessService,
    private readonly realtime: RealtimeService,
  ) {}

  /** Registers the handler on an admitted socket (the gateway calls it on `connection`). */
  bind(socket: AppSocket): void {
    socket.on(TYPING_EVENT, (payload: unknown) => {
      void this.handle(socket, payload);
    });
  }

  /** Never rejects: a failure is logged and the event is dropped, like a refused one. */
  async handle(socket: AppSocket, payload: unknown): Promise<void> {
    const request = TypingRequest.safeParse(payload);
    if (!request.success) return;
    const { channelId } = request.data;
    const { userId, sessionId } = socket.data;
    try {
      const allowed = await this.access.can({ id: userId }, 'channel.message.send', { channelId });
      if (!allowed) return;
      await this.realtime.relayToChannel(channelId, { userId, sessionId }, TYPING_EVENT, {
        channelId,
        userId,
      });
    } catch (error) {
      this.logger.error(
        `Dropped ${TYPING_EVENT} from socket ${socket.id} for channel ${channelId}`,
        error instanceof Error ? error.stack : String(error),
      );
      reportSocketError(error, TYPING_EVENT);
    }
  }
}
