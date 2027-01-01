import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  type AiRequestErrorCode,
  type StandupSummarySections,
  StandupSummarySectionsSchema,
} from '@app/contracts';
import type { MessageSendFacts } from '../../core/access/access.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { AiTokens } from '../ai/ai-requests.repository.js';
import { type OwnProviderFacts, ownProviderSelect } from '../ai/ai-chat-gate.js';
import type { SummaryAnswer } from './standup-summary.prompt.js';

/** An answer the summary was made for; `n` is null when it did not fit into the prompt. */
const SummarySources = z.array(
  z.object({ messageId: z.uuid(), messageVersion: z.int(), n: z.int().positive().nullable() }),
);

export type SummarySource = z.infer<typeof SummarySources>[number];

/** Names one start of a day's summary: a job writes only while the row still has its token. */
export interface SummaryRun {
  runId: string;
  runToken: string;
}

const summarySelect = {
  runId: true,
  status: true,
  runToken: true,
  requestedById: true,
  requestedAt: true,
  startedAt: true,
  sections: true,
  sources: true,
  generatedAt: true,
  errorCode: true,
  tokensIn: true,
  tokensOut: true,
  run: {
    select: {
      localDate: true,
      threadRoot: { select: { channelId: true } },
      config: {
        select: {
          projectId: true,
          project: {
            select: {
              workspaceId: true,
              workspace: { select: { aiSettings: { select: ownProviderSelect } } },
            },
          },
        },
      },
    },
  },
} as const;

type SummaryRecord = Prisma.StandupSummaryGetPayload<{ select: typeof summarySelect }>;

export type StandupSummaryRow = Omit<SummaryRecord, 'sections' | 'sources'> & {
  sections: StandupSummarySections | null;
  sources: SummarySource[];
};

/** Why no summary was started; `pending` names the start that is still at work. */
export type StartRefusal = 'hidden' | 'archived' | 'forbidden' | 'no_answers';

export type StartSummaryResult =
  { status: 'started' } | { status: 'pending'; runToken: string } | { status: StartRefusal };

const answersOf = (runId: string) => ({ runId, message: { deletedAt: null } });

const pending = ({ runId, runToken }: SummaryRun) => ({
  runId,
  runToken,
  status: 'PENDING' as const,
});

const usageOf = ({ model, tokensIn, tokensOut }: AiTokens) => ({ model, tokensIn, tokensOut });

/**
 * Prisma access for the summary of a standup day (UL-407). It reads without a user: who may see what
 * it returns is decided by `StandupSummaryService`, or by the processor before a send.
 *
 * `start`, `store` and every change or deletion of a message lock the channel row first, so they
 * never run beside each other. Lock order: channel, user, memberships, then `standup_summaries`.
 */
@Injectable()
export class StandupSummaryRepository {
  constructor(private readonly prisma: PrismaService) {}

  async find(runId: string): Promise<StandupSummaryRow | null> {
    const row = await this.prisma.standupSummary.findUnique({
      where: { runId },
      select: summarySelect,
    });
    if (row === null) return null;
    // Stored text that cannot be read counts as none, so that a press can replace it. Both or none:
    // sections without their sources could not be checked against the answers.
    const sections = StandupSummarySectionsSchema.safeParse(row.sections);
    const sources = SummarySources.safeParse(row.sources);
    return sections.success && sources.success
      ? { ...row, sections: sections.data, sources: sources.data }
      : { ...row, sections: null, sources: [] };
  }

  /** The own AI provider of a workspace (UL-950), or null. */
  findOwnProvider(workspaceId: string): Promise<OwnProviderFacts | null> {
    return this.prisma.workspaceAiSettings.findUnique({
      where: { workspaceId },
      select: ownProviderSelect,
    });
  }

