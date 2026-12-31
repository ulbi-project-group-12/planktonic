import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type AiChunkSource, type ChannelType, Prisma } from '../../../generated/prisma/client.js';
import { buildChannelChunks, windowEnd } from './channel-windows.js';
import { chunkHash, type ChunkMessage, type SourceChunk } from './chunk-text.js';
import { buildDecisionChunks } from './decision-chunks.js';
import { buildStandupAnswerChunk } from './standup-answer-chunks.js';
import { buildTaskChunk } from './task-chunks.js';
import { buildThreadChunks, threadBlockEnd } from './thread-chunks.js';

/** What `ai reindex-project` walks, in this order. */
export const PROJECT_SOURCE_KINDS = ['tasks', 'decisions', 'answers'] as const;
export type ProjectSourceKind = (typeof PROJECT_SOURCE_KINDS)[number];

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

type Reader = Pick<
  Prisma.TransactionClient,
  'message' | 'aiChunk' | 'channel' | 'task' | 'decision' | 'standupAnswer'
>;

/** Whose readers may find the chunks: those of the channel, or of the project without a channel. */
export interface SourceScope {
  workspaceId: string;
  projectId: string | null;
  channelId: string | null;
}

/**
 * What the index is made from: a channel, a thread, a task, a decision, a standup answer. It is cut
 * into pieces, each named by its first number (`window_seq`), so that a change touches a few of them.
 */
export interface IndexSource {
  readonly type: AiChunkSource;
  readonly id: string;
  /** For the log: ids only. */
  readonly label: string;
  /**
   * Holds, `FOR SHARE`, the row that every change of the text locks first. The first statement of a
   * write, before `ai_chunks`.
   */
  lock(tx: Prisma.TransactionClient): Promise<unknown>;
  /**
   * The chunks of these pieces as the live text gives them now; null when the source is gone or may
   * not be indexed. The one place that decides what of it goes out: the text that is sent, compared
   * and stored comes from here.
   */
  read(
    db: Reader,
    pieces: readonly bigint[],
    model: string,
  ): Promise<{ scope: SourceScope; chunks: SourceChunk[] } | null>;
}

export interface EmbeddedChunk {
  chunk: SourceChunk;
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

  /** The answer behind a reply, and where the reply is: neither ever changes for one reply. */
  async findStandupAnswer(messageId: string): Promise<{ id: string; channelId: string } | null> {
    const row = await this.prisma.standupAnswer.findUnique({
      where: { messageId },
      select: { id: true, message: { select: { channelId: true } } },
    });
    return row === null ? null : { id: row.id, channelId: row.message.channelId };
  }

  /** The root of a thread and how many replies it has had, the deleted ones included. */
  findThread(channelId: string, rootId: string): Promise<{ replyCount: number } | null> {
    return this.prisma.message.findFirst({
      where: { id: rootId, channelId, parentId: null },
      select: { replyCount: true },
    });
  }

  /**
   * The first root from this `seq` on that has had replies. A deleted root and one that is not a
   * person's message count too: replies of people may hang on them.
   */
  async nextThread(
    channelId: string,
    fromSeq: bigint,
  ): Promise<{ id: string; seq: bigint; replyCount: number } | null> {
    const root = await this.prisma.message.findFirst({
      where: { channelId, parentId: null, seq: { gte: fromSeq }, replyCount: { gt: 0 } },
      orderBy: { seq: 'asc' },
      select: { id: true, seq: true, replyCount: true },
    });
    // The query asks for a `seq`; the type does not know it.
    return root?.seq == null ? null : { ...root, seq: root.seq };
  }

  findProject(id: string): Promise<{ id: string } | null> {
    return this.prisma.project.findUnique({ where: { id }, select: { id: true } });
  }

  /**
   * The next sources of one kind that a project has, after `after`, in the order of their ids. Ids are
   * never used twice and a source keeps its id, so a place by id stays good while others come and go.
   * What comes behind that place has an event of its own.
   */
  async projectSources(
    kind: ProjectSourceKind,
    projectId: string,
    after: string | undefined,
    take: number,
  ): Promise<IndexSource[]> {
    const page = { orderBy: { id: 'asc' }, take } as const;
    const id = after === undefined ? {} : { id: { gt: after } };
    if (kind === 'tasks') {
      const rows = await this.prisma.task.findMany({
        ...page,
        where: { projectId, ...id },
        select: { id: true },
      });
      return rows.map((row) => taskSource(row.id));
    }
    if (kind === 'decisions') {
      const rows = await this.prisma.decision.findMany({
        ...page,
        where: { projectId, ...id },
        select: { id: true },
      });
      return rows.map((row) => decisionSource(row.id));
    }
    // The answers of the project's standup, whatever channel it posts in now: each stays in the
    // channel of its reply, which may be an earlier one.
    const rows = await this.prisma.standupAnswer.findMany({
      ...page,
      where: { run: { config: { projectId } }, ...id },
      select: { id: true, messageId: true, message: { select: { channelId: true } } },
    });
    return rows.map((row) => standupAnswerSource(row.message.channelId, row.id, row.messageId));
  }

