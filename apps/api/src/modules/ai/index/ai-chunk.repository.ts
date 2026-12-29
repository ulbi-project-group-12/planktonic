import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type ChannelType, Prisma } from '../../../generated/prisma/client.js';
import {
  buildChannelChunks,
  type ChannelChunk,
  chunkHash,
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
  model: string;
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
  constructor(readonly code: string) {
    super(`AI index: the chunks were not written (${code})`);
    this.name = 'AiChunkWriteError';
  }
}

export const chunkKey = ({ windowSeq, part }: { windowSeq: bigint; part: number }): string =>
  `${String(windowSeq)}:${String(part)}`;

/**
 * With `removeMessageFromIndex` below, all that writes `ai_chunks`. It reads messages without a user:
 * a reader's rights are applied where the chunks are searched, never here.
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

  /** The models that made the rows the index has of the channel. */
  async storedModels(channelId: string): Promise<string[]> {
    // Not `distinct`: Prisma would read a row per chunk and compare them here.
    const rows = await this.prisma.aiChunk.groupBy({
      by: ['model'],
      where: { sourceType: 'CHANNEL_WINDOW', sourceId: channelId },
    });
    return rows.map(({ model }) => model);
  }

  /**
   * Writes what still holds. The embedding call happened outside any transaction, so the text may
   * have changed since: under a lock on the channel the windows are read and built again, a vector
   * is stored only when its text is still the current one, and rows of these windows that the
   * current text no longer has are deleted.
   *
   * Every send, edit and deletion of a message locks the channel row `FOR NO KEY UPDATE` first, so while
   * this holds it `FOR SHARE` no message can change: an old text never replaces a newer one, and a
   * deletion comes either before the read here or after the commit, when it can see the row
   * (`removeMessageFromIndex` relies on this). Lock order: channel, then `ai_chunks`.
   *
   * `leftOut` are chunks that get no vector now. A stored row of an older text of theirs goes
   * too: it may hold words that were edited or deleted since. One that differs only in its model
   * stays: its text is right, and after a wrong model name it must not be paid for again.
   */
  async write(
    channelId: string,
    model: string,
    windows: readonly bigint[],
    embedded: readonly EmbeddedChunk[],
    leftOut: readonly ChannelChunk[] = [],
  ): Promise<ChunkWriteResult> {
    const leftOutKeys = new Set(leftOut.map(chunkKey));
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
            chunk,
          ]),
        );
        const gone = (await readStoredChunks(tx, channelId, windows)).filter((row) => {
          const chunk = current.get(chunkKey(row));
          if (!chunk) return true;
          if (!leftOutKeys.has(chunkKey(row))) return false;
          return chunkHash(row.model, chunk.messageIds, chunk.content) !== row.contentHash;
        });
        // By the hash that was read, too: another job shares the channel lock and may have put a new
        // vector into the same row since. PostgreSQL checks it again after waiting for that job.
        const { count: deleted } =
          gone.length === 0
            ? { count: 0 }
            : await tx.aiChunk.deleteMany({
                where: { OR: gone.map(({ id, contentHash }) => ({ id, contentHash })) },
              });

        const valid = embedded.filter(
          ({ chunk }) => current.get(chunkKey(chunk))?.contentHash === chunk.contentHash,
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
          deleted,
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
 * Deletes every row that names a message, in the transaction that deletes the message or changes its
 * text (UL-389): the old text must be out of the index when that commits, however far behind the
 * worker is and whether AI is on or off. Not a read for a user. By `message_ids` alone, so it covers
 * rows of any source.
 *
 * The caller holds the channel row `FOR NO KEY UPDATE`, so no index write is half-way: one that came
 * first is visible here, one that comes later no longer finds the old text. Lock order: channel, then
 * `ai_chunks`, as in `write`.
 */
export function removeMessageFromIndex(
  tx: Prisma.TransactionClient,
  messageId: string,
): Promise<number> {
  return tx.$executeRaw`
    DELETE FROM ai_chunks WHERE message_ids @> ARRAY[${messageId}::uuid]`;
}

type Reader = Pick<Prisma.TransactionClient, 'message' | 'aiChunk' | 'channel'>;

/**
 * Live messages people wrote in the channel feed. Thread replies have no `seq`; a standup's own
 * posts and the messages about pull requests (UL-330) are of another kind.
 *
 * Text forwarded from a direct or group conversation is left out, as the conversation itself is: the
 * forwarder's note stays. So is text whose source channel is gone, since nothing tells what it was.
 * A copy always names the channel of the first original, and keeps it when that message is deleted.
 * Every build of a window reads through here, so the text that is sent, compared and stored follows
 * one rule.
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
      forwardedChannelId: true,
      createdAt: true,
      editedAt: true,
      author: { select: { name: true } },
    },
  });
  const open = await indexedSources(
    db,
    { channels: { some: { id: channelId } } },
    rows.flatMap(({ forwardedChannelId }) => forwardedChannelId ?? []),
  );
  return rows.flatMap(({ author, seq, forwardedBody, forwardedChannelId, ...row }) =>
    seq === null
      ? []
      : [
          {
            ...row,
            seq,
            authorName: author.name,
            forwardedBody:
              forwardedChannelId !== null && open.has(forwardedChannelId) ? forwardedBody : null,
          },
        ],
  );
}

/**
 * Which of the channels that text was forwarded from may go to the provider themselves: public and
 * private ones of this workspace. One query for all.
 */
export async function indexedSources(
  db: Pick<Reader, 'channel'>,
  workspace: Prisma.WorkspaceWhereInput,
  sources: readonly string[],
): Promise<ReadonlySet<string>> {
  if (sources.length === 0) return new Set();
  const channels = await db.channel.findMany({
    where: {
      id: { in: [...new Set(sources)] },
      type: { in: ['PUBLIC', 'PRIVATE'] },
      workspace,
    },
    select: { id: true },
  });
  return new Set(channels.map(({ id }) => id));
}

/** Not a read for a user: the indexer compares hashes and never returns a text. */
function readStoredChunks(
  db: Reader,
  channelId: string,
  windows: readonly bigint[],
): Promise<StoredChunk[]> {
  return db.aiChunk.findMany({
    where: { sourceType: 'CHANNEL_WINDOW', sourceId: channelId, windowSeq: { in: [...windows] } },
    select: { id: true, windowSeq: true, part: true, contentHash: true, model: true },
  });
}

/** AiEmbedder has checked the size and that every number fits the column. */
function vectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(',')}]`;
}
