import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type {
  StandupParticipant,
  StandupQuestion,
  UpdateStandupConfigRequest,
} from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { ChannelType, Prisma, ProjectRole, WsRole } from '../../generated/prisma/client.js';

const configSelect = {
  id: true,
  channelId: true,
  questions: true,
  localTime: true,
  days: true,
  tz: true,
  enabled: true,
  updatedAt: true,
} as const;

export type StandupConfigRow = Prisma.StandupConfigGetPayload<{ select: typeof configSelect }>;

const runSelect = {
  id: true,
  localDate: true,
  questions: true,
  threadRootId: true,
  createdAt: true,
  threadRoot: { select: { channelId: true, channel: { select: { archivedAt: true } } } },
} as const;

export type StandupRunRow = Prisma.StandupRunGetPayload<{ select: typeof runSelect }>;

export type SaveStandupConfigResult =
  | { status: 'saved'; config: StandupConfigRow }
  | { status: 'not_found' }
  | { status: 'forbidden' }
  | { status: 'channel_invalid' };

/**
 * Question ids survive an edit only when the saved configuration already has them; any other id
 * is replaced, so a client cannot choose ids or reuse another project's. Answers of a past run
 * (UL-373) keep pointing at the ids they were given for.
 */
export function assignQuestionIds(
  questions: UpdateStandupConfigRequest['questions'],
  savedIds: ReadonlySet<string>,
): StandupQuestion[] {
  const used = new Set<string>();
  return questions.map(({ id, text }) => {
    const keep = id !== undefined && savedIds.has(id) && !used.has(id);
    const questionId = keep ? id : randomUUID();
    used.add(questionId);
    return { id: questionId, text };
  });
}

function savedQuestionIds(questions: Prisma.JsonValue | undefined): Set<string> {
  if (!Array.isArray(questions)) return new Set();
  return new Set(
    questions.flatMap((question) =>
      question !== null &&
      typeof question === 'object' &&
      !Array.isArray(question) &&
      typeof question.id === 'string'
        ? [question.id]
        : [],
    ),
  );
}

/** Prisma access for standup settings (STACK §3.1). */
@Injectable()
export class StandupsRepository {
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