  /**
   * Deletes the rows of a project's sources that are gone: a task or decision that was deleted, an
   * answer whose row or reply is. Ids are never used twice and a row is written only while its source
   * is there, so one statement without the lock of a source is enough.
   */
  removeOrphans(projectId: string): Promise<number> {
    return this.prisma.$executeRaw`
      DELETE FROM ai_chunks c
      WHERE c.project_id = ${projectId}::uuid AND (
        (c.source_type = 'TASK' AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = c.source_id))
        OR (c.source_type = 'DECISION'
          AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.id = c.source_id))
        OR (c.source_type = 'STANDUP_ANSWER' AND NOT EXISTS (
          SELECT 1 FROM standup_answers a JOIN messages m ON m.id = a.message_id
          WHERE a.id = c.source_id AND m.deleted_at IS NULL)))`;
  }

  /** The models that made the rows the index has of a project's tasks, decisions and answers. */
  async storedProjectModels(projectId: string): Promise<string[]> {
    const rows = await this.prisma.aiChunk.groupBy({
      by: ['model'],
      where: { projectId, sourceType: { in: ['TASK', 'DECISION', 'STANDUP_ANSWER'] } },
    });
    return rows.map(({ model }) => model);
  }

  /** The chunks of these pieces as they should be; null when the source has none in the index. */
  async currentChunks(
    source: IndexSource,
    pieces: readonly bigint[],
    model: string,
  ): Promise<SourceChunk[] | null> {
    return (await source.read(this.prisma, pieces, model))?.chunks ?? null;
  }

  storedChunks(source: IndexSource, pieces: readonly bigint[]): Promise<StoredChunk[]> {
    return readStoredChunks(this.prisma, source, pieces);
  }

  /** The models that made the rows the index has of the channel and its threads. */
  async storedModels(channelId: string): Promise<string[]> {
    // Not `distinct`: Prisma would read a row per chunk and compare them here.
    const rows = await this.prisma.aiChunk.groupBy({
      by: ['model'],
      where: { channelId, sourceType: { in: ['CHANNEL_WINDOW', 'THREAD'] } },
    });
    return rows.map(({ model }) => model);
  }

