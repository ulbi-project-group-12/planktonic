import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type ChannelType, Prisma } from '../../../generated/prisma/client.js';
import {
  buildChannelChunks,
  type ChannelChunk,
  windowEnd,
  type WindowMessage,
} from './channel-windows.js';

export interface IndexChannel {
  type: ChannelType;
  /** Null for DM and GROUP. */
  name: string | null;
  lastSeq: bigint;
}

export interface StoredChunk {
  id: string;
  windowSeq: bigint;
  part: number;
  contentHash: string;
}

export interface EmbeddedChunk {
  chunk: ChannelChunk;
  vector: readonly number[];
}

export interface ChunkWriteResult {
  written: number;
  /** Vectors dropped because their text changed after it was read. */
  stale: number;
  deleted: number;
}

/**
 * A write to the index failed. Made fresh, with no `cause`: a database error may show the row, and
 * BullMQ keeps the message of a failed job.
 */
export class AiChunkWriteError extends Error {
  constructor(
    readonly code: string,
    /** The same vectors would fail again. */
    readonly permanent = false,
  ) {
    super(`AI index: the chunks were not written (${code})`);
    this.name = 'AiChunkWriteError';
  }
}

export const chunkKey = ({ windowSeq, part }: { windowSeq: bigint; part: number }): string =>
  `${String(windowSeq)}:${String(part)}`;

/**
 * With `removeMessageFromIndex` below, all that writes `ai_chunks`. It reads messages without a user: a reader's rights are
 * applied where the chunks are searched, never here.
 */
@Injectable()
export class AiChunkRepository {
  constructor(private readonly prisma: PrismaService) {}

  findChannel(id: string): Promise<IndexChannel | null> {
    return this.prisma.channel.findUnique({
      where: { id },
      select: { type: true, name: true, lastSeq: true },
    });
  }

  readMessages(channelId: string, windows: readonly bigint[]): Promise<WindowMessage[]> {
    return readWindowMessages(this.prisma, channelId, windows);
  }

  storedChunks(channelId: string, windows: readonly bigint[]): Promise<StoredChunk[]> {
    return readStoredChunks(this.prisma, channelId, windows);
  }

  /**
   * Writes what still holds. The embedding call happened outside any transaction, so the text may
   * have changed since: under a lock on the channel the windows are read and built again, a vector
   * is stored only when its text is still the current one, and rows of these windows that the
   * current text no longer has are deleted.
   *
   * Every send, edit and deletion of a message locks the channel row `FOR UPDATE` first, so while
   * this holds it `FOR SHARE` no message can change: an old text never replaces a newer one, and a
   * deletion comes either before the read here or after the commit, when it can see the row
   * (UL-389 relies on this). Lock order: channel, then `ai_chunks`.
   */
  async write(
    channelId: string,
    model: string,
    windows: readonly bigint[],
    embedded: readonly EmbeddedChunk[],
  ): Promise<ChunkWriteResult> {
    const vectors = new Map(embedded.map(({ chunk, vector }) => [chunk, vectorLiteral(vector)]));
    try {
      return await this.prisma.$transaction(async (tx) => {
        const [channel] = await tx.$queryRaw<
          { name: string | null; workspace_id: string; project_id: string | null }[]
        >`
          SELECT name, workspace_id, project_id FROM channels
          WHERE id = ${channelId}::uuid
          FOR SHARE`;
        // Deleted with its chunks, or never a channel with a name.
        if (channel?.name == null) return { written: 0, stale: embedded.length, deleted: 0 };

        const messages = await readWindowMessages(tx, channelId, windows);
        const current = new Map(
          buildChannelChunks(channel.name, windows, messages, model).map((chunk) => [
            chunkKey(chunk),
            chunk.contentHash,
          ]),
        );
        const gone = (await readStoredChunks(tx, channelId, windows)).filter(
          (row) => !current.has(chunkKey(row)),
        );
        if (gone.length > 0) {
          await tx.aiChunk.deleteMany({ where: { id: { in: gone.map(({ id }) => id) } } });
        }

        const valid = embedded.filter(
          ({ chunk }) => current.get(chunkKey(chunk)) === chunk.contentHash,
        );
        if (valid.length > 0) {
          const rows = valid.map(
            ({ chunk }) => Prisma.sql`(
              'CHANNEL_WINDOW'::ai_chunk_source, ${channelId}::uuid, ${chunk.windowSeq}::bigint,
              ${chunk.part}::int, ${channel.workspace_id}::uuid, ${channel.project_id}::uuid,
              ${channelId}::uuid, ${chunk.messageIds}::uuid[], ${chunk.content}::text,
              ${chunk.contentHash}::text, ${model}::text, ${chunk.sourceUpdatedAt}::timestamptz,
              ${vectors.get(chunk)}::vector)`,
          );
          await tx.$executeRaw`
            INSERT INTO ai_chunks (source_type, source_id, window_seq, part, workspace_id,
                                   project_id, channel_id, message_ids, content, content_hash,
                                   model, source_updated_at, embedding)
            VALUES ${Prisma.join(rows)}
            ON CONFLICT (source_type, source_id, window_seq, part) DO UPDATE SET
              workspace_id = EXCLUDED.workspace_id,
              project_id = EXCLUDED.project_id,
              channel_id = EXCLUDED.channel_id,
              message_ids = EXCLUDED.message_ids,
              content = EXCLUDED.content,
              content_hash = EXCLUDED.content_hash,
              model = EXCLUDED.model,
              source_updated_at = EXCLUDED.source_updated_at,
              embedding = EXCLUDED.embedding,
              updated_at = now()`;
        }
        return {
          written: valid.length,
          stale: embedded.length - valid.length,
          deleted: gone.length,
        };
      });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const name = error instanceof Error ? error.name : 'unknown';
      throw new AiChunkWriteError(typeof code === 'string' ? code : name);
    }
  }
}

