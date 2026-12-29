import { createHash } from 'node:crypto';
import { ConflictException, Injectable } from '@nestjs/common';
import {
  BOARD_COLUMNS_CHANGED_EVENT,
  type BoardResponse,
  BoardResponseSchema,
  type CreateTaskRequest,
  TASK_CREATED_EVENT,
  TASK_MOVED_EVENT,
  TASK_UPDATED_EVENT,
  type ListBoardColumnsResponse,
  ListBoardColumnsResponseSchema,
  type ListTaskAssigneesResponse,
  ListTaskAssigneesResponseSchema,
  type ListMyTasksResponse,
  ListMyTasksResponseSchema,
  type ListTasksResponse,
  ListTasksResponseSchema,
  type TaskKeyUsedResponse,
  type TaskResponse,
  TaskResponseSchema,
  type MoveTaskRequest,
  type MoveTaskResponse,
  ProjectKey,
  type TaskMentionsResponse,
  TaskMentionsResponseSchema,
  type TaskSourceMessage,
  type TaskThread,
  type WorkspaceSlug,
  TaskVersionConflictResponseSchema,
  type UpdateTaskRequest,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError, errorBody } from '../../core/errors/api-error.js';
import { withDeadlockRetry } from '../../core/prisma/deadlock.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { visibleMessageText } from '../messages/support-view.js';
import { ChecklistRepository } from './checklist.repository.js';
import { TaskFilesRepository } from './task-files.repository.js';
import { toTaskFile } from './task-files.service.js';
import { taskMovedPayload, taskUpdatedPayload, toPlaque } from './task-realtime-payloads.js';
import { type KeyedTaskRow, TasksRepository, type TaskRow } from './tasks.repository.js';

const POSTGRES_INT4_MAX = 2_147_483_647;

/** How much of the source message text the card shows before the reader follows the link. */
const SOURCE_PREVIEW_LENGTH = 200;

/** A source the reader may not open: that there is one, and nothing else about it (UL-884). */
const HIDDEN_SOURCE: TaskSourceMessage = {
  messageId: null,
  channelId: null,
  authorName: null,
  preview: null,
  deleted: false,
  channelReadable: false,
};

type SourceMessageRow = NonNullable<Awaited<ReturnType<TasksRepository['findMessageForSource']>>>;

function toResponse(task: TaskRow): TaskResponse {
  return {
    id: task.id,
    key: `${task.project.key}-${String(task.number)}`,
    number: task.number,
    title: task.title,
    description: task.description,
    status: task.column.category,
    column: { id: task.column.id, name: task.column.name, category: task.column.category },
    author: task.author,
    assignee: task.assignee,
    version: task.version,
    createdAt: task.createdAt.toISOString(),
    priority: task.priority,
    dueAt: task.dueAt?.toISOString() ?? null,
    blockedReason: task.blockedReason,
  };
}

/**
 * What a creation asks for. A field that is not sent is not part of it, so a field added later does
 * not change the hash of a request without it.
 */
function createRequestHash(projectId: string, input: CreateTaskRequest): string {
  const { title, description, sourceMessageId, assigneeId } = input;
  return createHash('sha256')
    .update(
      JSON.stringify({
        projectId,
        title,
        description,
        // The same id in another letter case is the same request.
        sourceMessageId: sourceMessageId?.toLowerCase(),
        assigneeId: assigneeId?.toLowerCase(),
      }),
    )
    .digest('hex');
}

@Injectable()
export class TasksService {
  constructor(
    private readonly repository: TasksRepository,
    private readonly access: AccessService,
    private readonly checklist: ChecklistRepository,
    private readonly taskFiles: TaskFilesRepository,
    private readonly realtime: RealtimePublisher,
  ) {}

