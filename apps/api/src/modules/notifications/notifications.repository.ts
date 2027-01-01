import { Injectable } from '@nestjs/common';
import type { ChannelType, Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** What `notify()` writes: one row of one user (UL-341). */
export interface NotificationInsert {
  userId: string;
  workspaceId: string;
  actorId: string | null;
  type: string;
  entityType: string;
  entityId: string;
  payload: Prisma.InputJsonValue;
  dedupeKey: string;
  groupKey: string | null;
}

export interface NotificationRow {
  id: string;
  type: string;
  entityType: string;
  entityId: string;
  payload: Prisma.JsonValue;
  groupKey: string | null;
  createdAt: Date;
  readAt: Date | null;
  actor: { id: string; name: string } | null;
}

/** A message a notification points at, with what the row needs to label and open it. */
export interface NotificationMessageRow {
  id: string;
  channelId: string;
  parentId: string | null;
  deletedAt: Date | null;
  channel: { type: ChannelType; name: string | null; workspace: { slug: string } };
}

/** A task a notification points at: what names and opens it, and what access is decided on. */
export interface NotificationTaskRow {
  id: string;
  number: number;
  title: string;
  projectId: string;
  project: { key: string; workspaceId: string; workspace: { slug: string } };
}

/** A pull request a notification points at; `projectRepoId` is what access is decided on. */
export interface NotificationPullRequestRow {
  id: string;
  number: number;
  title: string;
  url: string;
  projectRepoId: string;
  projectRepo: { fullName: string };
}

/**
 * What a `NotificationRow` is read with, in `list` and `findByDedupeKey` alike: one select, so
 * the two cannot drift apart.
 */
const NOTIFICATION_ROW_SELECT = {
  id: true,
  type: true,
  entityType: true,
  entityId: true,
  payload: true,
  groupKey: true,
  createdAt: true,
  readAt: true,
  actor: { select: { id: true, name: true } },
} as const;

/** The only place that talks to the database for the notification center (UL-341). */
@Injectable()
export class NotificationsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Inserts the row unless the user already has one with this `dedupeKey`: `INSERT … ON CONFLICT
   * DO NOTHING` on `UNIQUE(user_id, dedupe_key)`, one statement, so two workers racing on the same
   * event still leave one row. The id when this call wrote it, else null.
   *
   * `onCreated` runs for a written row only, in the same transaction: the caller's `client`, or one
   * of its own. So the row and what follows from it are stored together or not at all.
   */
  async insertUnlessDuplicate(
    row: NotificationInsert,
    onCreated: (tx: Prisma.TransactionClient, id: string) => Promise<unknown>,
    client?: Prisma.TransactionClient,
  ): Promise<string | null> {
    const insert = async (tx: Prisma.TransactionClient): Promise<string | null> => {
      const [created] = await tx.notification.createManyAndReturn({
        data: [row],
        skipDuplicates: true,
        select: { id: true },
      });
      if (created === undefined) return null;
      await onCreated(tx, created.id);
      return created.id;
    };
    return client === undefined ? this.prisma.$transaction(insert) : insert(client);
  }

  /**
   * One page of the user's own notifications, newest first: a keyset on the UUIDv7 id (served by
   * the `(user_id, id DESC)` index). The caller asks for one more row than it shows.
   */
  list(userId: string, take: number, beforeId?: string): Promise<NotificationRow[]> {
    return this.prisma.notification.findMany({
      where: { userId, ...(beforeId !== undefined && { id: { lt: beforeId } }) },
      orderBy: { id: 'desc' },
      take,
      select: NOTIFICATION_ROW_SELECT,
    });
  }

  /**
   * The one row of this user with this dedupe key, or null: how the worker reads back what it
   * committed, since `createMany` cannot return the row the database gave a UUIDv7 id (UL-342).
   * The key is unique per user, so `findUnique` can never hesitate between two rows.
   */
  findByDedupeKey(userId: string, dedupeKey: string): Promise<NotificationRow | null> {
    return this.prisma.notification.findUnique({
      where: { userId_dedupeKey: { userId, dedupeKey } },
      select: NOTIFICATION_ROW_SELECT,
    });
  }

  findMessages(ids: readonly string[]): Promise<NotificationMessageRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return this.prisma.message.findMany({
      where: { id: { in: [...ids] } },
      select: {
        id: true,
        channelId: true,
        parentId: true,
        deletedAt: true,
        channel: { select: { type: true, name: true, workspace: { select: { slug: true } } } },
      },
    });
  }

  /** The project of each standup day a `STANDUP_RUN` row points at. */
  findStandupRuns(ids: readonly string[]) {
    return this.prisma.standupRun.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, config: { select: { projectId: true } } },
    });
  }

  findTasks(ids: readonly string[]): Promise<NotificationTaskRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return this.prisma.task.findMany({
      where: { id: { in: [...ids] } },
      select: {
        id: true,
        number: true,
        title: true,
        projectId: true,
        project: {
          select: { key: true, workspaceId: true, workspace: { select: { slug: true } } },
        },
      },
    });
  }

  /** Not an access check: who sees `projectRepoId` is for `AccessService.canSeeRepo` to say. */
  findPullRequests(ids: readonly string[]): Promise<NotificationPullRequestRow[]> {
    return this.prisma.pullRequest.findMany({
      where: { id: { in: [...ids] } },
      select: {
        id: true,
        number: true,
        title: true,
        url: true,
        projectRepoId: true,
        projectRepo: { select: { fullName: true } },
      },
    });
  }

  /**
   * Who among `userIds` is still mentioned by the message now: an edit that dropped them, or a
   * delete, removed their `mentions` row before the worker got to the event.
   */
  async stillMentioned(messageId: string, userIds: readonly string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await this.prisma.mention.findMany({
      where: { messageId, userId: { in: [...userIds] } },
      select: { userId: true },
    });
    return new Set(rows.map(({ userId }) => userId));
  }

  countUnread(userId: string): Promise<number> {
    return this.prisma.notification.count({
      where: { userId, readAt: null },
    });
  }

  /**
   * Marks the caller's own notification read once. `updateMany` is the atomic ownership and state
   * check: a concurrent first read either waits for the row lock and finds `readAt` already set, or
   * writes it itself. `null` means no such notification of this user (the answer is 404, even for
   * somebody else's row); otherwise `changed` is true only in the request that wrote the mark.
   */
  async markRead(
    userId: string,
    id: string,
    readAt: Date,
  ): Promise<{ readAt: Date; changed: boolean } | null> {
    const { count } = await this.prisma.notification.updateMany({
      where: { id, userId, readAt: null },
      data: { readAt },
    });
    if (count === 1) return { readAt, changed: true };

    const row = await this.prisma.notification.findFirst({
      where: { id, userId },
      select: { readAt: true },
    });
    if (row?.readAt == null) return null;
    return { readAt: row.readAt, changed: false };
  }

  /**
   * Marks every unread notification created at or before `at` read at that same instant. The
   * creation cutoff is part of the write itself, so a notification created after the click is not
   * swallowed by the read-all (UL-343). Returns how many rows this call marked.
   */
  async markAllRead(userId: string, at: Date): Promise<number> {
    const { count } = await this.prisma.notification.updateMany({
      where: { userId, readAt: null, createdAt: { lte: at } },
      data: { readAt: at },
    });
    return count;
  }
}