/**
 * Deletes every row that names a message, in the transaction that deletes the message (UL-389): its
 * text must be out of the index when that commits, however far behind the worker is. Not a read for
 * a user. By `message_ids` alone, so it covers rows of any source.
 *
 * The caller holds the channel row `FOR UPDATE`, so no index write is half-way: one that came first
 * is visible here, one that comes later no longer finds the message. Lock order: channel, then
 * `ai_chunks`, as in `write`.
 */
export function removeMessageFromIndex(
  tx: Prisma.TransactionClient,
  messageId: string,
): Promise<number> {
  return tx.$executeRaw`
    DELETE FROM ai_chunks WHERE message_ids @> ARRAY[${messageId}::uuid]`;
}

type Reader = Pick<Prisma.TransactionClient, 'message' | 'aiChunk'>;

/**
 * Live messages people wrote in the channel feed. Thread replies have no `seq`, a standup's own
 * posts are of another kind.
 */
async function readWindowMessages(
  db: Reader,
  channelId: string,
  windows: readonly bigint[],
): Promise<WindowMessage[]> {
  if (windows.length === 0) return [];
  const rows = await db.message.findMany({
    where: {
      channelId,
      deletedAt: null,
      kind: 'USER',
      OR: windows.map((seq) => ({ seq: { gte: seq, lte: windowEnd(seq) } })),
    },
    orderBy: { seq: 'asc' },
    select: {
      id: true,
      seq: true,
      bodyText: true,
      forwardedBody: true,
      createdAt: true,
      editedAt: true,
      author: { select: { name: true } },
    },
  });
  return rows.flatMap(({ author, seq, ...row }) =>
    seq === null ? [] : [{ ...row, seq, authorName: author.name }],
  );
}

/** Not a read for a user: the indexer compares hashes and never returns a text. */
function readStoredChunks(
  db: Reader,
  channelId: string,
  windows: readonly bigint[],
): Promise<StoredChunk[]> {
  return db.aiChunk.findMany({
    where: { sourceType: 'CHANNEL_WINDOW', sourceId: channelId, windowSeq: { in: [...windows] } },
    select: { id: true, windowSeq: true, part: true, contentHash: true },
  });
}

/** The column holds float4: a number that is finite here may still be too large for it. */
function vectorLiteral(vector: readonly number[]): string {
  if (!vector.every((value) => Number.isFinite(Math.fround(value)))) {
    throw new AiChunkWriteError('vector_out_of_range', true);
  }
  return `[${vector.join(',')}]`;
}