  /** The project of the route, or 404 — an invisible project is "not found" (ADR-0002 §0). */
  private async requireReadableProject(slug: string, key: string, userId: string) {
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    const project = workspace && (await this.repository.findProjectByKey(workspace.id, key));
    const user = { id: userId };
    if (
      !workspace ||
      !project ||
      !(await this.access.can(user, 'project.read', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(404, 'project.not_found');
    }
    return { user, workspace, project };
  }

  /**
   * The project-local number part of a composite task key under this route's project. A key of
   * another well-formed project is a missing task here, exactly like a number nobody took.
   */
  private taskNumberForProject(projectKey: string, taskKey: string): number {
    if (!taskKey.startsWith(`${projectKey}-`)) {
      throw apiError(404, 'task.not_found');
    }
    const number = Number.parseInt(taskKey.slice(taskKey.indexOf('-') + 1), 10);
    if (number > POSTGRES_INT4_MAX) throw apiError(404, 'task.not_found');
    return number;
  }

  /**
   * The canonical task-detail representation: unlike the list and create responses, it always
   * resolves the source-message block (`null` when there is no linked message) for the requesting
   * user and carries the checklist (UL-281). PATCH answers reuse it because clients replace their canonical card state with them.
   */
  private async toDetailedResponse(task: TaskRow, user: { id: string }): Promise<TaskResponse> {
    const discussion = await this.resolveDiscussion(task, user);
    const checklist = await this.checklist.listForTask(task.id);
    const files = (await this.taskFiles.listForTask(task.id)).map((file) => toTaskFile(file));
    return {
      ...toResponse(task),
      ...discussion,
      checklist,
      files,
    };
  }

  /**
   * The source block (UL-283) and the thread (UL-288) of the card for the requesting user. Both live
   * in a channel and keep its read rule: a reader of the task without the channel learns only that
   * they exist (UL-884). A channel is asked about once, after the message was read, so the two always
   * agree; the source and its thread are in the same one.
   */
  private async resolveDiscussion(
    task: TaskRow,
    user: { id: string },
  ): Promise<{ sourceMessage: TaskSourceMessage | null; thread: TaskThread | null }> {
    const message =
      task.sourceMessageId === null
        ? null
        : await this.repository.findMessageForSource(task.sourceMessageId);
    const root = this.threadRootOf(task);
    const readable = new Set<string>();
    for (const channelId of new Set([message, root].flatMap((at) => at?.channelId ?? []))) {
      if (await this.access.can(user, 'channel.read', { channelId })) readable.add(channelId);
    }
    return {
      sourceMessage:
        message === null
          ? null
          : readable.has(message.channelId)
            ? this.toSourceMessage(message)
            : HIDDEN_SOURCE,
      thread:
        root === null
          ? null
          : readable.has(root.channelId)
            ? { readable: true, rootId: root.id, channelId: root.channelId }
            : { readable: false },
    };
  }

  /**
   * The root of the task's thread. A task created from a message by an API instance that still ran
   * the previous release during a rolling deploy has no stored one: it is then derived from the
   * source message the same way the create path picks it, so the card never loses the thread.
   */
  private threadRootOf(task: TaskRow): { id: string; channelId: string } | null {
    if (task.threadRootId !== null && task.threadRoot !== null) {
      return { id: task.threadRootId, channelId: task.threadRoot.channelId };
    }
    if (task.sourceMessage === null) return null;
    const { id, parentId, channelId } = task.sourceMessage;
    return { id: parentId ?? id, channelId };
  }

  async listTasks(slug: string, key: string, userId: string): Promise<ListTasksResponse> {
    const { user, workspace, project } = await this.requireReadableProject(slug, key, userId);
    if (
      !(await this.access.can(user, 'project.task.read', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'task.read_forbidden');
    }
    return ListTasksResponseSchema.parse(
      (await this.repository.listByProject(project.id)).map(toResponse),
    );
  }

  /**
   * The "My work" section's tasks (UL-310): the open tasks assigned to the caller across every
   * project of the workspace they belong to. 404 for a workspace without the caller's membership,
   * like every workspace-scoped read. Per-project access is not checked one task at a time: the
   * repository query carries the membership filter itself (`project.task.read` is exactly the
   * project membership plus the workspace one), so a removed member's tasks drop out of the
   * answer on the next read — including for a workspace admin without the project membership.
   */
  async listMyTasks(slug: string, userId: string): Promise<ListMyTasksResponse> {
    const user = { id: userId };
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    if (!workspace || (await this.access.getWorkspaceRole(user, workspace.id)) === null) {
      throw apiError(404, 'workspace.not_found');
    }
    const rows = await this.repository.listAssignedInMemberProjects(userId, workspace.id);
    return ListMyTasksResponseSchema.parse(
      rows.map((task) => ({
        id: task.id,
        key: `${task.project.key}-${String(task.number)}`,
        number: task.number,
        title: task.title,
        status: task.column.category,
        column: { id: task.column.id, name: task.column.name, category: task.column.category },
        priority: task.priority,
        dueAt: task.dueAt?.toISOString() ?? null,
        project: task.project,
      })),
    );
  }

  /** The people a task of the project may be assigned to (UL-278), for the card's picker. */
  async listAssignees(
    slug: string,
    key: string,
    userId: string,
  ): Promise<ListTaskAssigneesResponse> {
    const { user, workspace, project } = await this.requireReadableProject(slug, key, userId);
    if (
      !(await this.access.can(user, 'project.task.read', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'task.read_forbidden');
    }
    return ListTaskAssigneesResponseSchema.parse(
      await this.repository.listAssignableMembers(workspace.id, project.id),
    );
  }

  /**
   * The board columns a task of the project can be in (UL-280): the options of the status
   * picker. Same gate as the task list — whoever reads the tasks reads their statuses.
   */
  async listColumns(slug: string, key: string, userId: string): Promise<ListBoardColumnsResponse> {
    const { user, workspace, project } = await this.requireReadableProject(slug, key, userId);
    if (
      !(await this.access.can(user, 'project.task.read', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'task.read_forbidden');
    }
    return ListBoardColumnsResponseSchema.parse(await this.repository.listColumns(project.id));
  }

  /**
   * The board of a project (UL-293): columns and their tasks in `position` order. Same gates as
   * the task list: an invisible project is 404, a project the caller sees but whose tasks they
   * may not read (not a member) is 403.
   */
  async getBoard(slug: string, key: string, userId: string): Promise<BoardResponse> {
    const { user, workspace, project } = await this.requireReadableProject(slug, key, userId);
    if (
      !(await this.access.can(user, 'project.task.read', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'task.read_forbidden');
    }
    const columns = await this.repository.findBoard(project.id);
    return BoardResponseSchema.parse({
      columns: columns.map(({ tasks, ...column }) => ({
        ...column,
        tasks: tasks.map(({ dueAt, ...task }) => ({
          ...task,
          key: `${project.key}-${String(task.number)}`,
          dueAt: dueAt?.toISOString() ?? null,
        })),
      })),
    });
  }

  /**
   * The key, title and status of the tasks among `taskKeys` (UL-291), for the mentions of one
   * screen in one request. A key of another project, a number nobody took and a project the
   * caller may not read all end the same way — the key is just absent — so the answer cannot
   * tell a hidden task from a missing one. The project is checked once: task read rights are
   * per project, so every task of the answer passes the same `project.task.read`.
   */
  async listMentions(
    slug: string,
    key: string,
    taskKeys: string[],
    userId: string,
  ): Promise<TaskMentionsResponse> {
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    const project = workspace && (await this.repository.findProjectByKey(workspace.id, key));
    if (!workspace || !project) return [];
    // The same two gates as the single-task read, but both end in an empty answer.
    const scope = { workspaceId: workspace.id, projectId: project.id };
    const user = { id: userId };
    if (
      !(await this.access.can(user, 'project.read', scope)) ||
      !(await this.access.can(user, 'project.task.read', scope))
    ) {
      return [];
    }
    const numbers = taskKeys.flatMap((taskKey) => {
      if (!taskKey.startsWith(`${project.key}-`)) return [];
      const number = Number.parseInt(taskKey.slice(project.key.length + 1), 10);
      return number <= POSTGRES_INT4_MAX ? [number] : [];
    });
    if (numbers.length === 0) return [];
    const rows = await this.repository.findMentionsByNumbers(project.id, numbers);
    return TaskMentionsResponseSchema.parse(
      rows.map((row) => ({
        key: `${project.key}-${String(row.number)}`,
        title: row.title,
        status: row.column.category,
      })),
    );
  }

  /**
   * One task by its composite key (UL-276). The key's project part must match the project of
   * the route: `/projects/WEB/tasks/PL-12` does not exist here even when WEB-12 does, so it is
   * the same 404 as a number nobody took yet.
   */
  async getTask(slug: string, key: string, taskKey: string, userId: string): Promise<TaskResponse> {
    const { user, task } = await this.requireReadableTask(slug, key, taskKey, userId);
    return TaskResponseSchema.parse(await this.toDetailedResponse(task, user));
  }

  /**
   * The task of the route as the user may read it, or the route's error: 404 for an invisible
   * project or a missing task, 403 without the task read right. Shared by the card and its
   * history (UL-282), so both answer an outsider exactly the same way.
   */
  async requireReadableTask(slug: string, key: string, taskKey: string, userId: string) {
    const { user, workspace, project } = await this.requireReadableProject(slug, key, userId);
    if (
      !(await this.access.can(user, 'project.task.read', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'task.read_forbidden');
    }
    const number = this.taskNumberForProject(project.key, taskKey);
    const task = await this.repository.findByNumber(project.id, number);
    if (!task) throw apiError(404, 'task.not_found');
    return { user, task, projectId: project.id, workspaceId: workspace.id };
  }

  /** The source block for a reader of its channel. A soft-deleted message is a tombstone. */
  private toSourceMessage(message: SourceMessageRow): TaskSourceMessage {
    const deleted = message.deletedAt !== null;
    return {
      messageId: message.id,
      channelId: message.channelId,
      authorName: deleted ? null : message.author.name,
      // Array.from counts Unicode code points: a bare slice() can end the preview in the
      // middle of a surrogate pair and render a broken character on the card.
      preview: deleted
        ? null
        : Array.from(visibleMessageText(message.kind, message.bodyText))
            .slice(0, SOURCE_PREVIEW_LENGTH)
            .join(''),
      deleted,
      channelReadable: true,
    };
  }

  /**
   * Edits the mutable card fields under the task's optimistic version. The transaction in the
   * repository is authoritative; this method maps its outcome onto the route contract and keeps
   * the response at detail quality so it can replace the client's canonical card state.
   *
   * The transaction holds the task while it waits for the new assignee's memberships, and member
   * removals hold memberships while they wait for tasks, so together they can close a cycle
   * (UL-807). A deadlock victim wrote nothing, so the edit runs again, access checks included;
   * the event goes out once, after the commit.
   */
  async updateTask(
    slug: WorkspaceSlug,
    key: string,
    taskKey: string,
    input: UpdateTaskRequest,
    userId: string,
  ): Promise<TaskResponse> {
    const { user, project, result } = await withDeadlockRetry(async () => {
      const readable = await this.requireReadableProject(slug, key, userId);
      const { workspace } = readable;
      if (
        !(await this.access.can(readable.user, 'project.task.write', {
          workspaceId: workspace.id,
          projectId: readable.project.id,
        }))
      ) {
        throw apiError(403, 'task.write_forbidden');
      }
      const number = this.taskNumberForProject(readable.project.key, taskKey);
      const outcome = await this.repository.updateTask(
        workspace.id,
        readable.project.id,
        number,
        input,
        userId,
        {
          canRead: (workspaceRole, projectRole) =>
            this.access.canReadTaskFacts(workspaceRole, projectRole),
          canWrite: (workspaceRole, projectRole) =>
            this.access.canWriteTaskFacts(workspaceRole, projectRole),
        },
      );
      return { user: readable.user, project: readable.project, result: outcome };
    });

    if (result.status === 'project_not_found') throw apiError(404, 'project.not_found');
    if (result.status === 'task_not_found') throw apiError(404, 'task.not_found');
    if (result.status === 'forbidden') throw apiError(403, 'task.write_forbidden');
    if (result.status === 'column_not_in_project') {
      throw apiError(400, 'task.column_not_in_project');
    }
    if (result.status === 'assignee_not_member') {
      throw apiError(400, 'task.assignee_not_member');
    }
    if (result.status === 'conflict') {
      throw new ConflictException(
        TaskVersionConflictResponseSchema.parse({
          ...errorBody(409, 'task.version_conflict'),
          task: await this.toDetailedResponse(result.task, user),
        }),
      );
    }
    if (result.status === 'updated' && result.announced) {
      // After the commit (the repository transaction has returned): the plaques of this task in
      // open feeds show the new title or status without a reload (UL-285), and the open lists,
      // boards and "My work" read the task again (UL-817). An unchanged PATCH committed nothing,
      // so it sends nothing, and neither does a change of the description alone, even when the
      // PATCH also carried other fields at their current values.
      await this.realtime.publishToTaskReaders(
        { projectId: project.id },
        TASK_UPDATED_EVENT,
        taskUpdatedPayload(slug, result.task),
      );
    }
    return TaskResponseSchema.parse(await this.toDetailedResponse(result.task, user));
  }

  /**
   * Moves a card to the slot between the two neighbours the client saw (UL-295). The rules sit
   * in the repository transaction; here its outcome is mapped onto the route contract and the open
   * boards are told where the card stands now (UL-299). When the card changed columns, everything
   * that shows its status is told too, like after the PATCH's status change.
   * It holds the task while it waits for the column, so it retries a deadlock like the PATCH.
   */
  async moveTask(
    slug: WorkspaceSlug,
    key: string,
    taskKey: string,
    input: MoveTaskRequest,
    userId: string,
  ): Promise<MoveTaskResponse> {
    const { user, project, result } = await withDeadlockRetry(async () => {
      const readable = await this.requireReadableProject(slug, key, userId);
      const { workspace } = readable;
      if (
        !(await this.access.can(readable.user, 'project.task.write', {
          workspaceId: workspace.id,
          projectId: readable.project.id,
        }))
      ) {
        throw apiError(403, 'task.write_forbidden');
      }
      const number = this.taskNumberForProject(readable.project.key, taskKey);
      const outcome = await this.repository.moveTask(
        workspace.id,
        readable.project.id,
        number,
        input,
        userId,
        {
          canRead: (workspaceRole, projectRole) =>
            this.access.canReadTaskFacts(workspaceRole, projectRole),
          canWrite: (workspaceRole, projectRole) =>
            this.access.canWriteTaskFacts(workspaceRole, projectRole),
        },
      );
      return { user: readable.user, project: readable.project, result: outcome };
    });

    if (result.status === 'project_not_found') throw apiError(404, 'project.not_found');
    if (result.status === 'task_not_found') throw apiError(404, 'task.not_found');
    if (result.status === 'forbidden') throw apiError(403, 'task.write_forbidden');
    if (result.status === 'column_not_in_project') {
      throw apiError(400, 'task.column_not_in_project');
    }
    if (result.status === 'move_neighbor_invalid') {
      throw apiError(400, 'task.move_neighbor_invalid');
    }
    if (result.status === 'move_neighbors_not_adjacent') {
      throw apiError(400, 'task.move_neighbors_not_adjacent');
    }
    if (result.status === 'conflict') {
      throw new ConflictException(
        TaskVersionConflictResponseSchema.parse({
          ...errorBody(409, 'task.version_conflict'),
          task: await this.toDetailedResponse(result.task, user),
        }),
      );
    }

    // After the commit (the repository transaction has returned), for every move: a refused one has
    // thrown above.
    await this.realtime.publishToTaskReaders(
      { projectId: project.id },
      TASK_MOVED_EVENT,
      taskMovedPayload(slug, result.task),
    );
    if (result.columnChanged) {
      await this.realtime.publishToTaskReaders(
        { projectId: project.id },
        TASK_UPDATED_EVENT,
        taskUpdatedPayload(slug, result.task),
      );
    }
    const task = TaskResponseSchema.parse(await this.toDetailedResponse(result.task, user));
    return { ...task, position: result.task.position };
  }

  /**
   * Tells the open boards of a project that its columns changed, so they read the board again
   * (UL-299). For the column edits of UL-306 to UL-308: call it after their commit.
   */
  async publishColumnsChanged(
    slug: WorkspaceSlug,
    project: { id: string; key: ProjectKey },
  ): Promise<void> {
    await this.realtime.publishToTaskReaders(
      { projectId: project.id },
      BOARD_COLUMNS_CHANGED_EVENT,
      { workspaceSlug: slug, projectKey: project.key },
    );
  }

  /**
   * Creates a task, idempotently on `(author, clientRequestId)` when the client sends the key
   * (UL-1022): a repeat gets the task of the first call, as it is now, whatever became of its source
   * message, its assignee or the author's right to create. It writes and announces nothing.
   *
   * The lookup before the creation is the usual path of a repeat. After a failed creation it is asked
   * once more: another copy of the request may have committed since, and then this one failed on the
   * unique index, or on a source or an assignee gone right after that commit.
   */
  async createTask(
    slug: WorkspaceSlug,
    key: string,
    input: CreateTaskRequest,
    userId: string,
  ): Promise<TaskResponse> {
    const repeated = await this.findRepeated(slug, key, input, userId);
    if (repeated !== null) return repeated;
    try {
      return await this.createNew(slug, key, input, userId);
    } catch (error) {
      const stored = await this.findRepeated(slug, key, input, userId);
      if (stored !== null) return stored;
      throw error;
    }
  }

  /**
   * What the author has made under the key of this request; `null` without a key or a task.
   *
   * The same key with other content is a 409, not the stored task: its author has to learn that this
   * text was not saved. So is a task the author cannot read any more: there is nothing to give back,
   * and a 404 would leave the client in doubt about its key. The 409 names the task only while its
   * author can read it.
   */
  private async findRepeated(
    slug: string,
    key: string,
    input: CreateTaskRequest,
    userId: string,
  ): Promise<TaskResponse | null> {
    if (input.clientRequestId == null) return null;
    const task = await this.repository.findByClientRequestId(userId, input.clientRequestId);
    if (task === null) return null;
    const user = { id: userId };
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    if (!workspace || (await this.access.getWorkspaceRole(user, workspace.id)) === null) {
      throw apiError(404, 'project.not_found');
    }
    const readable =
      task.project.workspaceId === workspace.id && (await this.canReadKeyedTask(task, user));
    const project = await this.repository.findProjectByKey(workspace.id, key);
    if (
      readable &&
      project !== null &&
      task.clientRequestHash === createRequestHash(project.id, input)
    ) {
      return TaskResponseSchema.parse(await this.toDetailedResponse(task, user));
    }
    const response: TaskKeyUsedResponse = {
      ...errorBody(409, 'task.client_request_id_reused'),
      statusCode: 409,
      code: 'task.client_request_id_reused',
      taskKey: readable ? `${task.project.key}-${String(task.number)}` : null,
    };
    throw new ConflictException(response);
  }

  private canReadKeyedTask(task: KeyedTaskRow, user: { id: string }): Promise<boolean> {
    return this.access.can(user, 'project.task.read', {
      workspaceId: task.project.workspaceId,
      projectId: task.projectId,
    });
  }

  /**
   * A deadlock victim wrote nothing, so the creation runs again, access checks included, like the
   * PATCH: with an assignee it holds the actor's membership while it waits for theirs. The events go
   * out once, after the commit.
   */
  private async createNew(
    slug: WorkspaceSlug,
    key: string,
    input: CreateTaskRequest,
    userId: string,
  ): Promise<TaskResponse> {
    const { project, task, sourceMessage, thread } = await withDeadlockRetry(() =>
      this.writeNew(slug, key, input, userId),
    );
    // Everyone who reads both the source message and the project's tasks sees the plaque appear under
    // the message (UL-285). The creator's own feed already has it from the create answer; the event
    // changes nothing there.
    if (sourceMessage !== undefined) {
      await this.realtime.publishToTaskReaders(
        { projectId: project.id, channelId: sourceMessage.channelId },
        TASK_CREATED_EVENT,
        {
          workspaceSlug: slug,
          channelId: sourceMessage.channelId,
          messageId: sourceMessage.messageId,
          task: toPlaque({
            projectKey: task.project.key,
            number: task.number,
            title: task.title,
            column: task.column,
          }),
          version: task.version,
        },
      );
    }
    // Every new task: the open boards, lists and "My work" of the project read it (UL-1022).
    await this.realtime.publishToTaskReaders(
      { projectId: project.id },
      TASK_UPDATED_EVENT,
      taskUpdatedPayload(slug, task),
    );
    // Without a linked message the keys stay out of the answer entirely, as in the task list.
    return TaskResponseSchema.parse({
      ...toResponse(task),
      ...(sourceMessage === undefined ? {} : { sourceMessage, thread }),
    });
  }

  private async writeNew(slug: string, key: string, input: CreateTaskRequest, userId: string) {
    const { user, workspace, project } = await this.requireReadableProject(slug, key, userId);
    if (
      !(await this.access.can(user, 'project.task.write', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'task.write_forbidden');
    }
    // The card link in the toast opens the detail GET right away, but the create answer itself
    // already carries the source block, so a cached response renders the same card (UL-283).
    // The block is built BEFORE the row is committed, from the same read the validation below
    // already makes: a read after the commit could fail and turn a created task into a 500
    // without its key, and the retried submit would then create a duplicate.
    let sourceMessage: (TaskSourceMessage & { messageId: string; channelId: string }) | undefined;
    let thread: (TaskThread & { readable: true }) | undefined;
    if (input.sourceMessageId !== undefined) {
      // The ticket pins 403 for both halves: no right in the project (above) and no right to
      // read the source message. An unknown id and a message in a channel the creator cannot
      // read are the same answer, so the existence of the message is never leaked; a deleted
      // message counts as unreadable, matching the feed, where its actions are already gone.
      // A message of another workspace is never a valid source either: the task link would
      // cross the tenant boundary, so it joins the same undistinguishable 403.
      const message = await this.repository.findMessageForSource(input.sourceMessageId);
      const readable =
        message !== null &&
        message.deletedAt === null &&
        message.channel.workspaceId === workspace.id &&
        (await this.access.can(user, 'channel.read', { channelId: message.channelId }));
      if (!readable) throw apiError(403, 'task.source_message_forbidden');
      // Past the gate the message is known, readable and not deleted, so the block of the
      // create answer is deterministic: full text, real author, live channel link.
      sourceMessage = {
        messageId: message.id,
        channelId: message.channelId,
        authorName: message.author.name,
        preview: Array.from(message.bodyText).slice(0, SOURCE_PREVIEW_LENGTH).join(''),
        deleted: false,
        channelReadable: true,
      };
      // The task discusses in the message's thread (UL-288): a reply belongs to its root's thread,
      // since threads are one level deep. The creator just passed the channel read gate.
      thread = {
        readable: true,
        rootId: message.parentId ?? message.id,
        channelId: message.channelId,
      };
    }
    const result = await this.repository.createTask(
      workspace.id,
      project.id,
      input,
      userId,
      (workspaceRole, projectRole) => this.access.canWriteTaskFacts(workspaceRole, projectRole),
      {
        threadRootId: thread?.rootId,
        key:
          input.clientRequestId == null
            ? undefined
            : {
                clientRequestId: input.clientRequestId,
                clientRequestHash: createRequestHash(project.id, input),
              },
      },
    );
    if (result.status === 'project_not_found') throw apiError(404, 'project.not_found');
    if (result.status === 'forbidden') throw apiError(403, 'task.write_forbidden');
    if (result.status === 'assignee_not_member') {
      throw apiError(400, 'task.assignee_not_member');
    }
    return { project, task: result.task, sourceMessage, thread };
  }
}
