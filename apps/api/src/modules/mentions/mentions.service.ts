import { Injectable } from '@nestjs/common';
import {
  type ListMyMentionsQuery,
  type ListMyMentionsResponse,
  ListMyMentionsResponseSchema,
  MY_MENTION_EXCERPT_LENGTH,
  type MyMention,
  myMentionsCursor,
  parseMyMentionsCursor,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { namedPlainText } from '../messages/mention-names.repository.js';
import { type MentionRow, MentionsRepository } from './mentions.repository.js';

function toItem(
  { id, kind, createdAt, message, channel }: MentionRow,
  names: ReadonlyMap<string, string>,
): MyMention {
  const text = namedPlainText(message.body, message.bodyText, names);
  return {
    id,
    kind,
    createdAt: createdAt.toISOString(),
    message: {
      id: message.id,
      channelId: channel.id,
      seq: message.seq?.toString() ?? null,
      threadRootId: message.parentId,
      // By code points: a cut through a surrogate pair would send half an emoji.
      excerpt: Array.from(text).slice(0, MY_MENTION_EXCERPT_LENGTH).join(''),
      author: message.author,
    },
    channel,
  };
}

/** The "Mentions" group of "My work" (UL-311). */
@Injectable()
export class MentionsService {
  constructor(
    private readonly repository: MentionsRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * One page of the messages that mention the caller, in the channels of the workspace they may
   * read right now (ADR-0002 §4). The channel list is read on every request, never cached: a
   * mention row outlives the person's access to its channel, and must not show its text then.
   * 404 for a workspace without the caller's membership, like every workspace-scoped read.
   */
  async listMine(
    slug: string,
    userId: string,
    query: ListMyMentionsQuery,
  ): Promise<ListMyMentionsResponse> {
    const user = { id: userId };
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    if (!workspace || (await this.access.getWorkspaceRole(user, workspace.id)) === null) {
      throw apiError(404, 'workspace.not_found');
    }
    const channelIds = await this.access.listReadableChannelIds(user, workspace.id);
    if (channelIds.length === 0) return { items: [], nextCursor: null };
    const before = query.cursor === undefined ? undefined : parseMyMentionsCursor(query.cursor);
    // One row more than the page tells whether a next page exists without a count query.
    const rows = await this.repository.listInChannels(userId, channelIds, query.limit + 1, before);
    const page = rows.slice(0, query.limit);
    const names = await this.repository.findMentionNames(
      workspace.id,
      page.map(({ message }) => message.body),
    );
    const items = page.map((row) => toItem(row, names));
    const last = items.at(-1);
    return ListMyMentionsResponseSchema.parse({
      items,
      nextCursor:
        rows.length > query.limit && last ? myMentionsCursor(last.createdAt, last.id) : null,
    });
  }
}
