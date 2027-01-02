import { Injectable } from '@nestjs/common';
import {
  type GetPinsResponse,
  PIN_ADDED_EVENT,
  PIN_REMOVED_EVENT,
  type PinResponse,
  PINS_PER_CHANNEL_MAX,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { toResponse } from '../messages/messages.service.js';
import { type PinRow, PinsRepository } from './pins.repository.js';

function toPinResponse(row: PinRow): PinResponse {
  return {
    channelId: row.channelId,
    messageId: row.messageId,
    pinnedById: row.pinnedById,
    pinnedAt: row.pinnedAt.toISOString(),
    message: toResponse(row.message),
  };
}

/**
 * Pinned messages of a channel (UL-248). Pins are shared by the channel: whoever can read it sees
 * the list, and in an active channel anyone who can read it may pin and unpin (ADR-0002 §7), any
 * message of the channel, a thread reply too. A channel the caller cannot read is `404` (ADR-0002
 * §0, rule 4: 404 or 403); a readable archived channel refuses changes with `403 pin.forbidden`
 * (§0, rule 3: archive after role).
 *
 * A change is announced to the channel's readers after its commit (UL-249, ADR-0006):
 * `pin:added` with the pin, `pin:removed` with the ids. A no-op (a repeated pin, an unpin of a
 * message that is not pinned) sends nothing.
 */
@Injectable()
export class PinsService {
  constructor(
    private readonly repository: PinsRepository,
    private readonly access: AccessService,
    private readonly realtime: RealtimePublisher,
  ) {}

  async list(channelId: string, userId: string): Promise<GetPinsResponse> {
    await this.access.assertCanRead({ id: userId }, channelId);
    const rows = await this.repository.list(channelId);
    return { pins: rows.map(toPinResponse) };
  }

  /** Pins a message of the channel; pinning it again returns the existing pin. */
  async pin(channelId: string, messageId: string, userId: string): Promise<PinResponse> {
    await this.assertCanPin(channelId, userId);
    const result = await this.repository.pin(channelId, messageId, userId);
    if (result === null) throw apiError(404, 'message.not_found');
    if (result === 'limit') {
      throw apiError(409, 'pin.limit_reached', { params: { maximum: PINS_PER_CHANNEL_MAX } });
    }
    const pin = toPinResponse(result.row);
    if (result.created) {
      if (result.row.message.kind === 'GITHUB') {
        // Its text is repository data: no support session gets it, and nobody does in a former
        // notification channel or after a disconnect (UL-330). There the next read shows the pin.
        const { projectRepoId } = result;
        if (projectRepoId !== null) {
          const scope = { channelId: pin.channelId, projectRepoId };
          await this.realtime.publishToPeople(scope, PIN_ADDED_EVENT, { pin });
        }
      } else {
        await this.realtime.publishToChannel(pin.channelId, PIN_ADDED_EVENT, { pin });
      }
    }
    return pin;
  }

  /** Unpins a message; unpinning one that is not pinned succeeds as well. */
  async unpin(channelId: string, messageId: string, userId: string): Promise<void> {
    await this.assertCanPin(channelId, userId);
    if (await this.repository.unpin(channelId, messageId)) {
      // The path keeps its letter case; rows and events carry lowercase ids.
      const ids = { channelId: channelId.toLowerCase(), messageId: messageId.toLowerCase() };
      await this.realtime.publishToChannel(ids.channelId, PIN_REMOVED_EVENT, ids);
    }
  }

  private async assertCanPin(channelId: string, userId: string): Promise<void> {
    const user = { id: userId };
    const channel = await this.access.assertCanRead(user, channelId);
    if (!(await this.access.can(user, 'channel.message.pin', { channel }))) {
      throw apiError(403, 'pin.forbidden');
    }
  }
}
