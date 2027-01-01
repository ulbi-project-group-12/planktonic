import { Injectable } from '@nestjs/common';
import type { AiKind, AiScope } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type AiRequestStatus, Prisma } from '../../generated/prisma/client.js';
import { type OwnProviderFacts, ownProviderSelect } from './ai-chat-gate.js';

export interface NewAiRequest {
  /** Named by a caller that needs it before the row exists; otherwise the database makes one. */
  id?: string;
  userId: string;
  workspaceId: string;
  kind: AiKind;
  scope: AiScope;
  projectId: string | null;
  channelId: string | null;
  rootMessageId: string | null;
  question: string | null;
  /** What else the kind was asked with, see `ai-request-params.ts`. */
  params?: Prisma.InputJsonObject;
  clientRequestId: string;
  priority: number;
}

/**
 * What was spent, from a single call up to a whole run. The one type for it, results and errors
 * alike, so that `unmetered` travels with the numbers.
 */
export interface AiTokens {
  /** null: no model answered. */
  model: string | null;
  tokensIn: number;
  tokensOut: number;
  /** The numbers are not all: a call did not say what it cost (UL-386). */
  unmetered?: boolean;
}

const requestSelect = {
  id: true,
  userId: true,
  workspaceId: true,
  kind: true,
  scope: true,
  projectId: true,
  channelId: true,
  rootMessageId: true,
  question: true,
  params: true,
  priority: true,
  status: true,
  result: true,
  errorCode: true,
  tokensIn: true,
  tokensOut: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
  workspace: { select: { aiSettings: { select: ownProviderSelect } } },
} as const satisfies Prisma.AiRequestSelect;

type AiRequestRecord = Prisma.AiRequestGetPayload<{ select: typeof requestSelect }>;

/** `workspace` is always read; it says only at which gate the request waits (`chatGateOf`). */
export type AiRequestRow = Omit<AiRequestRecord, 'workspace'> &
  Partial<Pick<AiRequestRecord, 'workspace'>>;

const openSelect = {
  id: true,
  userId: true,
  createdAt: true,
  startedAt: true,
} as const satisfies Prisma.AiRequestSelect;

/** An unfinished request as the sweep of lost jobs lists it (UL-847). */
export type OpenAiRequest = Prisma.AiRequestGetPayload<{ select: typeof openSelect }>;

/**
 * Prisma access for AI requests (UL-384). Every status change is one guarded `updateMany` on the
 * expected status, so concurrent movers (a retried job, a cancel, a finishing run) cannot both
 * win; each method says whether it moved the row.
 */
@Injectable()
export class AiRequestsRepository {
  constructor(private readonly prisma: PrismaService) {}

  findWorkspaceBySlug(slug: string) {
    return this.prisma.workspace.findUnique({ where: { slug }, select: { id: true } });
  }

  findProjectByKey(workspaceId: string, key: string) {
    return this.prisma.project.findUnique({
      where: { workspaceId_key: { workspaceId, key } },
      select: { id: true },
    });
  }

  /** A live thread root (not a reply, not deleted) of the channel, or null. */
  async isThreadRoot(channelId: string, messageId: string): Promise<boolean> {
    const root = await this.prisma.message.findFirst({
      where: { id: messageId, channelId, parentId: null, deletedAt: null },
      select: { id: true },
    });
    return root !== null;
  }

  /** How far the user has read the channel; 0 when they have read nothing there. */
  async findLastReadSeq(userId: string, channelId: string): Promise<bigint> {
    const state = await this.prisma.channelReadState.findUnique({
      where: { userId_channelId: { userId, channelId } },
      select: { lastReadSeq: true },
    });
    return state?.lastReadSeq ?? 0n;
  }

  find(id: string): Promise<AiRequestRow | null> {
    return this.prisma.aiRequest.findUnique({ where: { id }, select: requestSelect });
  }

  /** The author's request; another user's reads as missing. */
  findOwn(id: string, userId: string): Promise<AiRequestRow | null> {
    return this.prisma.aiRequest.findFirst({ where: { id, userId }, select: requestSelect });
  }

  /** The user's unfinished requests. */
  async listOpenIdsOf(userId: string): Promise<string[]> {
    const rows = await this.prisma.aiRequest.findMany({
      where: { userId, status: { in: ['QUEUED', 'RUNNING'] } },
      select: { id: true },
    });
    return rows.map(({ id }) => id);
  }

  /** The user-independent part of the own AI provider of a workspace (UL-950), or null. */
  findOwnProvider(workspaceId: string): Promise<OwnProviderFacts | null> {
    return this.prisma.workspaceAiSettings.findUnique({
      where: { workspaceId },
      select: ownProviderSelect,
    });
  }

