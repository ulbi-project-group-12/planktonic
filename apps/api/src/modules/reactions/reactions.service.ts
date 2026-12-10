import { Injectable } from '@nestjs/common';
import type { MessageReactionsResponse } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { ReactionsRepository } from './reactions.repository.js';

/**
 * Putting and taking back reactions (UL-246). Both are idempotent and answer with the message's
 * new summary, so the client can replace its optimistic chips with the server's truth.
 *
 * Who may react: whoever may send to the channel (`channel.message.send`) — a reader of an
 * archived channel or of a DM whose peer left sees the chips but cannot change them. A channel the
 * caller cannot read is `404 channel.not_found` (ADR-0002 §0); a message that is not in that
 * channel, or is deleted, is `404 message.not_found`.
 *
 * No socket event yet: the other readers see the change on their next load (UL-247 adds it).
 */
@Injectable()
export class ReactionsService {
  constructor(
    private readonly repository: ReactionsRepository,
    private readonly access: AccessService,
  ) {}

  async add(
    channelId: string,
    messageId: string,
    userId: string,
    emoji: string,
  ): Promise<MessageReactionsResponse> {
    const id = await this.assertCanReact(channelId, messageId, userId);
    if ((await this.repository.add(id, userId, emoji)) === 'missing') {
      throw apiError(404, 'message.not_found');
    }
    return this.summary(id, userId);
  }

  async remove(
    channelId: string,
    messageId: string,
    userId: string,
    emoji: string,
  ): Promise<MessageReactionsResponse> {
    const id = await this.assertCanReact(channelId, messageId, userId);
    await this.repository.remove(id, userId, emoji);
    return this.summary(id, userId);
  }

  /** The message id as stored (lowercase), once every check has passed. */
  private async assertCanReact(
    channelId: string,
    messageId: string,
    userId: string,
  ): Promise<string> {
    const user = { id: userId };
    const channel = await this.access.assertCanRead(user, channelId);
    const message = await this.repository.findMessage(messageId);
    // The path keeps its letter case (ChannelMessageParams) and Postgres returns lowercase.
    if (message?.channelId !== channel.id || message.deletedAt !== null) {
      throw apiError(404, 'message.not_found');
    }
    if (!(await this.access.can(user, 'channel.message.send', { channel }))) {
      throw apiError(403, 'message.react_forbidden');
    }
    return message.id;
  }

  private async summary(messageId: string, userId: string): Promise<MessageReactionsResponse> {
    const byMessage = await this.repository.summarize([messageId], userId);
    return { messageId, reactions: byMessage.get(messageId) ?? [] };
  }
}
