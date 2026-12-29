import { Injectable } from '@nestjs/common';
import { AccessService } from '../../../core/access/access.service.js';
import { messagePlainText } from '../../messages/message-plain-text.js';
import { AiSourcesRepository } from '../ai-sources.repository.js';
import type { AiPromptSource } from './ai-source-prompt.js';

/** A source with the place its text came from, for a check of access before the prompt is sent. */
export interface AiSourceDoc extends AiPromptSource {
  channelId: string | null;
  projectId: string | null;
}

/**
 * Messages as sources for a prompt, by id: from a search, whose hits are pointers, or from a query
 * of the handler. The live rows are read, and access with them, on every call; nothing is kept.
 *
 * Call it in `beforeSend`, before `confirmAccess`, and give `AiModelChain.chat` its `messages` as a
 * function over what was read: the prompt then never waits for a slot or for another model.
 */
@Injectable()
export class AiMessageSources {
  constructor(
    private readonly repository: AiSourcesRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * In the order of `messageIds`, without those the reader cannot read now, the deleted ones and
   * those without a text. A text forwarded from a direct or group conversation, from another
   * workspace or from an unknown place is left out; the forwarder's note stays.
   */
  async read(
    { userId, workspaceId }: { userId: string; workspaceId: string },
    messageIds: readonly string[],
  ): Promise<AiSourceDoc[]> {
    if (messageIds.length === 0) return [];
    const channelIds = await this.access.listReadableChannelIds({ id: userId }, workspaceId);
    if (channelIds.length === 0) return [];
    const rows = await this.repository.findSourceMessages(workspaceId, channelIds, messageIds);
    const byId = new Map(rows.map((row) => [row.id, row]));
    return [...new Set(messageIds)].flatMap((id): AiSourceDoc[] => {
      const row = byId.get(id);
      if (!row) return [];
      const text = row.bodyText.trim();
      const forwarded = messagePlainText(row.forwardedBody ?? '').trim();
      if (text === '' && forwarded === '') return [];
      return [
        {
          ref: { type: 'MESSAGE', id },
          channelId: row.channelId,
          projectId: row.channel.projectId,
          data: {
            channel: row.channel.name,
            author: row.author.name,
            at: row.createdAt.toISOString(),
            text,
            ...(forwarded === '' ? {} : { forwarded }),
          },
        },
      ];
    });
  }
}