  /** The waiting requests of a workspace. */
  async listQueuedIdsOf(workspaceId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM ai_requests WHERE status = 'QUEUED' AND workspace_id = ${workspaceId}::uuid`;
    return rows.map(({ id }) => id);
  }

  /** The starts of standup summaries in a workspace that are not over, by their tokens (UL-407). */
  async listPendingSummariesOf(workspaceId: string): Promise<string[]> {
    const rows = await this.prisma.standupSummary.findMany({
      where: { status: 'PENDING', run: { config: { project: { workspaceId } } } },
      select: { runToken: true },
    });
    return rows.map(({ runToken }) => runToken);
  }

  /** Where the request stands and the tokens of all its runs so far. */
  findSpent(
    id: string,
  ): Promise<{ status: AiRequestStatus; tokensIn: number; tokensOut: number } | null> {
    return this.prisma.aiRequest.findUnique({
      where: { id },
      select: { status: true, tokensIn: true, tokensOut: true },
    });
  }

  findByClientRequestId(userId: string, clientRequestId: string): Promise<AiRequestRow | null> {
    return this.prisma.aiRequest.findUnique({
      where: { userId_clientRequestId: { userId, clientRequestId } },
      select: requestSelect,
    });
  }

  /**
   * Stores a QUEUED request, or finds the one this author already stored under the same
   * `clientRequestId` (ON CONFLICT DO NOTHING, then read): two concurrent retries leave one row.
   */
  async insertOrFind(input: NewAiRequest): Promise<{ row: AiRequestRow; created: boolean }> {
    const { count } = await this.prisma.aiRequest.createMany({
      data: input,
      skipDuplicates: true,
    });
    const row = await this.prisma.aiRequest.findUniqueOrThrow({
      where: {
        userId_clientRequestId: { userId: input.userId, clientRequestId: input.clientRequestId },
      },
      select: requestSelect,
    });
    return { row, created: count === 1 };
  }

  /**
   * The row's place among the QUEUED ones, in the order the queue runs them (priority, then age),
   * from 1; null once it is not QUEUED. A workspace with an own provider that is switched on has a line
   * of its own (UL-950), and its requests are in nobody else's.
   *
   * Raw, with the status written out: Prisma casts it from a text parameter, and then Postgres cannot
   * tell that the partial index `ai_requests_queued_idx` holds the rows (UL-848).
   */
  async queuePosition(row: AiRequestRow): Promise<number | null> {
    const { id, workspaceId, priority, createdAt } = row;
    const sameLine = row.workspace?.aiSettings?.enabled
      ? Prisma.sql`workspace_id = ${workspaceId}::uuid`
      : Prisma.sql`NOT EXISTS (
            SELECT 1 FROM workspace_ai_settings own
            WHERE own.workspace_id = ai_requests.workspace_id AND own.enabled)`;
    const [place] = await this.prisma.$queryRaw<{ queued: boolean; ahead: number }[]>`
      SELECT
        EXISTS (SELECT 1 FROM ai_requests WHERE id = ${id}::uuid AND status = 'QUEUED') AS queued,
        (SELECT count(*)::int FROM ai_requests
          WHERE status = 'QUEUED'
            AND (priority, created_at, id)
              < (${priority}::int, ${createdAt}::timestamptz, ${id}::uuid)
            AND ${sameLine}) AS ahead`;
    return place?.queued === true ? place.ahead + 1 : null;
  }

  /**
   * Requests stored (QUEUED) or started (RUNNING) before `before`, oldest first, after the row
   * `after`. Once a minute: the QUEUED ones come from their partial index, in which the status is
   * written out as above; no index serves the RUNNING ones.
   */
  listOpenBefore(
    status: 'QUEUED' | 'RUNNING',
    before: Date,
    take: number,
    after?: Pick<OpenAiRequest, 'id' | 'createdAt'>,
  ): Promise<OpenAiRequest[]> {
    if (status === 'QUEUED') {
      const next = after
        ? Prisma.sql`AND (created_at, id) > (${after.createdAt}::timestamptz, ${after.id}::uuid)`
        : Prisma.empty;
      return this.prisma.$queryRaw<OpenAiRequest[]>`
        SELECT id, user_id AS "userId", created_at AS "createdAt", started_at AS "startedAt"
        FROM ai_requests
        WHERE status = 'QUEUED' AND created_at < ${before}::timestamptz ${next}
        ORDER BY created_at, id
        LIMIT ${take}`;
    }
    return this.prisma.aiRequest.findMany({
      where: {
        status,
        startedAt: { lt: before },
        ...(after
          ? {
              OR: [
                { createdAt: { gt: after.createdAt } },
                { createdAt: after.createdAt, id: { gt: after.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take,
      select: openSelect,
    });
  }

  /**
   * QUEUED → RUNNING: the only way a generation starts, so a repeated job never starts a second.
   * `startedAt` then names the run for {@link isRunning}.
   */
  async claim(id: string, startedAt: Date): Promise<boolean> {
    return this.move(id, 'QUEUED', { status: 'RUNNING', startedAt });
  }

  /** Whether the request is still RUNNING in the run that claimed it at `startedAt`. */
  async isRunning(id: string, startedAt: Date): Promise<boolean> {
    return (
      (await this.prisma.aiRequest.count({ where: { id, status: 'RUNNING', startedAt } })) === 1
    );
  }

  /** RUNNING → QUEUED after a retryable failure, so the job's next attempt may claim it again. */
  async requeue(id: string, tokens: AiTokens): Promise<boolean> {
    return this.move(id, 'RUNNING', { status: 'QUEUED', ...this.spent(tokens) });
  }

  /**
   * RUNNING → QUEUED when the provider gate refused the call. `startedAt` goes back to what it was,
   * so a request that never reached the model still counts as waiting for its first start. `tokens`:
   * what the run spent before the refusal.
   */
  async putBack(id: string, startedAt: Date | null, tokens: AiTokens): Promise<boolean> {
    return this.move(id, 'RUNNING', { status: 'QUEUED', startedAt, ...this.spent(tokens) });
  }

  async finish(id: string, result: Prisma.InputJsonValue, tokens: AiTokens): Promise<boolean> {
    return this.move(id, 'RUNNING', {
      status: 'DONE',
      result,
      ...this.spent(tokens),
      finishedAt: new Date(),
    });
  }

  async fail(
    id: string,
    from: AiRequestStatus,
    errorCode: string,
    tokens?: AiTokens,
  ): Promise<boolean> {
    return this.move(id, from, {
      status: 'ERROR',
      errorCode,
      ...(tokens ? this.spent(tokens) : {}),
      finishedAt: new Date(),
    });
  }

  /**
   * QUEUED or RUNNING → CANCELLED in one statement, for the author only; the status it was
   * cancelled from. The row lock makes a concurrent move (a worker putting it back to QUEUED for a
   * retry) wait, and the status is read again after it, so the cancel is never lost in between.
   */
  async cancel(id: string, userId: string): Promise<'QUEUED' | 'RUNNING' | null> {
    const rows = await this.prisma.$queryRaw<{ status: 'QUEUED' | 'RUNNING' }[]>`
      WITH previous AS (
        SELECT id, status FROM ai_requests
        WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND status IN ('QUEUED', 'RUNNING')
        FOR UPDATE
      )
      UPDATE ai_requests SET status = 'CANCELLED', finished_at = now()
      FROM previous WHERE ai_requests.id = previous.id
      RETURNING previous.status::text AS status`;
    return rows[0]?.status ?? null;
  }

  /**
   * Ends the request with an error as the sweep saw it (UL-847): a run claimed since then has
   * another `startedAt`, and its row stays as it is.
   */
  async failSeen(
    { id, startedAt }: Pick<OpenAiRequest, 'id' | 'startedAt'>,
    from: 'QUEUED' | 'RUNNING',
    errorCode: string,
  ): Promise<boolean> {
    const { count } = await this.prisma.aiRequest.updateMany({
      where: { id, status: from, startedAt },
      data: { status: 'ERROR', errorCode, finishedAt: new Date() },
    });
    return count === 1;
  }

  /**
   * Tokens of a run whose request was ended by someone else, by a cancel or with an error: they
   * were spent anyway (the budget counts them, UL-386). Nothing else of the row changes.
   */
  async recordLateTokens(id: string, tokens: AiTokens): Promise<void> {
    await this.prisma.aiRequest.updateMany({
      where: { id, status: { in: ['CANCELLED', 'ERROR'] } },
      data: this.spent(tokens),
    });
  }

  private spent({ model, tokensIn, tokensOut }: AiTokens) {
    return {
      ...(model === null ? {} : { model }),
      tokensIn: { increment: tokensIn },
      tokensOut: { increment: tokensOut },
    };
  }

  private async move(
    id: string,
    from: AiRequestStatus,
    data: Prisma.AiRequestUpdateManyMutationInput,
  ): Promise<boolean> {
    const { count } = await this.prisma.aiRequest.updateMany({ where: { id, status: from }, data });
    return count === 1;
  }
}
