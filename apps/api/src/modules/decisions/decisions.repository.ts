import { Injectable } from '@nestjs/common';
import {
  type CreateDecisionRequest,
  DECISION_TASKS_MAX,
  type SupersedeDecisionRequest,
} from '@app/contracts';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import {
  type ColumnCategory,
  type DecisionStatus,
  Prisma,
  type ProjectRole,
  type WsRole,
} from '../../generated/prisma/client.js';

export interface DecisionRow {
  id: string;
  projectId: string;
  title: string;
  body: string;
  status: DecisionStatus;
  createdAt: Date;
  sourceMessageId: string | null;
  sourceThreadRootId: string | null;
  project: { key: string };
  author: { id: string; name: string };
  supersedes: { id: string; title: string } | null;
  supersedeReason: string | null;
  supersededBy: { id: string; title: string } | null;
  taskLinks: { task: { number: number; title: string; column: { category: ColumnCategory } } }[];
}

const decisionInclude = {
  project: { select: { key: true } },
  author: { select: { id: true, name: true } },
  // Prisma loads a relation for all rows at once, so a list costs two more queries, not two per row.
  supersedes: { select: { id: true, title: true } },
  supersededBy: { select: { id: true, title: true } },
  // Oldest link first, so that a new one is added at the end of the list and moves no other.
  taskLinks: {
    select: {
      task: { select: { number: true, title: true, column: { select: { category: true } } } },
    },
    orderBy: [{ createdAt: 'asc' }, { task: { number: 'asc' } }],
  },
} satisfies Prisma.DecisionInclude;

/** The write rule of AccessService, applied to the roles re-read under the row locks. */
type CanWrite = (workspaceRole: WsRole | null, projectRole: ProjectRole | null) => boolean;

type WriteRefusal = 'project_not_found' | 'forbidden';

export type CreateDecisionResult = DecisionRow | WriteRefusal | 'source_gone';

export type SupersedeDecisionResult =
  DecisionRow | WriteRefusal | 'decision_not_found' | 'already_superseded';

/**
 * Re-reads the author's membership facts under row locks, as for tasks, so a member removed
 * between the access check and the insert cannot write. `null` means the write may go on.
 */
async function refuseWrite(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  projectId: string,
  userId: string,
  canWrite: CanWrite,
): Promise<WriteRefusal | null> {
  const workspaceMembers = await tx.$queryRaw<{ role: WsRole }[]>`
    SELECT role FROM workspace_members
    WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId}::uuid
    FOR SHARE
  `;
  const workspaceRole = workspaceMembers[0]?.role;
  if (workspaceRole === undefined) return 'project_not_found';

  const projectMembers = await tx.$queryRaw<{ role: ProjectRole }[]>`
    SELECT pm.role FROM project_members pm
    JOIN users u ON u.id = pm.user_id
    WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${userId}::uuid
      AND u.deactivated_at IS NULL
    FOR SHARE OF pm, u
  `;
  if (!canWrite(workspaceRole, projectMembers[0]?.role ?? null)) return 'forbidden';
  return null;
}

export type TaskLinkResult =
  DecisionRow | WriteRefusal | 'decision_not_found' | 'task_not_found' | 'too_many_tasks';

/**
 * The gates of a change to the tasks of a decision, in the lock order of every decision write: the
 * author's memberships, then the decision row, here FOR NO KEY UPDATE so that two links cannot
 * both take the last free place. `null` means the change may go on.
 */
