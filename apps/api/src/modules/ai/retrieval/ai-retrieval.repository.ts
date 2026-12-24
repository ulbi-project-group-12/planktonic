import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { AiChunkSource } from '../../../generated/prisma/enums.js';

/** How many chunks a search returns (STACK §7.3). */
export const AI_RETRIEVAL_LIMIT = 30;

/**
 * A found chunk: where its text lives, never the text itself. A message may be edited or deleted
 * after the query, and names in `content` can be old (UL-389), so whoever needs the text reads the
 * live rows by id, with their own access filter. `messageIds` may name a message deleted since.
 */
export interface AiRetrievalHit {
  chunkId: string;
  sourceType: AiChunkSource;
  sourceId: string;
  windowSeq: bigint;
  part: number;
  channelId: string | null;
  projectId: string | null;
  messageIds: string[];
  /** Cosine distance to the question: 0 is the same direction, 2 the opposite one. */
  distance: number;
}

/** What a reader may see right now, from `AccessService`. Never stored. */
export interface AiReadableScope {
  channelIds: readonly string[];
  /** Projects whose content the reader may read: opens only the chunks without a channel. */
  projectIds: readonly string[];
}

export interface AiChunkSearch extends AiReadableScope {
  workspaceId: string;
  /** `AiEmbedder.model` of `vector`, the endpoint included: others' vectors cannot be compared. */
  model: string;
  vector: readonly number[];
}

interface HitRow {
  id: string;
  source_type: AiChunkSource;
  source_id: string;
  window_seq: bigint;
  part: number;
  channel_id: string | null;
  project_id: string | null;
  message_ids: string[];
  distance: number;
}

/**
 * The rule of {@link AiRetrievalRepository.accessible} for a hit already found: a chunk of a
 * channel is for the readers of that channel only, whatever project it names; a project opens only
 * a chunk without a channel. Change both together: the integration spec compares them.
 */
export function isReadableHit(
  hit: Pick<AiRetrievalHit, 'channelId' | 'projectId'>,
  { channelIds, projectIds }: AiReadableScope,
): boolean {
  if (hit.channelId !== null) return channelIds.includes(hit.channelId);
  return hit.projectId !== null && projectIds.includes(hit.projectId);
}

/** The only reads of `ai_chunks` on behalf of a user (UL-393). */
@Injectable()
export class AiRetrievalRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The access part of every search over `ai_chunks`, written once: each branch starts its `WHERE`
   * with it. A private channel's chunk names its project too, so `project_id` counts only where
   * `channel_id` is null. An empty list matches nothing. The workspace is not the access rule but a
   * second wall, and it has an index.
   */
  private accessible({ workspaceId, model, channelIds, projectIds }: AiChunkSearch): Prisma.Sql {
    return Prisma.sql`workspace_id = ${workspaceId}::uuid
      AND model = ${model}
      AND (channel_id = ANY(${[...channelIds]}::uuid[])
           OR (channel_id IS NULL AND project_id = ANY(${[...projectIds]}::uuid[])))`;
  }

  /**
   * The AI_RETRIEVAL_LIMIT readable chunks nearest to `vector`, nearest first. An exact scan of the
   * rows the filter leaves: nothing is dropped after the `LIMIT`. `content` is left out on purpose,
   * see {@link AiRetrievalHit}.
   */
  async findNearest(search: AiChunkSearch): Promise<AiRetrievalHit[]> {
    // The column is float4: 1e39 is finite here and infinite there.
    if (!search.vector.every((value) => Number.isFinite(Math.fround(value)))) {
      throw new RangeError('A search vector takes finite float4 numbers only');
    }
    const vector = `[${search.vector.join(',')}]`;
    const rows = await this.prisma.$queryRaw<HitRow[]>`
      SELECT id, source_type, source_id, window_seq, part, channel_id, project_id, message_ids,
             embedding <=> ${vector}::vector AS distance
      FROM ai_chunks
      WHERE ${this.accessible(search)}
      ORDER BY distance, id
      LIMIT ${AI_RETRIEVAL_LIMIT}
    `;
    return rows.map((row) => ({
      chunkId: row.id,
      sourceType: row.source_type,
      sourceId: row.source_id,
      windowSeq: row.window_seq,
      part: row.part,
      channelId: row.channel_id,
      projectId: row.project_id,
      messageIds: row.message_ids,
      distance: row.distance,
    }));
  }
}
