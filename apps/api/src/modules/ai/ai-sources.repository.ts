import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { MessageKind } from '../../generated/prisma/client.js';
import { messagePlainText } from '../messages/message-plain-text.js';
import { indexedSources } from './index/ai-chunk.repository.js';

/** The kinds of messages that may go to a model: one about a pull request has its own rule (ADR-0011). */
const SENT_KINDS: MessageKind[] = ['USER', 'STANDUP'];

const threadMessageSelect = {
  id: true,
  body: true,
  forwardedBody: true,
  forwardedChannelId: true,
  author: { select: { id: true, name: true } },
} as const;

const citedInProject = {
  id: true,
  projectId: true,
  title: true,
  project: { select: { key: true, workspace: { select: { slug: true } } } },
} as const;

/** Reads of replies for one prompt; only replies with nothing to send make more than one. */
const THREAD_MAX_PAGES = 10;

export interface ThreadMessage {
  id: string;
  body: string;
  /** The text of a forwarded message; null by the rule of `findSourceMessages`. */
  forwardedBody: string | null;
  author: { id: string; name: string };
}

type ThreadRow = ThreadMessage & { forwardedChannelId: string | null };

export interface ProjectMember {
  id: string;
  name: string;
}

/** A message after a reader's position: which one, never its text. */
export interface MissedMessage {
  id: string;
  seq: bigint;
  replyCount: number;
  /** Written by the reader: context for a summary, never missed. */
  own: boolean;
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
   * live root. The same rule for deleted, forwarded, pull request and empty texts as in
   * `AiMessageSources`: a root that may not be sent comes as null, its replies do not. `cut`: older
   * replies were not read at all, as too many of the newer ones had nothing to send.
   */
  async findThread(
    channelId: string,
    rootId: string,
    take: number,
  ): Promise<{
    root: ThreadMessage | null;
    newestReplies: ThreadMessage[];
    cut: boolean;
  } | null> {
    const root = await this.prisma.message.findFirst({
      where: { id: rootId, channelId, parentId: null, deletedAt: null },
      select: { ...threadMessageSelect, kind: true },
    });
    if (root === null) return null;
    const { kind, ...first } = root;
    const [sentRoot = null] = SENT_KINDS.includes(kind)
      ? await this.sendable(channelId, [first])
      : [];
    const newestReplies: ThreadMessage[] = [];
    let before: number | undefined;
    // Stays true when the pages run out before the replies or the room do.
    let cut = true;
    // Once, unless messages without a text are among the newest: those take no place.
    for (let page = 0; page < THREAD_MAX_PAGES; page += 1) {
      const rows = await this.prisma.message.findMany({
        where: {
          parentId: rootId,
          channelId,
          deletedAt: null,
          kind: { in: SENT_KINDS },
          threadSeq: { lt: before },
        },
        orderBy: { threadSeq: 'desc' },
        take,
        select: { ...threadMessageSelect, threadSeq: true },
      });
      newestReplies.push(...(await this.sendable(channelId, rows)));
      before = rows.at(-1)?.threadSeq ?? undefined;
      if (rows.length < take || newestReplies.length >= take || before === undefined) {
        cut = false;
        break;
      }
    }
    return { root: sentRoot, newestReplies: newestReplies.slice(0, take), cut };
  }

  /** The messages with what may be sent of them, without those that have no text left then. */
  private async sendable(channelId: string, rows: readonly ThreadRow[]): Promise<ThreadMessage[]> {
    const open = await indexedSources(
      this.prisma,
      { channels: { some: { id: channelId } } },
      rows.flatMap(({ forwardedChannelId }) => forwardedChannelId ?? []),
    );
    return rows
      .map(({ id, body, author, forwardedBody, forwardedChannelId }) => ({
        ...{ id, body, author },
        forwardedBody:
          forwardedChannelId !== null && open.has(forwardedChannelId) ? forwardedBody : null,
      }))
      .filter(({ body, forwardedBody }) =>
        [body, forwardedBody ?? ''].some((text) => messagePlainText(text).trim() !== ''),
      );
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
        kind: { in: SENT_KINDS },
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
   * The tasks of `ids` that are in one of `projectIds`, the projects whose content the reader may read
   * right now, in no order (UL-391). Live rows: the column, title and texts as they are now.
   */
  findSourceTasks(workspaceId: string, projectIds: readonly string[], ids: readonly string[]) {
    return this.prisma.task.findMany({
      where: {
        id: { in: [...ids] },
        projectId: { in: [...projectIds] },
        project: { workspaceId },
      },
      select: {
        id: true,
        number: true,
        title: true,
        description: true,
        blockedReason: true,
        projectId: true,
        project: { select: { key: true } },
        column: { select: { name: true } },
      },
    });
  }

  /**
   * The decisions of `ids` that are in one of `projectIds`, the projects whose content the reader may
   * read right now, in no order (UL-392). Live rows: the status as it is now.
   */
  findSourceDecisions(workspaceId: string, projectIds: readonly string[], ids: readonly string[]) {
    return this.prisma.decision.findMany({
      where: {
        id: { in: [...ids] },
        projectId: { in: [...projectIds] },
        project: { workspaceId },
      },
      select: {
        id: true,
        title: true,
        body: true,
        status: true,
        supersedeReason: true,
        createdAt: true,
        projectId: true,
      },
    });
  }

  /**
   * What `userId` missed in a channel after `afterSeq` (UL-405). `total` counts the messages of other
   * people, of every kind, as the unread badge does (`isOwnForUnread`: one about a pull request is
   * nobody's own, whoever signs it, UL-1044), but not the deleted ones: the badge counts positions,
   * where a deleted message keeps its own. Thread replies have none.
   *
   * `messages`: at most `take` that may be a source, the newest missed ones first and then, in the room
   * that is left, the reader's own newest. With nothing missed the own ones are not looked for. Ids
   * only: `AiMessageSources.read` reads the texts, and access with them.
   */
  async findMissedMessages(
    userId: string,
    channelId: string,
    afterSeq: bigint,
    take: number,
  ): Promise<{ total: number; messages: MissedMessage[] }> {
    const after = { channelId, seq: { gt: afterSeq }, deletedAt: null };
    const others = { ...after, authorId: { not: userId } };
    const missed = {
      ...after,
      OR: [{ authorId: { not: userId } }, { kind: 'GITHUB' as const }],
    };
    const newest = async (
      where: typeof others | (typeof after & { authorId: string }),
      n: number,
    ) => {
      const rows = await this.prisma.message.findMany({
        where: { ...where, kind: { in: SENT_KINDS } },
        orderBy: { seq: 'desc' },
        take: n,
        select: { id: true, seq: true, replyCount: true },
      });
      const own = where.authorId === userId;
      return rows.flatMap(({ seq, ...row }) => (seq === null ? [] : [{ ...row, seq, own }]));
    };
    const [total, sources] = await Promise.all([
      this.prisma.message.count({ where: missed }),
      newest(others, take),
    ]);
    const room = sources.length === 0 ? 0 : take - sources.length;
    const own = room > 0 ? await newest({ ...after, authorId: userId }, room) : [];
    return { total, messages: [...sources, ...own] };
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
