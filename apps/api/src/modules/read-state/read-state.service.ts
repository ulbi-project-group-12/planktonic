import { Injectable } from '@nestjs/common';
import { type MarkChannelReadResponse, READ_UPDATED_EVENT } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import { ReadStateRepository } from './read-state.repository.js';

/** Read marks (UL-229): how far each reader has read each channel. */
@Injectable()
export class ReadStateService {
  constructor(
    private readonly repository: ReadStateRepository,
    private readonly access: AccessService,
    private readonly realtime: RealtimePublisher,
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
    const lastReadSeq = state.lastReadSeq.toString();
    // Committed: the user's other tabs and devices, on any instance, clear the counter (UL-230).
    // Sent even when this mark moved nothing: the stored pointer is the truth, and a client
    // ignores one that is not ahead of its own.
    const mentionCount = Number(state.mentionCount);
    // Both counters follow the pointer: mentions are counted above it too (UL-236).
    this.realtime.publish(userRoom(userId), READ_UPDATED_EVENT, {
      channelId: channel.id,
      lastReadSeq,
      unreadCount: Number(state.unreadCount),
      mentionCount,
    });
    return {
      channelId: channel.id,
      lastReadSeq,
      unreadCount: Number(state.unreadCount),
      mentionCount,
    };
  }
}
