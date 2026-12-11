import { Injectable } from '@nestjs/common';
import { type MessageReactionsResponse, REACTION_CHANGED_EVENT } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { ReactionsRepository } from './reactions.repository.js';

/**
 * Putting and taking back reactions (UL-246). Both are idempotent and answer with the message's
 * new summary, so the client can replace its optimistic chips with the server's truth.
 *
 * Who may react: whoever may send to the channel (`channel.message.send`) — a reader of an
 * archived channel or of a DM whose peer left sees the chips but cannot change them. A channel the
 * caller cannot read is `404 channel.not_found` (ADR-0002 §0); a message that is not in that
 * channel, is deleted, or is a thread reply (no reactions on replies yet) is
 * `404 message.not_found`.
 *
 * A real change is announced after its commit to the channel's readers (UL-247, ADR-0006):
 * `reaction:changed` with the actor, the emoji and the message's full counts. A no-op (a repeated
 * put, a take-back of a reaction that is not there) sends nothing.
 */
@Injectable()
export class ReactionsService {
  constructor(
    private readonly repository: ReactionsRepository,
    private readonly access: AccessService,
    private readonly realtime: RealtimePublisher,
  ) {}

  async add(
    channelId: string,
    messageId: string,
    userId: string,
    emoji: string,
  ): Promise<MessageReactionsResponse> {
    const { channelId: channel, messageId: id } = await this.assertCanReact(
      channelId,
      messageId,
      userId,
    );
    const result = await this.repository.add(id, userId, emoji);
    if (result === 'missing') {
      throw apiError(404, 'message.not_found');
    }
    const summary = await this.summary(id, userId);
    if (result === 'added') await this.announce(channel, userId, emoji, true, summary);
    return summary;
  }

  async remove(
    channelId: string,
    messageId: string,
    userId: string,
    emoji: string,
  ): Promise<MessageReactionsResponse> {
    const { channelId: channel, messageId: id } = await this.assertCanReact(
      channelId,
      messageId,
      userId,
    );
    const removed = await this.repository.remove(id, userId, emoji);
    const summary = await this.summary(id, userId);
    if (removed) await this.announce(channel, userId, emoji, false, summary);
    return summary;
  }

  /**
   * Sends the change with the message's counts to the channel's readers. The counts were read
   * after the commit; `mine` is per reader, so it is left out (each client keeps its own).
   */
  private async announce(
    channelId: string,
    actorId: string,
    emoji: string,
    added: boolean,
    summary: MessageReactionsResponse,
  ): Promise<void> {
    await this.realtime.publishToChannel(channelId, REACTION_CHANGED_EVENT, {
      channelId,
      messageId: summary.messageId,
      actorId: actorId.toLowerCase(),
      emoji,
      added,
      // From the same read as the counts, not from `added`: a later take-back by another tab of
      // the actor may already be in it, and a client sets its own `mine` from this.
      actorReacted: summary.reactions.some((chip) => chip.emoji === emoji && chip.mine),
      reactions: summary.reactions.map(({ emoji: chip, count }) => ({ emoji: chip, count })),
    });
  }

  /** The channel and message ids as stored (lowercase), once every check has passed. */
  private async assertCanReact(
    channelId: string,
    messageId: string,
    userId: string,
  ): Promise<{ channelId: string; messageId: string }> {
    const user = { id: userId };
    const channel = await this.access.assertCanRead(user, channelId);
    const message = await this.repository.findMessage(messageId);
    // The path keeps its letter case (ChannelMessageParams) and Postgres returns lowercase.
    // A thread reply (UL-242) takes no reactions yet: no read of a reply shows chips.
    if (
      message?.channelId !== channel.id ||
      message.deletedAt !== null ||
      message.parentId !== null
    ) {
      throw apiError(404, 'message.not_found');
    }
    if (!(await this.access.can(user, 'channel.message.send', { channel }))) {
      throw apiError(403, 'message.react_forbidden');
    }
    return { channelId: channel.id, messageId: message.id };
  }

  private async summary(messageId: string, userId: string): Promise<MessageReactionsResponse> {
    const byMessage = await this.repository.summarize([messageId], userId);
    return { messageId, reactions: byMessage.get(messageId) ?? [] };
  }
}
