import { Injectable } from '@nestjs/common';
import type { GetPinsResponse, PinResponse } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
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
 * П-4); a readable archived channel refuses changes with `403 pin.forbidden` (П-3).
 */
@Injectable()
export class PinsService {
  constructor(
    private readonly repository: PinsRepository,
    private readonly access: AccessService,
  ) {}

  async list(channelId: string, userId: string): Promise<GetPinsResponse> {
    await this.access.assertCanRead({ id: userId }, channelId);
    const rows = await this.repository.list(channelId);
    return { pins: rows.map(toPinResponse) };
  }

  /** Pins a message of the channel; pinning it again returns the existing pin. */
  async pin(channelId: string, messageId: string, userId: string): Promise<PinResponse> {
    await this.assertCanPin(channelId, userId);
    const row = await this.repository.pin(channelId, messageId, userId);
    if (row === null) throw apiError(404, 'message.not_found');
    return toPinResponse(row);
  }

  /** Unpins a message; unpinning one that is not pinned succeeds as well. */
  async unpin(channelId: string, messageId: string, userId: string): Promise<void> {
    await this.assertCanPin(channelId, userId);
    await this.repository.unpin(channelId, messageId);
  }

  private async assertCanPin(channelId: string, userId: string): Promise<void> {
    const user = { id: userId };
    const channel = await this.access.assertCanRead(user, channelId);
    if (!(await this.access.can(user, 'channel.message.pin', { channel }))) {
      throw apiError(403, 'pin.forbidden');
    }
  }
}