  /**
   * The project's active PUBLIC channels and the configured channel, by name. The configured one
   * comes whatever it is, with what its access check needs: the caller decides who may know it.
   */
  listChannels(projectId: string, configuredId: string | null) {
    return this.prisma.channel.findMany({
      where: {
        OR: [
          { projectId, type: 'PUBLIC', archivedAt: null },
          ...(configuredId === null ? [] : [{ id: configuredId }]),
        ],
      },
      select: {
        id: true,
        name: true,
        type: true,
        workspaceId: true,
        projectId: true,
        archivedAt: true,
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  findConfig(projectId: string): Promise<StandupConfigRow | null> {
    return this.prisma.standupConfig.findUnique({ where: { projectId }, select: configSelect });
  }

  /**
   * Creates or replaces the project's configuration. The caller's roles are read again `FOR SHARE`,
   * so a demotion that commits first is seen here and one that comes later waits for the commit;
   * share locks, as in a message send or a channel update, never wait on those transactions, which
   * lock the channel before the roles. The project row then serializes saves, and the channel is
   * locked for share, so it cannot be archived or moved between the check and the write.
   */
  saveConfig(
    workspaceId: string,
    projectId: string,
    userId: string,
    input: UpdateStandupConfigRequest,
    canManage: (workspaceRole: WsRole, projectRole: ProjectRole | null) => boolean,
  ): Promise<SaveStandupConfigResult> {
    return this.prisma.$transaction(async (tx) => {
      const [workspaceMember] = await tx.$queryRaw<{ role: WsRole }[]>`
        SELECT role FROM workspace_members
        WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId}::uuid
        FOR SHARE
      `;
      if (!workspaceMember) return { status: 'not_found' as const };
      const [projectMember] = await tx.$queryRaw<{ role: ProjectRole }[]>`
        SELECT role FROM project_members
        WHERE project_id = ${projectId}::uuid AND user_id = ${userId}::uuid
        FOR SHARE
      `;
      const projectRole = projectMember?.role ?? null;
      if (!canManage(workspaceMember.role, projectRole)) {
        // Somebody outside the project does not learn that it exists (ADR-0002 §0).
        return { status: projectRole ? ('forbidden' as const) : ('not_found' as const) };
      }

      // Serializes saves of this project, the first one included: with no configuration row yet
      // the `FOR UPDATE` on standup_configs below would lock nothing, and two first saves could
      // race into the unique index.
      await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId}::uuid FOR UPDATE`;

      const [channel] = await tx.$queryRaw<
        { type: ChannelType; project_id: string | null; archived_at: Date | null }[]
      >`
        SELECT type, project_id, archived_at FROM channels
        WHERE id = ${input.channelId}::uuid
        FOR SHARE
      `;
      // The day's thread must be readable by every project member: an active PUBLIC channel of
      // this very project (ADR-0002 §4).
      if (
        channel?.type !== 'PUBLIC' ||
        channel.project_id !== projectId ||
        channel.archived_at !== null
      ) {
        return { status: 'channel_invalid' as const };
      }

      const [saved] = await tx.$queryRaw<{ questions: Prisma.JsonValue }[]>`
        SELECT questions FROM standup_configs WHERE project_id = ${projectId}::uuid FOR UPDATE
      `;
      const questions = assignQuestionIds(input.questions, savedQuestionIds(saved?.questions));
      const data = {
        channelId: input.channelId,
        questions,
        localTime: input.localTime,
        days: [...input.days].sort((a, b) => a - b),
        tz: input.tz,
        enabled: input.enabled,
        updatedById: userId,
      };
      const config = await tx.standupConfig.upsert({
        where: { projectId },
        create: { projectId, ...data },
        update: data,
        select: configSelect,
      });
      return { status: 'saved' as const, config };
    });
  }

  /**
   * The project's standup days strictly before `before` (all when absent), newest first (UL-375).
   * One configuration per project and the unique `(config_id, local_date)` make `localDate` a
   * total order, so it is the page cursor.
   */
  listRuns(projectId: string, before: string | undefined, take: number): Promise<StandupRunRow[]> {
    return this.prisma.standupRun.findMany({
      where: {
        config: { projectId },
        ...(before === undefined ? {} : { localDate: { lt: before } }),
      },
      orderBy: { localDate: 'desc' },
      take,
      select: runSelect,
    });
  }

  findRun(projectId: string, localDate: string): Promise<StandupRunRow | null> {
    return this.prisma.standupRun.findFirst({
      where: { config: { projectId }, localDate },
      select: runSelect,
    });
  }

  /** Replies under each thread root, deleted ones left out; a root without replies is absent. */
  async countReplies(rootIds: readonly string[]): Promise<Map<string, number>> {
    if (rootIds.length === 0) return new Map();
    const groups = await this.prisma.message.groupBy({
      by: ['parentId'],
      where: { parentId: { in: [...rootIds] }, deletedAt: null },
      _count: { _all: true },
    });
    return new Map(
      groups.flatMap(({ parentId, _count }) =>
        parentId === null ? [] : [[parentId, _count._all] as const],
      ),
    );
  }

  /** Who answered the day, first answer first; an answer whose message is deleted is none. */
  async listAnswered(runId: string): Promise<StandupParticipant[]> {
    const rows = await this.prisma.standupAnswer.findMany({
      where: { runId, message: { deletedAt: null } },
      select: { user: { select: { id: true, name: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(({ user }) => user);
  }

  /** The project's members a standup day waits for, by name: the ones its reminder goes to. */
  async listExpected(projectId: string, workspaceId: string): Promise<StandupParticipant[]> {
    const rows = await this.prisma.projectMember.findMany({
      where: {
        projectId,
        user: { deactivatedAt: null, workspaceMemberships: { some: { workspaceId } } },
      },
      select: { user: { select: { id: true, name: true } } },
      orderBy: [{ user: { name: 'asc' } }, { userId: 'asc' }],
    });
    return rows.map(({ user }) => user);
  }
}
