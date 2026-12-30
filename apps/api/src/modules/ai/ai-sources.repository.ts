import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { indexedSources } from './index/ai-chunk.repository.js';

const threadMessageSelect = {
  id: true,
  body: true,
  forwardedBody: true,
  author: { select: { id: true, name: true } },
} as const;

const citedInProject = {
  id: true,
  projectId: true,
  title: true,
  project: { select: { key: true, workspace: { select: { slug: true } } } },
} as const;

export interface ThreadMessage {
  id: string;
  body: string;
  /** The text of a forwarded message, as everyone who reads the thread sees it. */
  forwardedBody: string | null;
  author: { id: string; name: string };
}

export interface ProjectMember {
  id: string;
  name: string;
}

/** A message after a reader's position: which one, never its text. */
export interface MissedMessage {
  id: string;
  seq: bigint;
  replyCount: number;
}

/**
 * What the assistant's handlers read (UL-409). Reads only: the assistant changes nothing in the
 * product, it hands the user a draft. The ids come from the stored request, whose scope the
 * pipeline has just checked, never from a model's answer.
 */
@Injectable()
export class AiSourcesRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The live root of a thread and its newest `take` live replies, newest first; null without a
   * live root.
   */
  async findThread(
    channelId: string,
    rootId: string,
    take: number,
  ): Promise<{ root: ThreadMessage; newestReplies: ThreadMessage[] } | null> {
    const root = await this.prisma.message.findFirst({
      where: { id: rootId, channelId, parentId: null, deletedAt: null },
      select: threadMessageSelect,
    });
    if (root === null) return null;
    const newestReplies = await this.prisma.message.findMany({
      where: { parentId: rootId, channelId, deletedAt: null },
      orderBy: { threadSeq: 'desc' },
      take,
      select: threadMessageSelect,
    });
    return { root, newestReplies };
  }

  /**
   * The people a task of the project may go to right now, by name: active users who hold both the
   * project and the workspace membership (the rule the task API checks an assignee by).
   */
  listProjectMembers(workspaceId: string, projectId: string): Promise<ProjectMember[]> {
    return this.prisma.user.findMany({
      where: {
        deactivatedAt: null,
        projectMemberships: { some: { projectId } },
        workspaceMemberships: { some: { workspaceId } },
      },
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  /** The language of the account, `en` or `ru`; null when it never chose one. */
  async findUserLocale(userId: string): Promise<string | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { locale: true },
    });
    return user?.locale ?? null;
  }

  /**
   * The messages of `ids` that may go to a model, in no order: live, in one of `channelIds` (what the
   * reader may read right now) and in a public or private channel of the workspace. One about a pull
   * request has its own rule (ADR-0011) and is left out. `forwardedBody` is null for a text that came
   * from elsewhere: the rule of the search index.
   */
  async findSourceMessages(
    workspaceId: string,
    channelIds: readonly string[],
    ids: readonly string[],
  ) {
    const rows = await this.prisma.message.findMany({
      where: {
        id: { in: [...ids] },
        channelId: { in: [...channelIds] },
        channel: { workspaceId, type: { in: ['PUBLIC', 'PRIVATE'] } },
        deletedAt: null,
        kind: { in: ['USER', 'STANDUP'] },
      },
      select: {
        id: true,
        channelId: true,
        bodyText: true,
        forwardedBody: true,
        forwardedChannelId: true,
        createdAt: true,
        author: { select: { name: true } },
        channel: { select: { name: true, projectId: true } },
      },
    });
    const open = await indexedSources(
      this.prisma,
      { id: workspaceId },
      rows.flatMap(({ forwardedChannelId }) => forwardedChannelId ?? []),
    );
    return rows.map(({ forwardedChannelId, forwardedBody, ...row }) => ({
      ...row,
      forwardedBody:
        forwardedChannelId !== null && open.has(forwardedChannelId) ? forwardedBody : null,
    }));
  }

  /**
   * The channel messages after `afterSeq` (UL-405): how many are not deleted, and the newest `take` of
   * those that may be a source, newest first. Thread replies have no place in the channel and do not
   * count. Ids only: `AiMessageSources.read` reads the texts, and access with them.
   */
  async findMissedMessages(
    channelId: string,
    afterSeq: bigint,
    take: number,
  ): Promise<{ total: number; newest: MissedMessage[] }> {
    const missed = { channelId, seq: { gt: afterSeq }, deletedAt: null };
    const [total, rows] = await Promise.all([
      this.prisma.message.count({ where: missed }),
      this.prisma.message.findMany({
        where: { ...missed, kind: { in: ['USER', 'STANDUP'] } },
        orderBy: { seq: 'desc' },
        take,
        select: { id: true, seq: true, replyCount: true },
      }),
    ]);
    return {
      total,
      newest: rows.flatMap(({ seq, ...row }) => (seq === null ? [] : [{ ...row, seq }])),
    };
  }

  /** Cited messages with what a link to them needs, tombstones included. */
  findCitedMessages(ids: string[]) {
    return this.prisma.message.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        channelId: true,
        parentId: true,
        deletedAt: true,
        kind: true,
        bodyText: true,
        forwardedFromId: true,
        forwardedBody: true,
        channel: { select: { workspace: { select: { slug: true } } } },
      },
    });
  }

  /** Cited tasks with what a link to them needs. */
  findCitedTasks(ids: string[]) {
    return this.prisma.task.findMany({
      where: { id: { in: ids } },
      select: { ...citedInProject, number: true },
    });
  }

  /** Cited decisions with what a link to them needs. */
  findCitedDecisions(ids: string[]) {
    return this.prisma.decision.findMany({ where: { id: { in: ids } }, select: citedInProject });
  }
}
