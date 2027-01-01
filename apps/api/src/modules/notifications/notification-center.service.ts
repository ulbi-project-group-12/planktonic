import { Injectable } from '@nestjs/common';
import {
  NOTIFICATION_READ_EVENT,
  type ListNotificationsQuery,
  type ListNotificationsResponse,
  type NotificationItem,
  type NotificationMessage,
  type NotificationPullRequest,
  type NotificationReadAllResponse,
  type NotificationReadResponse,
  type NotificationTask,
  type NotificationUnreadCountResponse,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import {
  type NotificationMessageRow,
  type NotificationPullRequestRow,
  type NotificationRow,
  type NotificationTaskRow,
  NotificationsRepository,
} from './notifications.repository.js';

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toMessage(row: NotificationMessageRow): NotificationMessage {
  return {
    id: row.id,
    channelId: row.channelId,
    parentId: row.parentId,
    deleted: row.deletedAt !== null,
    channel: {
      type: row.channel.type,
      name: row.channel.name,
      workspaceSlug: row.channel.workspace.slug,
    },
  };
}

function toTask({ id, number, title, project }: NotificationTaskRow): NotificationTask {
  return {
    id,
    key: `${project.key}-${String(number)}`,
    title,
    projectKey: project.key,
    workspaceSlug: project.workspace.slug,
  };
}

function toPullRequest(row: NotificationPullRequestRow): NotificationPullRequest {
  const { id, number, title, url, projectRepo } = row;
  return { id, number, title, repository: projectRepo.fullName, url };
}

/** The distinct ids the rows of one entity type point at. */
function entityIds(rows: readonly NotificationRow[], entityType: string): string[] {
  return [
    ...new Set(rows.filter((row) => row.entityType === entityType).map((row) => row.entityId)),
  ];
}

/**
 * The reading side of the notification center (UL-341): the caller's own notifications only,
 * newest first. Access is checked when the list is read (ADR-0002 §4): a `MESSAGE` row from a
 * channel the caller can no longer read keeps its place, but its `message` is `null`, and it names
 * neither the channel, the message nor its people (UL-884). A `TASK` row works the same with `task`
 * (UL-345), except that it keeps the id of the task. A `STANDUP_RUN` row of a project the caller
 * can no longer read, by the rule of the standup page (`project.read`), is emptied like a message
 * row (UL-1068): its `entityId` is the standup day, its `payload` names the project. So is a
 * `PULL_REQUEST` row of a repository the caller does not see now (`canSeeRepo`, UL-346).
 */
@Injectable()
export class NotificationCenterService {
  constructor(
    private readonly repository: NotificationsRepository,
    private readonly access: AccessService,
    private readonly realtime: RealtimePublisher,
  ) {}

  async list(userId: string, query: ListNotificationsQuery): Promise<ListNotificationsResponse> {
    const rows = await this.repository.list(userId, query.limit + 1, query.cursor?.toLowerCase());
    const page = rows.slice(0, query.limit);
    const items = await this.itemsForRows(userId, page);
    const last = items.at(-1);
    return { items, nextCursor: rows.length > query.limit && last ? last.id : null };
  }

  /**
   * The items of rows `userId` owns, by exactly the rules of the center's list: the access check
   * included (UL-342). The realtime event of a new notification is built here, so a client cannot
   * learn from a socket what `GET /notifications` would never show it.
   */
  async itemsForRows(
    userId: string,
    rows: readonly NotificationRow[],
  ): Promise<NotificationItem[]> {
    const [messages, tasks, runs, pullRequests] = await Promise.all([
      this.readableMessages(userId, rows),
      this.readableTasks(userId, rows),
      this.readableStandupRuns(userId, rows),
      this.visiblePullRequests(userId, rows),
    ]);
    return rows.map((row): NotificationItem =>
      this.toItem(row, messages, tasks, runs, pullRequests),
    );
  }

  private toItem(
    row: NotificationRow,
    messages: Map<string, NotificationMessage>,
    tasks: Map<string, NotificationTask>,
    runs: ReadonlySet<string>,
    pullRequests: Map<string, NotificationPullRequest>,
  ): NotificationItem {
    const message = row.entityType === 'MESSAGE' ? (messages.get(row.entityId) ?? null) : null;
    const task = row.entityType === 'TASK' ? (tasks.get(row.entityId) ?? null) : null;
    const pullRequest =
      row.entityType === 'PULL_REQUEST' ? (pullRequests.get(row.entityId) ?? null) : null;
    // Who wrote or gave a task, how many replies there are, a deadline: all of it is activity of the
    // channel or the project. The group key of a digest names its thread.
    // Nothing is left that would name the source: not even its id, which a task row keeps.
    const unnamed =
      (row.entityType === 'MESSAGE' && message === null) ||
      (row.entityType === 'PULL_REQUEST' && pullRequest === null) ||
      (row.entityType === 'STANDUP_RUN' && !runs.has(row.entityId));
    const isHidden = unnamed || (row.entityType === 'TASK' && task === null);
    return {
      id: row.id,
      type: row.type,
      entityType: row.entityType,
      entityId: unnamed ? '' : row.entityId,
      payload: isHidden ? {} : asObject(row.payload),
      groupKey: unnamed ? null : row.groupKey,
      createdAt: row.createdAt.toISOString(),
      readAt: row.readAt?.toISOString() ?? null,
      actor: isHidden ? null : row.actor,
      message,
      task,
      pullRequest,
    };
  }

  /** The page's messages whose channel the caller may read now, by id. */
  private async readableMessages(
    userId: string,
    rows: readonly NotificationRow[],
  ): Promise<Map<string, NotificationMessage>> {
    const ids = entityIds(rows, 'MESSAGE');
    if (ids.length === 0) return new Map();
    const [found, readable] = await Promise.all([
      this.repository.findMessages(ids),
      this.access.listAllReadableChannelIds({ id: userId }),
    ]);
    const channels = new Set(readable);
    return new Map(
      found.filter((row) => channels.has(row.channelId)).map((row) => [row.id, toMessage(row)]),
    );
  }

  /** The page's tasks the caller may read now, by id: one query, one check per project. */
  private async readableTasks(
    userId: string,
    rows: readonly NotificationRow[],
  ): Promise<Map<string, NotificationTask>> {
    const ids = entityIds(rows, 'TASK');
    if (ids.length === 0) return new Map();
    const found = await this.repository.findTasks(ids);
    const workspaces = new Map(found.map((row) => [row.projectId, row.project.workspaceId]));
    const readable = new Set<string>();
    await Promise.all(
      [...workspaces].map(async ([projectId, workspaceId]) => {
        const scope = { workspaceId, projectId };
        if (await this.access.can({ id: userId }, 'project.task.read', scope)) {
          readable.add(projectId);
        }
      }),
    );
    return new Map(
      found.filter((row) => readable.has(row.projectId)).map((row) => [row.id, toTask(row)]),
    );
  }

  /** The page's standup days whose project the caller may read now. */
  private async readableStandupRuns(
    userId: string,
    rows: readonly NotificationRow[],
  ): Promise<Set<string>> {
    const ids = entityIds(rows, 'STANDUP_RUN');
    if (ids.length === 0) return new Set();
    const found = await this.repository.findStandupRuns(ids);
    const projects = [...new Set(found.map((run) => run.config.projectId))];
    const readable = new Set(await this.access.listReadableProjectIds({ id: userId }, projects));
    return new Set(found.filter((run) => readable.has(run.config.projectId)).map((run) => run.id));
  }

  /** The page's pull requests whose repository the caller sees now, by id: one check for each. */
  private async visiblePullRequests(
    userId: string,
    rows: readonly NotificationRow[],
  ): Promise<Map<string, NotificationPullRequest>> {
    const ids = entityIds(rows, 'PULL_REQUEST');
    if (ids.length === 0) return new Map();
    const found = await this.repository.findPullRequests(ids);
    const visible = new Set<string>();
    await Promise.all(
      [...new Set(found.map((row) => row.projectRepoId))].map(async (projectRepoId) => {
        if (await this.access.canSeeRepo({ id: userId }, projectRepoId)) visible.add(projectRepoId);
      }),
    );
    return new Map(
      found
        .filter((row) => visible.has(row.projectRepoId))
        .map((row) => [row.id, toPullRequest(row)]),
    );
  }

  async unreadCount(userId: string): Promise<NotificationUnreadCountResponse> {
    return { unreadCount: await this.repository.countUnread(userId) };
  }

  /**
   * Marks one of the caller's own notifications read (UL-343). There is no separate access check:
   * the repository's atomic write is scoped by user id, so a notification the caller does not own
   * is indistinguishable from one that does not exist and answers 404. A repeat keeps the first
   * `readAt`; only the request that actually wrote it announces `notification:read`.
   */
  async markRead(userId: string, id: string): Promise<NotificationReadResponse> {
    const marked = await this.repository.markRead(userId, id, new Date());
    if (marked === null) throw apiError(404, 'notification.not_found');
    const response = { id, readAt: marked.readAt.toISOString() };
    if (marked.changed) this.realtime.publish(userRoom(userId), NOTIFICATION_READ_EVENT, response);
    return response;
  }

  /**
   * Reads every notification that exists at the click — exactly those created at or before
   * `upTo` (UL-343). One statement is the whole commit; when it is over, the event goes out with
   * the cutoff a notification created after the click can be compared with. Concurrent or repeated
   * read-alls are safe: the database counts only rows each call actually marked, and a call that
   * marked none announces nothing.
   */
  async markAllRead(userId: string): Promise<NotificationReadAllResponse> {
    const upTo = new Date();
    const readCount = await this.repository.markAllRead(userId, upTo);
    const response = { upTo: upTo.toISOString(), readCount };
    if (readCount > 0) {
      this.realtime.publish(userRoom(userId), NOTIFICATION_READ_EVENT, {
        all: true,
        upTo: response.upTo,
      });
    }
    return response;
  }
}
