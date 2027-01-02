import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type {
  StandupParticipant,
  StandupQuestion,
  UpdateStandupConfigRequest,
} from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { ChannelType, Prisma, ProjectRole, WsRole } from '../../generated/prisma/client.js';
import { standupConfigChanges } from './standup-config-changes.js';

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
  | { status: 'channel_invalid' }
  /** The first save needs every field: these are missing. */
  | { status: 'incomplete'; missing: RequiredField[] }
  /** Somebody else has changed a part that is sent: nothing was written. */
  | { status: 'conflict'; config: StandupConfigRow };

const requiredFields = ['channelId', 'questions', 'localTime', 'days', 'tz', 'enabled'] as const;
type RequiredField = (typeof requiredFields)[number];
interface ChannelFacts {
  type: ChannelType;
  project_id: string | null;
  archived_at: Date | null;
}

/**
 * Question ids survive an edit only when the saved configuration already has them; any other id
 * is replaced, so a client cannot choose ids or reuse another project's. Answers of a past run
 * (UL-373) keep pointing at the ids they were given for.
 */
export function assignQuestionIds(
  questions: NonNullable<UpdateStandupConfigRequest['questions']>,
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
   * Creates the project's configuration, or changes what is sent of it. The caller's roles are read
   * again `FOR SHARE`, so a demotion that commits first is seen here and one that comes later waits
   * for the commit; share locks, as in a message send or a channel update, never wait on those
   * transactions, which lock the channel before the roles. The project row then serializes saves,
   * and the channel is locked for share, so it cannot be archived or moved between the check and the
   * write. What the request expects is compared under these locks, and only for a caller who may
   * change the settings (UL-1042).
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
      // there is nothing else to lock, and two first saves could race into the unique index.
      await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId}::uuid FOR UPDATE`;

      // Nobody else can change it meanwhile. Not locked yet: a day that is being opened locks the
      // channel first and the configuration second, and so does this save.
      const stored = await tx.standupConfig.findUnique({
        where: { projectId },
        select: configSelect,
      });
      const missing = requiredFields.filter((field) => input[field] === undefined);
      if (!stored && missing.length > 0) return { status: 'incomplete' as const, missing };

      // The day's thread must be readable by every project member: an active PUBLIC channel of
      // this very project (ADR-0002 §4). Also when it is not sent: a save asks for another one then.
      const mayHoldStandup = (channel: ChannelFacts | undefined) =>
        channel?.type === 'PUBLIC' &&
        channel.project_id === projectId &&
        channel.archived_at === null;
      const channelId = input.channelId ?? stored?.channelId;
      const [channel] = await tx.$queryRaw<ChannelFacts[]>`
        SELECT type, project_id, archived_at FROM channels
        WHERE id = ${channelId}::uuid
        FOR SHARE
      `;
      if (!mayHoldStandup(channel)) return { status: 'channel_invalid' as const };

      if (!stored) {
        const first = input as Required<typeof input>;
        const config = await tx.standupConfig.create({
          data: {
            projectId,
            channelId: first.channelId,
            questions: assignQuestionIds(first.questions, new Set()),
            localTime: first.localTime,
            days: [...first.days].sort((a, b) => a - b),
            tz: first.tz,
            enabled: first.enabled,
            updatedById: userId,
          },
          select: configSelect,
        });
        return { status: 'saved' as const, config };
      }
      const [storedChannel] = await tx.$queryRaw<ChannelFacts[]>`
        SELECT type, project_id, archived_at FROM channels WHERE id = ${stored.channelId}::uuid
      `;
      const changes = standupConfigChanges(stored, input, {
        replaceableChannel: !mayHoldStandup(storedChannel),
      });
      if (changes === 'conflict') return { status: 'conflict' as const, config: stored };
      const config = await tx.standupConfig.update({
        where: { projectId },
        data: {
          ...changes,
          questions:
            changes.questions &&
            assignQuestionIds(changes.questions, savedQuestionIds(stored.questions)),
          updatedById: userId,
        },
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
