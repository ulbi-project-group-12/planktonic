import { Injectable } from '@nestjs/common';
import type { MarkChannelReadResponse } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { ReadStateRepository } from './read-state.repository.js';

/** Read marks (UL-229): how far each reader has read each channel. */
@Injectable()
export class ReadStateService {
  constructor(
    private readonly repository: ReadStateRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * Moves the caller's read pointer in the channel forward to `seq` (clamped to its last message)
   * and returns what is stored. A channel the caller cannot read is "not found" (ADR-0002 §0),
   * archived ones included: reading an archive is allowed, so marking it read is too.
   */
  async markRead(channelId: string, userId: string, seq: string): Promise<MarkChannelReadResponse> {
    const channel = await this.access.assertCanRead({ id: userId }, channelId);
    const state = await this.repository.markRead(userId, channel.id, BigInt(seq));
    if (!state) throw apiError(404, 'channel.not_found');
    return {
      channelId: channel.id,
      lastReadSeq: state.lastReadSeq.toString(),
      unreadCount: Number(state.unreadCount),
    };
  }
}
