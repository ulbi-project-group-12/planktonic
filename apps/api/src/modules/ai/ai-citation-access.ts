import { Injectable } from '@nestjs/common';
import type { AiCitation } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { visibleMessageText } from '../messages/support-view.js';
import { AiSourcesRepository } from './ai-sources.repository.js';

/** How much of a source a citation shows. */
export const AI_CITATION_TEXT_MAX_LENGTH = 200;

/** A citation as a handler stores it: a pointer with no text or link, closed until a read. */
export function storedMessageCitation(n: number, messageId: string): AiCitation {
  return { n, sourceType: 'MESSAGE', sourceId: messageId, state: 'NO_ACCESS' };
}

/**
 * Resolves stored citations for the person who reads the request, on every read (STACK §7.4): they
 * may have left the channel, and the source may have been edited or deleted since the answer.
 * Fails closed: a source of a type without a check here stays `NO_ACCESS`.
 */
@Injectable()
export class AiCitationAccess {
  constructor(
    private readonly sources: AiSourcesRepository,
    private readonly access: AccessService,
  ) {}

  async forReader(userId: string, citations: AiCitation[]): Promise<AiCitation[]> {
    const ids = citations.flatMap((c) => (c.sourceType === 'MESSAGE' ? [c.sourceId] : []));
    const messages = ids.length === 0 ? [] : await this.sources.findCitedMessages(ids);
    const readable = new Set<string>();
    for (const channelId of new Set(messages.map((message) => message.channelId))) {
      if (await this.access.can({ id: userId }, 'channel.read', { channelId })) {
        readable.add(channelId);
      }
    }
    const byId = new Map(messages.map((message) => [message.id, message]));
    return citations.map(({ n, sourceType, sourceId }): AiCitation => {
      const base = { n, sourceType, sourceId };
      const message = sourceType === 'MESSAGE' ? byId.get(sourceId) : undefined;
      if (!message || !readable.has(message.channelId)) return { ...base, state: 'NO_ACCESS' };
      if (message.deletedAt !== null) return { ...base, state: 'DELETED' };
      const thread = message.parentId === null ? '' : `&thread=${message.parentId}`;
      return {
        ...base,
        state: 'AVAILABLE',
        url: `/workspaces/${message.channel.workspace.slug}/channels/${message.channelId}?message=${message.id}${thread}`,
        text: visibleMessageText(message.kind, message.bodyText)
          .slice(0, AI_CITATION_TEXT_MAX_LENGTH)
          .toWellFormed(),
      };
    });
  }
}
