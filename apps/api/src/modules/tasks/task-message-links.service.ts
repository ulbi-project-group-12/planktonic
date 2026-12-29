import { Injectable } from '@nestjs/common';
import {
  type ListTaskLinkedMessagesResponse,
  ListTaskLinkedMessagesResponseSchema,
  type TaskLinkedMessage,
  TaskLinkedMessageSchema,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { visibleMessageText } from '../messages/support-view.js';
import {
  TaskMessageLinksRepository,
  type TaskMessageLinkRow,
} from './task-message-links.repository.js';
import { TasksRepository } from './tasks.repository.js';

const POSTGRES_INT4_MAX = 2_147_483_647;

/** How much of a linked message the card shows — the same cut as the source block (UL-283). */
const LINKED_PREVIEW_LENGTH = 200;

type TaskPermission = 'project.task.read' | 'project.task.write';

function toLinkedMessage({ createdAt, message }: TaskMessageLinkRow): TaskLinkedMessage {
  const deleted = message.deletedAt !== null;
  return {
    messageId: message.id,
    channelId: message.channelId,
    authorName: deleted ? null : message.author.name,
    // Array.from counts code points, so the cut never splits a surrogate pair.
    preview: deleted
      ? null
      : Array.from(visibleMessageText(message.kind, message.bodyText))
          .slice(0, LINKED_PREVIEW_LENGTH)
          .join(''),
    deleted,
    linkedAt: createdAt.toISOString(),
  };
}

/**
 * Messages linked to a task by hand (UL-287). Linking is not «create a task from a message»:
 * nothing is posted to the channel and the message gets no plaque. Every path checks two
 * scopes — the task through its project and the message through its channel — so the card
 * never shows, counts or accepts a message the reader cannot read.
 */
@Injectable()
export class TaskMessageLinksService {
  constructor(
    private readonly tasks: TasksRepository,
    private readonly links: TaskMessageLinksRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * The task of the route for a user holding `permission` in its project. An invisible project
   * is a 404 (ADR-0002 §0), a visible one without the permission a 403, then a missing task —
   * the same order as the task routes themselves.
   */
  private async requireTask(
    slug: string,
    key: string,
    taskKey: string,
    userId: string,
    permission: TaskPermission,
  ) {
    const user = { id: userId };
    const workspace = await this.tasks.findWorkspaceBySlug(slug);
    const project = workspace && (await this.tasks.findProjectByKey(workspace.id, key));
    const scope = workspace && project && { workspaceId: workspace.id, projectId: project.id };
    if (!workspace || !project || !scope || !(await this.access.can(user, 'project.read', scope))) {
      throw apiError(404, 'project.not_found');
    }
    if (!(await this.access.can(user, permission, scope))) {
      throw apiError(
        403,
        permission === 'project.task.read' ? 'task.read_forbidden' : 'task.write_forbidden',
      );
    }
    // A key of another project is a missing task under this route (UL-276).
    if (!taskKey.startsWith(`${project.key}-`)) throw apiError(404, 'task.not_found');
    const number = Number.parseInt(taskKey.slice(taskKey.indexOf('-') + 1), 10);
    const task =
      number > POSTGRES_INT4_MAX ? null : await this.tasks.findByNumber(project.id, number);
    if (!task) throw apiError(404, 'task.not_found');
    return { user, workspaceId: workspace.id, task };
  }

  /**
   * The linked messages the user may read. The channel filter comes from `AccessService`
   * (`listReadableChannelIds`, ADR-0002 §4) and is applied in the query: a link into a channel
   * the reader is not in is neither shown nor counted, so the card does not even reveal that
   * such a discussion exists.
   */
  async list(
    slug: string,
    key: string,
    taskKey: string,
    userId: string,
  ): Promise<ListTaskLinkedMessagesResponse> {
    const { user, workspaceId, task } = await this.requireTask(
      slug,
      key,
      taskKey,
      userId,
      'project.task.read',
    );
    const channelIds = await this.access.listReadableChannelIds(user, workspaceId);
    const rows = await this.links.listReadable(task.id, channelIds);
    return ListTaskLinkedMessagesResponseSchema.parse(rows.map(toLinkedMessage));
  }

  /**
   * Links a message the user reads to a task the user may edit. An unknown message, a message of
   * another workspace, a deleted one and one in a channel the user cannot read are the same 403,
   * so the answer never tells which of them it was. Linking an already linked message is a no-op.
   */
  async link(
    slug: string,
    key: string,
    taskKey: string,
    messageId: string,
    userId: string,
  ): Promise<TaskLinkedMessage> {
    const { user, workspaceId, task } = await this.requireTask(
      slug,
      key,
      taskKey,
      userId,
      'project.task.write',
    );
    const message = await this.tasks.findMessageForSource(messageId);
    const readable =
      message !== null &&
      message.deletedAt === null &&
      message.channel.workspaceId === workspaceId &&
      (await this.access.can(user, 'channel.read', { channelId: message.channelId }));
    if (!readable) throw apiError(403, 'task.link_message_forbidden');
    return TaskLinkedMessageSchema.parse(
      toLinkedMessage(await this.links.link(task.id, message.id, userId)),
    );
  }

  /**
   * Removes a link. The message must be visible to the user — a deleted one still is, so its
   * tombstone can be cleared — otherwise the answer is a 404: a link the card never showed cannot
   * be removed by guessing its id. Unlinking a message that is not linked is a success.
   */
  async unlink(
    slug: string,
    key: string,
    taskKey: string,
    messageId: string,
    userId: string,
  ): Promise<void> {
    const { user, workspaceId, task } = await this.requireTask(
      slug,
      key,
      taskKey,
      userId,
      'project.task.write',
    );
    const message = await this.tasks.findMessageForSource(messageId);
    const visible =
      message !== null &&
      message.channel.workspaceId === workspaceId &&
      (await this.access.can(user, 'channel.read', { channelId: message.channelId }));
    if (!visible) throw apiError(404, 'task.linked_message_not_found');
    await this.links.unlink(task.id, message.id);
  }
}