async function refuseTaskLink(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  projectId: string,
  decisionId: string,
  userId: string,
  canWrite: CanWrite,
): Promise<WriteRefusal | 'decision_not_found' | null> {
  const refusal = await refuseWrite(tx, workspaceId, projectId, userId, canWrite);
  if (refusal !== null) return refusal;
  const decisions = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM decisions
    WHERE id = ${decisionId}::uuid AND project_id = ${projectId}::uuid
    FOR NO KEY UPDATE
  `;
  return decisions.length === 0 ? 'decision_not_found' : null;
}

/** The unique index that lets a decision be replaced only once. */
const SUPERSEDES_INDEX = 'decisions_supersedes_id_key';

/**
 * Whether the insert broke exactly that index. The pg driver adapter names the index PostgreSQL
 * reported in `meta.driverAdapterError.cause`; any other unique violation is a fault, not a 409.
 */
function isAlreadyReplaced(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  const meta = error.meta as
    { driverAdapterError?: { cause?: { constraint?: { index?: string } } } } | undefined;
  return meta?.driverAdapterError?.cause?.constraint?.index === SUPERSEDES_INDEX;
}

/**
 * Prisma loads each relation with a query of its own. One snapshot for all of them, so that a
 * replacement committed in between cannot show a decision as ACCEPTED and replaced at once.
 * Only for the callback form of `$transaction`: Prisma sends an array of one query without any
 * transaction and drops the isolation level.
 */
const ONE_SNAPSHOT = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead };

/** Prisma access for project decisions (STACK §3.1). */
@Injectable()
export class DecisionsRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  findWorkspaceBySlug(slug: string) {
    return this.prisma.workspace.findUnique({ where: { slug }, select: { id: true } });
  }

  findProjectByKey(workspaceId: string, key: string) {
    return this.prisma.project.findUnique({
      where: { workspaceId_key: { workspaceId, key } },
      select: { id: true, key: true },
    });
  }

  /** The project's decision log, newest first; `id` (uuidv7) breaks a tie of one millisecond. */
  listByProject(projectId: string): Promise<DecisionRow[]> {
    return this.prisma.$transaction(
      (tx) =>
        tx.decision.findMany({
          where: { projectId },
          include: decisionInclude,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
      ONE_SNAPSHOT,
    );
  }

  /** One decision of the project, or null: an id of another project is not found here. */
  findById(projectId: string, id: string): Promise<DecisionRow | null> {
    return this.prisma.$transaction(
      (tx) => tx.decision.findFirst({ where: { id, projectId }, include: decisionInclude }),
      ONE_SNAPSHOT,
    );
  }

  /**
   * The decision this author saved under the client's key (UL-1037), whichever project it is in.
   * Never call it inside the transaction that failed on the key: Postgres has aborted that one.
   */
  findByClientRequestId(authorId: string, clientRequestId: string): Promise<DecisionRow | null> {
    return this.prisma.$transaction(
      (tx) =>
        tx.decision.findUnique({
          where: { authorId_clientRequestId: { authorId, clientRequestId } },
          include: decisionInclude,
        }),
      ONE_SNAPSHOT,
    );
  }

  /** The candidate source (a message, or the root of a thread) with the facts the create gate needs. */
  findMessageForSource(messageId: string) {
    return this.prisma.message.findUnique({
      where: { id: messageId },
      select: {
        id: true,
        channelId: true,
        parentId: true,
        deletedAt: true,
        channel: { select: { workspaceId: true, projectId: true } },
      },
    });
  }

  /** The source messages and thread roots of a page of decisions, in one query. */
  findSourceMessages(messageIds: string[]) {
    if (messageIds.length === 0) return Promise.resolve([]);
    return this.prisma.message.findMany({
      where: { id: { in: messageIds } },
      select: { id: true, channelId: true, deletedAt: true },
    });
  }

  /**
   * Saves a decision. The membership facts are re-read under row locks inside the transaction
   * (`refuseWrite`); the row of the source message or thread root is locked too, so a concurrent
   * delete either happens before (the save is refused) or after (the link survives as a tombstone,
   * like any later delete).
   *
   * Of two simultaneous requests with one `clientRequestId` the second waits at the unique index and,
   * once the first commits, rejects with its violation and stores nothing. The service then reads the
   * decision of the first (`findByClientRequestId`).
   */
  createDecision(
    workspaceId: string,
    projectId: string,
    { title, body, sourceMessageId, sourceThreadRootId, clientRequestId }: CreateDecisionRequest,
    userId: string,
    canWrite: CanWrite,
  ): Promise<CreateDecisionResult> {
    return this.prisma.$transaction(async (tx) => {
      const refusal = await refuseWrite(tx, workspaceId, projectId, userId, canWrite);
      if (refusal !== null) return refusal;

      const sources = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM messages
        WHERE id = ${sourceMessageId ?? sourceThreadRootId}::uuid AND deleted_at IS NULL
        FOR SHARE
      `;
      if (sources.length === 0) return 'source_gone';

      const decision = await tx.decision.create({
        data: {
          projectId,
          title,
          body,
          authorId: userId,
          sourceMessageId,
          sourceThreadRootId,
          clientRequestId,
        },
        include: decisionInclude,
      });
      // The AI search index (UL-392).
      await this.outbox.add(tx, 'ai.index.decision', { decisionId: decision.id });
      return decision;
    });
  }

  /**
   * Replaces a decision: inserts the new one and marks the old one SUPERSEDED, both or neither.
   * The old row is locked first, so of two simultaneous replacements the second waits, then reads
   * the status the first one wrote and is refused. The unique index on `supersedes_id` is the
   * second line: should the lock ever go, its violation is the same refusal and not a 500.
   */
  async supersedeDecision(
    workspaceId: string,
    projectId: string,
    decisionId: string,
    { title, body, reason }: SupersedeDecisionRequest,
    userId: string,
    canWrite: CanWrite,
  ): Promise<SupersedeDecisionResult> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const refusal = await refuseWrite(tx, workspaceId, projectId, userId, canWrite);
        if (refusal !== null) return refusal;

        const replaced = await tx.$queryRaw<{ status: DecisionStatus }[]>`
          SELECT status FROM decisions
          WHERE id = ${decisionId}::uuid AND project_id = ${projectId}::uuid
          FOR UPDATE
        `;
        if (replaced[0] === undefined) return 'decision_not_found';
        if (replaced[0].status !== 'ACCEPTED') return 'already_superseded';

        // No source: it comes from a decision, and the chain leads back to the discussion.
        const decision = await tx.decision.create({
          data: {
            projectId,
            title,
            body,
            authorId: userId,
            supersedesId: decisionId,
            supersedeReason: reason,
          },
          include: decisionInclude,
        });
        await tx.decision.update({ where: { id: decisionId }, data: { status: 'SUPERSEDED' } });
        // Both chunks: the old one says its status (UL-392).
        await this.outbox.add(tx, 'ai.index.decision', { decisionId: decision.id });
        // As the database writes it: the id of the URL may be in upper case.
        await this.outbox.add(tx, 'ai.index.decision', { decisionId: decisionId.toLowerCase() });
        return decision;
      });
    } catch (error) {
      if (isAlreadyReplaced(error)) return 'already_superseded';
      throw error;
    }
  }

  /** The decisions linked to a task of the project, newest first (UL-380). */
  listByTask(projectId: string, number: number) {
    return this.prisma.decision.findMany({
      where: { projectId, taskLinks: { some: { task: { projectId, number } } } },
      select: { id: true, title: true, status: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  }

  findTaskByNumber(projectId: string, number: number) {
    return this.prisma.task.findUnique({
      where: { projectId_number: { projectId, number } },
      select: { id: true },
    });
  }

  /**
   * Links a task of the project to a decision of the same project (UL-380). Linking a linked task
   * again changes nothing, also when the decision is full. The index of the decision (UL-392) holds
   * no tasks, so nothing goes to the outbox.
   */
  linkTask(
    workspaceId: string,
    projectId: string,
    decisionId: string,
    number: number,
    userId: string,
    canWrite: CanWrite,
  ): Promise<TaskLinkResult> {
    return this.prisma.$transaction(async (tx) => {
      const refusal = await refuseTaskLink(
        tx,
        workspaceId,
        projectId,
        decisionId,
        userId,
        canWrite,
      );
      if (refusal !== null) return refusal;
      const task = await tx.task.findUnique({
        where: { projectId_number: { projectId, number } },
        select: { id: true },
      });
      if (task === null) return 'task_not_found';

      const pair = { decisionId, taskId: task.id };
      const linked = await tx.decisionTask.findUnique({
        where: { decisionId_taskId: pair },
        select: { taskId: true },
      });
      if (linked === null) {
        const count = await tx.decisionTask.count({ where: { decisionId } });
        if (count >= DECISION_TASKS_MAX) return 'too_many_tasks';
        // A task deleted meanwhile would fail the foreign key; tasks have no delete today.
        // Stamped here, under the decision's lock, and after every link it has: the start of this
        // transaction may be older than a link stored meanwhile, and that one stays first.
        await tx.$executeRaw`
          INSERT INTO decision_tasks (decision_id, task_id, created_by_id, created_at)
          SELECT ${decisionId}::uuid, ${task.id}::uuid, ${userId}::uuid,
                 GREATEST(clock_timestamp(), max(created_at) + interval '1 millisecond')
          FROM decision_tasks WHERE decision_id = ${decisionId}::uuid
          ON CONFLICT (decision_id, task_id) DO NOTHING`;
      }
      return tx.decision.findUniqueOrThrow({
        where: { id: decisionId },
        include: decisionInclude,
      });
    });
  }

  /** Takes the link away; a task that is not linked, or does not exist, is already unlinked. */
  unlinkTask(
    workspaceId: string,
    projectId: string,
    decisionId: string,
    number: number,
    userId: string,
    canWrite: CanWrite,
  ): Promise<TaskLinkResult> {
    return this.prisma.$transaction(async (tx) => {
      const refusal = await refuseTaskLink(
        tx,
        workspaceId,
        projectId,
        decisionId,
        userId,
        canWrite,
      );
      if (refusal !== null) return refusal;
      const task = await tx.task.findUnique({
        where: { projectId_number: { projectId, number } },
        select: { id: true },
      });
      if (task === null) return 'task_not_found';
      await tx.decisionTask.deleteMany({ where: { decisionId, taskId: task.id } });
      return tx.decision.findUniqueOrThrow({
        where: { id: decisionId },
        include: decisionInclude,
      });
    });
  }
}