  /** The live answers of this day only, the first one first, with their text as it is now. */
  async listAnswers(runId: string): Promise<SummaryAnswer[]> {
    const rows = await this.prisma.standupAnswer.findMany({
      where: answersOf(runId),
      select: {
        messageId: true,
        user: { select: { name: true } },
        message: { select: { version: true, bodyText: true } },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(({ messageId, user, message }) => ({
      messageId,
      version: message.version,
      author: user.name,
      text: message.bodyText,
    }));
  }

  /** The versions of the live answers of a day, by the id of their message. */
  async answerVersions(
    runId: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<Map<string, number>> {
    const rows = await client.standupAnswer.findMany({
      where: answersOf(runId),
      select: { messageId: true, message: { select: { version: true } } },
    });
    return new Map(rows.map(({ messageId, message }) => [messageId, message.version]));
  }

  /**
   * Starts a summary, unless one asked for after `aliveSince` is still being made. `readFacts` locks
   * the channel row, so the second of two presses sees the first one's row. The old sections stay
   * until the new ones are stored.
   */
  start(
    input: SummaryRun & { userId: string; at: Date; aliveSince: Date },
    readFacts: (tx: Prisma.TransactionClient) => Promise<MessageSendFacts | null>,
    judge: (facts: MessageSendFacts) => StartRefusal | null,
  ): Promise<StartSummaryResult> {
    const { runId, runToken, userId, at, aliveSince } = input;
    return this.prisma.$transaction(async (tx): Promise<StartSummaryResult> => {
      const facts = await readFacts(tx);
      const refusal = facts === null ? 'hidden' : judge(facts);
      if (refusal !== null) return { status: refusal };
      const row = await tx.standupSummary.findUnique({
        where: { runId },
        select: { status: true, runToken: true, requestedAt: true },
      });
      if (row?.status === 'PENDING' && row.requestedAt > aliveSince) {
        return { status: 'pending', runToken: row.runToken };
      }
      if ((await tx.standupAnswer.count({ where: answersOf(runId) })) === 0) {
        return { status: 'no_answers' };
      }
      const start = {
        status: 'PENDING' as const,
        runToken,
        requestedById: userId,
        requestedAt: at,
        startedAt: null,
        errorCode: null,
        model: null,
        tokensIn: 0,
        tokensOut: 0,
      };
      await tx.standupSummary.upsert({
        where: { runId },
        create: { runId, ...start },
        update: start,
      });
      return { status: 'started' };
    });
  }

  /** Takes the start for one job. False: another job has it, or the row is not its own any more. */
  async claim(run: SummaryRun, at: Date): Promise<boolean> {
    const { count } = await this.prisma.standupSummary.updateMany({
      where: { ...pending(run), startedAt: null },
      data: { startedAt: at },
    });
    return count === 1;
  }

  /** Gives a claimed start back to wait for its next try, with what it has spent so far. */
  async putBack(run: SummaryRun, spent: AiTokens, startedAt: Date | null): Promise<boolean> {
    const { count } = await this.prisma.standupSummary.updateMany({
      where: { ...pending(run), startedAt },
      data: { startedAt: null, ...usageOf(spent) },
    });
    return count === 1;
  }

  /** Whether the start is still this job's. */
  async isRunning(run: SummaryRun, startedAt: Date): Promise<boolean> {
    return (await this.prisma.standupSummary.count({ where: { ...pending(run), startedAt } })) > 0;
  }

  /** `startedAt`: the claim the caller knows of. A start that another run has claimed is left to it. */
  async fail(
    run: SummaryRun,
    errorCode: AiRequestErrorCode,
    spent: AiTokens,
    startedAt: Date | null,
  ): Promise<boolean> {
    const { count } = await this.prisma.standupSummary.updateMany({
      where: {
        ...pending(run),
        OR: [{ startedAt: null }, ...(startedAt === null ? [] : [{ startedAt }])],
      },
      data: { status: 'ERROR', errorCode, startedAt: null, ...usageOf(spent) },
    });
    return count === 1;
  }

  /** Ends the starts asked for by `before` that no run has now; returns what each has spent. */
  endOverdue(
    before: Date,
    runId?: string,
  ): Promise<(SummaryRun & { tokensIn: number; tokensOut: number })[]> {
    return this.prisma.standupSummary.updateManyAndReturn({
      where: { runId, status: 'PENDING', startedAt: null, requestedAt: { lte: before } },
      data: { status: 'ERROR', errorCode: 'ai.generation_failed' },
      select: { runId: true, runToken: true, tokensIn: true, tokensOut: true },
    });
  }

  /** Removes a start that has no answers to work on: the day has no summary again. */
  async drop(run: SummaryRun): Promise<boolean> {
    const { count } = await this.prisma.standupSummary.deleteMany({ where: pending(run) });
    return count === 1;
  }

  /**
   * Stores the sections, if every answer they were written from is still as it was sent. Until this
   * commits the row does not name those answers, so `removeFromStandupSummaries` cannot find it: an
   * answer deleted or edited during the model call is seen here. The summary goes then, `changed`.
   * The share lock on the channel keeps the answers as they are until the commit.
   */
  store(
    run: SummaryRun,
    channelId: string,
    result: { sections: StandupSummarySections; sources: SummarySource[]; at: Date },
    spent: AiTokens,
  ): Promise<'stored' | 'changed' | 'lost'> {
    const used = result.sources.filter(({ n }) => n !== null);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM channels WHERE id = ${channelId}::uuid FOR SHARE`;
      if (!areUnchanged(used, await this.answerVersions(run.runId, tx))) {
        const { count } = await tx.standupSummary.deleteMany({ where: pending(run) });
        return count === 1 ? 'changed' : 'lost';
      }
      const { count } = await tx.standupSummary.updateMany({
        where: pending(run),
        data: {
          status: 'READY',
          startedAt: null,
          sections: result.sections,
          sources: result.sources,
          sourceMessageIds: used.map(({ messageId }) => messageId),
          generatedAt: result.at,
          ...usageOf(spent),
        },
      });
      return count === 1 ? 'stored' : 'lost';
    });
  }
}

/** Whether every source is a live answer with the text it had. */
export function areUnchanged(
  sources: readonly SummarySource[],
  versions: ReadonlyMap<string, number>,
): boolean {
  return sources.every(
    ({ messageId, messageVersion }) => versions.get(messageId) === messageVersion,
  );
}