  /**
   * Writes what still holds. The embedding call happened outside any transaction, so the text may
   * have changed since: under the lock of the source its pieces are read and built again, a vector
   * is stored only when its text is still the current one, and rows of these pieces that the
   * current text no longer has are deleted. A source that is gone, or may no longer be indexed,
   * loses all its rows.
   *
   * Every send, edit and deletion of a message or a reply locks the channel row `FOR NO KEY UPDATE`
   * first, so while this holds it `FOR SHARE` no message can change: an old text never replaces a
   * newer one, and a deletion comes either before the read here or after the commit, when it can see
   * the row (`removeMessageFromIndex` relies on this). Lock order: the source, then `ai_chunks`.
   *
   * `leftOut` are chunks that get no vector now. A stored row of an older text of theirs goes
   * too: it may hold words that were edited or deleted since. One that differs only in its model
   * stays: its text is right, and after a wrong model name it must not be paid for again.
   */
  async writeSource(
    source: IndexSource,
    model: string,
    pieces: readonly bigint[],
    embedded: readonly EmbeddedChunk[],
    leftOut: readonly SourceChunk[] = [],
  ): Promise<ChunkWriteResult> {
    const { type, id: sourceId } = source;
    const leftOutKeys = new Set(leftOut.map(chunkKey));
    const vectors = new Map(embedded.map(({ chunk, vector }) => [chunk, vectorLiteral(vector)]));
    try {
      return await this.prisma.$transaction(async (tx) => {
        await source.lock(tx);
        const now = await source.read(tx, pieces, model);
        if (now === null) {
          const { count } = await tx.aiChunk.deleteMany({ where: { sourceType: type, sourceId } });
          return { written: 0, stale: embedded.length, deleted: count };
        }
        const { scope } = now;
        const current = new Map(now.chunks.map((chunk) => [chunkKey(chunk), chunk]));
        const gone = (await readStoredChunks(tx, source, pieces)).filter((row) => {
          const chunk = current.get(chunkKey(row));
          if (!chunk) return true;
          if (!leftOutKeys.has(chunkKey(row))) return false;
          return chunkHash(row.model, chunk.messageIds, chunk.content) !== row.contentHash;
        });
        // By the hash that was read, too: another job shares the lock and may have put a new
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
              ${type}::text::ai_chunk_source, ${sourceId}::uuid, ${chunk.windowSeq}::bigint,
              ${chunk.part}::int, ${scope.workspaceId}::uuid, ${scope.projectId}::uuid,
              ${scope.channelId}::uuid, ${chunk.messageIds}::uuid[], ${chunk.content}::text,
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
 * `ai_chunks`, as in `writeSource`.
 */
export function removeMessageFromIndex(
  tx: Prisma.TransactionClient,
  messageId: string,
): Promise<number> {
  return tx.$executeRaw`
    DELETE FROM ai_chunks WHERE message_ids @> ARRAY[${messageId}::uuid]`;
}

export function isIndexed(
  channel: Pick<IndexChannel, 'type' | 'name'> | null,
): channel is { type: 'PUBLIC' | 'PRIVATE'; name: string } {
  return (channel?.type === 'PUBLIC' || channel?.type === 'PRIVATE') && channel.name !== null;
}

/** The windows of a channel's feed (UL-387). Thread replies have no `seq` and are in none. */
export function channelSource(channelId: string): IndexSource {
  return {
    type: 'CHANNEL_WINDOW',
    id: channelId,
    label: `channel ${channelId}`,
    lock: (tx) => lockChannel(tx, channelId),
    read: async (db, windows, model) => {
      const channel = await readIndexedChannel(db, channelId);
      if (channel === null) return null;
      const messages = await readIndexedMessages(db, channelId, {
        OR: windows.map((seq) => ({ seq: { gte: seq, lte: windowEnd(seq) } })),
      });
      const feed = messages.flatMap(({ seq, ...message }) =>
        seq === null ? [] : [{ ...message, seq }],
      );
      return { scope: channel, chunks: buildChannelChunks(channel.name, windows, feed, model) };
    },
  };
}

/** The blocks of a thread (UL-390): its replies, the first of them with the root. */
export function threadSource(channelId: string, rootId: string): IndexSource {
  return {
    type: 'THREAD',
    id: rootId,
    label: `thread ${rootId}`,
    lock: (tx) => lockChannel(tx, channelId),
    read: async (db, blocks, model) => {
      const channel = await readIndexedChannel(db, channelId);
      if (channel === null) return null;
      const messages = await readIndexedMessages(db, channelId, {
        OR: [
          { id: rootId, parentId: null },
          ...blocks.map((block) => ({
            parentId: rootId,
            threadSeq: { gte: Number(block), lte: Number(threadBlockEnd(block)) },
          })),
        ],
      });
      const root = messages.find(({ id }) => id === rootId) ?? null;
      const replies = messages.flatMap(({ threadSeq, ...message }) =>
        threadSeq === null ? [] : [{ ...message, seq: BigInt(threadSeq) }],
      );
      return {
        scope: channel,
        chunks: buildThreadChunks(channel.name, root, blocks, replies, model),
      };
    },
  };
}

/**
 * A task (UL-391): one chunk, found by the members of its project only, so it has no channel even
 * when it was made from a message. Every change of its text updates its row, which `FOR SHARE` holds
 * back.
 */
export function taskSource(taskId: string): IndexSource {
  return {
    type: 'TASK',
    id: taskId,
    label: `task ${taskId}`,
    lock: (tx) => tx.$queryRaw`SELECT id FROM tasks WHERE id = ${taskId}::uuid FOR SHARE`,
    read: async (db, _pieces, model) => {
      const task = await db.task.findUnique({
        where: { id: taskId },
        select: {
          number: true,
          title: true,
          description: true,
          blockedReason: true,
          createdAt: true,
          projectId: true,
          project: { select: { key: true, workspaceId: true } },
          column: { select: { name: true } },
          events: { orderBy: { id: 'desc' }, take: 1, select: { createdAt: true } },
        },
      });
      if (task === null) return null;
      const { projectId, project, column, events } = task;
      const chunk = buildTaskChunk(
        {
          key: `${project.key}-${String(task.number)}`,
          title: task.title,
          column: column.name,
          blockedReason: task.blockedReason,
          description: task.description,
          updatedAt: events[0]?.createdAt ?? task.createdAt,
        },
        model,
      );
      return {
        scope: { workspaceId: project.workspaceId, projectId, channelId: null },
        chunks: [chunk],
      };
    },
  };
}

/**
 * A decision (UL-392): content of its project, whatever channel its source message was in, so it has
 * no channel and no message ids: it stays when that message is deleted, as the decision does. A
 * replacement updates the old row, which `FOR SHARE` holds back.
 */
export function decisionSource(decisionId: string): IndexSource {
  return {
    type: 'DECISION',
    id: decisionId,
    label: `decision ${decisionId}`,
    lock: (tx) => tx.$queryRaw`SELECT id FROM decisions WHERE id = ${decisionId}::uuid FOR SHARE`,
    read: async (db, _pieces, model) => {
      const decision = await db.decision.findUnique({
        where: { id: decisionId },
        select: {
          title: true,
          body: true,
          status: true,
          supersedeReason: true,
          createdAt: true,
          projectId: true,
          project: { select: { workspaceId: true } },
          supersededBy: { select: { createdAt: true } },
        },
      });
      if (decision === null) return null;
      const { projectId, project, supersededBy, createdAt, ...text } = decision;
      return {
        scope: { workspaceId: project.workspaceId, projectId, channelId: null },
        chunks: buildDecisionChunks(
          { ...text, updatedAt: supersededBy?.createdAt ?? createdAt },
          model,
        ),
      };
    },
  };
}

/**
 * A standup answer (UL-392): one row, found by the readers of the channel its reply is in. The text is
 * the reply's, as they see it, not the form's `answers`, which an edit in the thread leaves behind.
 * Submit, edit and deletion lock the channel row first.
 */
export function standupAnswerSource(
  channelId: string,
  answerId: string,
  messageId: string,
): IndexSource {
  return {
    type: 'STANDUP_ANSWER',
    id: answerId,
    label: `standup answer ${answerId}`,
    lock: (tx) => lockChannel(tx, channelId),
    read: async (db, _pieces, model) => {
      const channel = await readIndexedChannel(db, channelId);
      if (channel === null) return null;
      const answer = await db.standupAnswer.findFirst({
        where: { id: answerId, messageId, message: { channelId, deletedAt: null } },
        select: {
          run: { select: { localDate: true } },
          message: {
            select: {
              bodyText: true,
              createdAt: true,
              editedAt: true,
              author: { select: { name: true } },
            },
          },
        },
      });
      if (answer === null) return null;
      const { bodyText, createdAt, editedAt, author } = answer.message;
      const chunk = buildStandupAnswerChunk(
        {
          messageId,
          localDate: answer.run.localDate,
          authorName: author.name,
          text: bodyText,
          updatedAt: editedAt ?? createdAt,
        },
        model,
      );
      return { scope: channel, chunks: [chunk] };
    },
  };
}

function lockChannel(tx: Prisma.TransactionClient, channelId: string): Promise<unknown> {
  return tx.$queryRaw`SELECT id FROM channels WHERE id = ${channelId}::uuid FOR SHARE`;
}

async function readIndexedChannel(
  db: Reader,
  channelId: string,
): Promise<(SourceScope & { name: string }) | null> {
  const channel = await db.channel.findUnique({
    where: { id: channelId },
    select: { type: true, name: true, workspaceId: true, projectId: true },
  });
  if (!isIndexed(channel)) return null;
  const { name, workspaceId, projectId } = channel;
  return { name, workspaceId, projectId, channelId };
}

/**
 * Live messages people wrote, in their order. A standup's own posts and answers and the messages about
 * pull requests (UL-330) are of another kind.
 *
 * Text forwarded from a direct or group conversation is left out, as the conversation itself is: the
 * forwarder's note stays. So is text whose source channel is gone, since nothing tells what it was.
 * A copy always names the channel of the first original, and keeps it when that message is deleted.
 * Every build of a window or a thread reads through here, so the text that is sent, compared and
 * stored follows one rule.
 */
async function readIndexedMessages(
  db: Reader,
  channelId: string,
  { OR }: { OR: Prisma.MessageWhereInput[] },
): Promise<(ChunkMessage & { seq: bigint | null; threadSeq: number | null })[]> {
  if (OR.length === 0) return [];
  const rows = await db.message.findMany({
    where: { channelId, deletedAt: null, kind: 'USER', OR },
    orderBy: [{ seq: 'asc' }, { threadSeq: 'asc' }],
    select: {
      id: true,
      seq: true,
      threadSeq: true,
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
  return rows.map(({ author, forwardedBody, forwardedChannelId, ...row }) => ({
    ...row,
    authorName: author.name,
    forwardedBody:
      forwardedChannelId !== null && open.has(forwardedChannelId) ? forwardedBody : null,
  }));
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
  { type, id }: IndexSource,
  pieces: readonly bigint[],
): Promise<StoredChunk[]> {
  return db.aiChunk.findMany({
    where: { sourceType: type, sourceId: id, windowSeq: { in: [...pieces] } },
    select: { id: true, windowSeq: true, part: true, contentHash: true, model: true },
  });
}

/** AiEmbedder has checked the size and that every number fits the column. */
function vectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(',')}]`;
}
