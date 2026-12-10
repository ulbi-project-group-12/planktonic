import { Injectable } from '@nestjs/common';
import {
  encodeSearchCursor,
  type SearchMessageHit,
  type SearchMessagesQuery,
  type SearchMessagesResponse,
  SearchMessagesResponseSchema,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { type MessageHitRow, SearchRepository } from './search.repository.js';

function toHit(row: MessageHitRow): SearchMessageHit {
  return {
    id: row.id,
    seq: row.seq.toString(),
    channel: {
      id: row.channel_id,
      name: row.channel_name,
      type: row.channel_type,
      projectKey: row.project_key,
    },
    author: { id: row.author_id, name: row.author_name },
    createdAt: row.created_at.toISOString(),
    editedAt: row.edited_at?.toISOString() ?? null,
    text: row.body_text,
  };
}

/** Search rules (STACK §6): who may search where, and the paging around the query. */
@Injectable()
export class SearchService {
  constructor(
    private readonly repository: SearchRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * One page of the caller's message search in the workspace. Only the channels the caller may
   * read right now take part (ADR-0002 §4), so a message of a channel they cannot see is never
   * found, and nothing in the answer tells that it exists. A workspace the caller is not an active
   * member of is "not found" (ADR-0002 §0).
   */
  async searchMessages(
    slug: string,
    userId: string,
    query: SearchMessagesQuery,
  ): Promise<SearchMessagesResponse> {
    const user = { id: userId };
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    if (!workspace || (await this.access.getWorkspaceRole(user, workspace.id)) === null) {
      throw apiError(404, 'workspace.not_found');
    }
    const readableChannelIds = await this.access.listReadableChannelIds(user, workspace.id);
    // One row more than the page tells whether a next page exists without a count query.
    const rows = await this.repository.searchMessages({
      readableChannelIds,
      text: query.q,
      after: query.cursor ?? null,
      take: query.limit + 1,
    });
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return SearchMessagesResponseSchema.parse({
      items: page.map(toHit),
      nextCursor:
        rows.length > query.limit && last !== undefined
          ? encodeSearchCursor(last.rank, last.id)
          : null,
    });
  }
}
