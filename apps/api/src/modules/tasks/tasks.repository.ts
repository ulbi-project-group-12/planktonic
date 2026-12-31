import { Injectable } from '@nestjs/common';
import type {
  CreateTaskRequest,
  MoveTaskRequest,
  TaskAssigneeEventValue,
  TaskStatus,
  UpdateTaskRequest,
} from '@app/contracts';
import { generateKeyBetween } from 'fractional-indexing';
import { BASE_BOARD_COLUMNS } from '../../core/prisma/base-board-columns.js';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import {
  type ColumnCategory,
  Prisma,
  type ProjectRole,
  type TaskPriority,
  type WsRole,
} from '../../generated/prisma/client.js';
import { TASK_PATCH_FIELDS, type TaskPatchData, type TaskPatchValue } from './task-patch-fields.js';
import {
  endOfColumnTaskPosition,
  findProjectColumnForMove,
  recordTaskStatusChange,
  type TaskStatusColumn,
} from './task-status.repository.js';

/** The patched fields that are part of a task's chunk in the search index (UL-391); the column is too. */
const INDEXED_FIELDS: ReadonlySet<string> = new Set(['title', 'description', 'blockedReason']);

/** A `before` / `after` value of a task event column: JSON, or the JSON `null` literal. */
type TaskEventValue = Prisma.InputJsonValue | typeof Prisma.JsonNull;

/**
 * The event value of an assignee (UL-278): its id and the name shown at the time of the change,
 * like Jira's `from`/`fromString`, so the history still reads after a rename or a removal.
 * Nobody is the JSON `null` literal — the column itself stays filled for every `ASSIGNEE` event.
 */
function assigneeEventValue(person: TaskAssigneeEventValue): TaskEventValue {
  return person === null ? Prisma.JsonNull : { id: person.id, name: person.name };
}

/** A task that lost its assignee with the membership, as the post-commit `task:updated` needs it. */
export interface UnassignedTask {
  id: string;
  number: number;
  version: number;
  title: string;
  status: TaskStatus;
  projectId: string;
  projectKey: string;
}

/**
 * Clears the assignee of every task assigned to `userId` in one project (UL-571) or in every
 * project of a workspace (UL-771), bumps the version and writes one `ASSIGNEE` event per task with
 * the previous `{ id, name }` and `after: null`. Called inside the membership-removal transaction,
 * after the parent memberships are locked, so a concurrent PATCH either finishes first and is then
 * cleaned up here, or sees the missing member and refuses. The tasks are locked by id, whatever
 * the scope. Returns them with their new versions for post-commit real-time hints.
 */
export async function unassignMemberTasks(
  tx: Prisma.TransactionClient,
  scope: { projectId: string } | { workspaceId: string },
  userId: string,
  actorId: string,
): Promise<UnassignedTask[]> {
  const normalizedUserId = userId.toLowerCase();
  const inScope =
    'projectId' in scope
      ? Prisma.sql`p.id = ${scope.projectId}::uuid`
      : Prisma.sql`p.workspace_id = ${scope.workspaceId}::uuid`;
  const rows = await tx.$queryRaw<{ id: string; previous_id: string; previous_name: string }[]>`
    SELECT t.id, u.id AS previous_id, u.name AS previous_name
    FROM tasks t
    JOIN projects p ON p.id = t.project_id
    JOIN users u ON u.id = t.assignee_id
    WHERE ${inScope} AND t.assignee_id = ${normalizedUserId}::uuid
    ORDER BY t.id
    FOR UPDATE OF t
  `;
  if (rows.length === 0) return [];

  const updated = await tx.$queryRaw<UnassignedTask[]>`
    UPDATE tasks t
    SET assignee_id = NULL, version = version + 1
    FROM projects p, board_columns c
    WHERE ${inScope} AND t.assignee_id = ${normalizedUserId}::uuid
      AND p.id = t.project_id
      AND c.id = t.column_id
    RETURNING t.id, t.number, t.version, t.title, c.category::text AS status,
      p.id AS "projectId", p.key AS "projectKey"
  `;

  await tx.taskEvent.createMany({
    data: rows.map((row) => ({
      taskId: row.id,
      actorType: 'USER' as const,
      actorId,
      kind: 'ASSIGNEE',
      before: assigneeEventValue({ id: row.previous_id, name: row.previous_name }),
      after: Prisma.JsonNull,
      deliveryId: null,
      // TaskEvent has no version column; the event is ordered by its autoincrement id.
      // The task's current version is carried by the updated row for any post-commit event.
    })),
  });

  return updated;
}

export interface TaskRow {
  id: string;
  number: number;
  title: string;
  description: string;
  version: number;
  position: string;
  createdAt: Date;
  sourceMessageId: string | null;
  threadRootId: string | null;
  threadRoot: { channelId: string } | null;
  sourceMessage: { id: string; parentId: string | null; channelId: string } | null;
  priority: TaskPriority;
  dueAt: Date | null;
  blockedReason: string | null;
  project: { key: string };
  author: { id: string; name: string };
  column: TaskStatusColumn;
  assignee: { id: string; name: string } | null;
}

const taskInclude = {
  project: { select: { key: true } },
  author: { select: { id: true, name: true } },
  column: { select: { id: true, name: true, category: true } },
  assignee: { select: { id: true, name: true } },
  threadRoot: { select: { channelId: true } },
  // The thread root of a task created before its root was stored (UL-288, rolling deploys).
  sourceMessage: { select: { id: true, parentId: true, channelId: true } },
} as const;

/** A task found by the client's key of its creation (UL-1022), with the scope its read rule needs. */
export interface KeyedTaskRow extends TaskRow {
  projectId: string;
  project: { key: string; workspaceId: string };
  clientRequestHash: string | null;
}

export type CreateTaskRepositoryResult =
  | { status: 'created'; task: TaskRow }
  | { status: 'project_not_found' }
  | { status: 'forbidden' }
  | { status: 'assignee_not_member' };

export type UpdateTaskRepositoryResult =
  /**
   * `announced`: a field other people see outside the open card really changed (UL-817): the
   * title or the status on a plaque, the assignee, priority or deadline in the lists, on the board
   * and in "My work". The description is on none of them, and a field sent with its current value
   * changed nothing.
   */
  | { status: 'updated'; task: TaskRow; announced: boolean }
  | { status: 'unchanged'; task: TaskRow }
  | { status: 'conflict'; task: TaskRow }
  | { status: 'project_not_found' }
  | { status: 'task_not_found' }
  | { status: 'column_not_in_project' }
  | { status: 'forbidden' }
  | { status: 'assignee_not_member' };

export type MoveTaskRepositoryResult =
  | { status: 'moved'; task: TaskRow; columnChanged: boolean }
  | { status: 'conflict'; task: TaskRow }
  | { status: 'project_not_found' }
  | { status: 'task_not_found' }
  | { status: 'column_not_in_project' }
  | { status: 'move_neighbor_invalid' }
  | { status: 'move_neighbors_not_adjacent' }
  | { status: 'forbidden' };

/** fraci's default: five attempts at a free key, then the collision is an error. */
const MOVE_POSITION_MAX_ATTEMPTS = 5;

export interface UpdateTaskAccess {
  canRead: (workspaceRole: WsRole | null, projectRole: ProjectRole | null) => boolean;
  canWrite: (workspaceRole: WsRole | null, projectRole: ProjectRole | null) => boolean;
}

interface TaskMembershipFacts {
  workspaceRole: WsRole;
  projectRole: ProjectRole | null;
}

/** Prisma access for project tasks (STACK §3.1). */
@Injectable()
export class TasksRepository {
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

  /**
   * The board columns of a project (UL-280) in board order (UL-293). `position` collates as "C"
   * and is unique per project, so the order is the byte-wise key order and needs no tie-breaker.
   */
  listColumns(projectId: string): Promise<TaskStatusColumn[]> {
    return this.prisma.boardColumn.findMany({
      where: { projectId },
      select: { id: true, name: true, category: true },
      orderBy: { position: 'asc' },
    });
  }

  /**
   * The board of a project (UL-293): its columns and each column's tasks, both in `position`
   * order — byte-wise, because the keys collate as "C"; unique per parent, so no tie-breaker.
   * One query: the nested `tasks` relation is loaded with the columns.
   */
  findBoard(projectId: string) {
    return this.prisma.boardColumn.findMany({
      where: { projectId },
      orderBy: { position: 'asc' },
      select: {
        id: true,
        name: true,
        category: true,
        position: true,
        tasks: {
          orderBy: { position: 'asc' },
          select: {
            id: true,
            number: true,
            title: true,
            position: true,
            priority: true,
            dueAt: true,
            blockedReason: true,
            version: true,
            assignee: { select: { id: true, name: true } },
          },
        },
      },
    });
  }

  /** The project-local list, oldest first. `id` is part of the row, not part of ordering. */
  listByProject(projectId: string): Promise<TaskRow[]> {
    return this.prisma.task.findMany({
      where: { projectId },
      include: taskInclude,
      orderBy: { number: 'asc' },
    });
  }

  /**
   * The open tasks assigned to `userId` across the projects of one workspace (UL-310). The
   * membership filter is part of the query itself, not a check per row: `project.task.read`
   * needs the project membership (ADR-0002), so a project the user was removed from — or never
   * joined, whatever their workspace role — contributes nothing, and the removal hides its tasks
   * on the next read. Tasks in a column of the `DONE` category are the section's hidden-by-default
   * part and stay out of the answer.
   */
  listAssignedInMemberProjects(userId: string, workspaceId: string) {
    return this.prisma.task.findMany({
      where: {
        assigneeId: userId,
        column: { category: { not: 'DONE' } },
        project: { workspaceId, members: { some: { userId } } },
      },
      select: {
        id: true,
        number: true,
        title: true,
        priority: true,
        dueAt: true,
        project: { select: { key: true, name: true } },
        column: { select: { id: true, name: true, category: true } },
      },
      orderBy: [{ project: { key: 'asc' } }, { number: 'asc' }],
    });
  }

  /**
   * The mention facts of the project's tasks among `numbers` (UL-291): one query for a whole
   * screen of mentions. Numbers nobody took are simply absent.
   */
  findMentionsByNumbers(projectId: string, numbers: number[]) {
    return this.prisma.task.findMany({
      where: { projectId, number: { in: numbers } },
      orderBy: { number: 'asc' },
      select: { number: true, title: true, column: { select: { category: true } } },
    });
  }

  /**
   * The people a task may be assigned to (UL-278), by the rule the PATCH enforces in
   * `findAssignableMember`: active users holding both the project and the workspace membership.
   */
  listAssignableMembers(workspaceId: string, projectId: string) {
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

  /** One task of the project by its project-local number, or null (UL-276). */
  findByNumber(projectId: string, number: number): Promise<TaskRow | null> {
    return this.prisma.task.findUnique({
      where: { projectId_number: { projectId, number } },
      include: taskInclude,
    });
  }

  /**
   * The message a task is or was created from (UL-283), with the facts the source block needs.
   * A soft-deleted message has its `bodyText` cleared by the delete itself, so reading the text
   * here never undoes the deletion.
   */
  findMessageForSource(messageId: string) {
    return this.prisma.message.findUnique({
      where: { id: messageId },
      select: {
        id: true,
        channelId: true,
        // A reply's thread is its root's: the task joins that thread, not a nested one (UL-288).
        parentId: true,
        deletedAt: true,
        kind: true,
        bodyText: true,
        author: { select: { id: true, name: true } },
        channel: { select: { workspaceId: true } },
      },
    });
  }

  /**
   * Membership facts every task write re-checks inside its transaction. The locks are the write
   * path's guard against a concurrent membership or account change; keep their shape identical
   * for create and patch so both operations serialize with membership administration in the same
   * way. The actor's own project membership is share-locked, like the assignee's in
   * `findAssignableMember`: two members assigning each other at once then hold compatible locks
   * instead of a cycle of `FOR UPDATE` and `FOR SHARE` that Postgres breaks as a deadlock, while a
   * role change or a removal still waits for the write.
   */
  private async readMembershipFacts(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    projectId: string,
    userId: string,
  ): Promise<TaskMembershipFacts | null> {
    const workspaceMembers = await tx.$queryRaw<{ role: WsRole }[]>`
      SELECT role FROM workspace_members
      WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId}::uuid
      FOR SHARE
    `;
    const workspaceRole = workspaceMembers[0]?.role;
    if (workspaceRole === undefined) return null;

    const projectMembers = await tx.$queryRaw<{ role: ProjectRole }[]>`
      SELECT pm.role FROM project_members pm
      JOIN users u ON u.id = pm.user_id
      WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${userId}::uuid
        AND u.deactivated_at IS NULL
      FOR SHARE OF pm, u
    `;
    return { workspaceRole, projectRole: projectMembers[0]?.role ?? null };
  }

  /**
   * The person a task may be assigned to (UL-278): an active user who is a member of the project
   * and of its workspace right now. The rows are share-locked, so removing that membership or
   * deactivating the account waits for the patch transaction instead of racing it. The workspace
   * membership goes first, in a query of its own, as in both removals: locking the project one
   * first would deadlock with a workspace removal, which holds the former and deletes the latter
   * (UL-771). `null` means the id names nobody the task may go to — a stranger, a former member
   * and an unknown id get the same answer, so the check never tells which ids exist.
   */
  private async findAssignableMember(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    projectId: string,
    userId: string,
  ): Promise<{ id: string; name: string } | null> {
    const workspaceMembers = await tx.$queryRaw<{ user_id: string }[]>`
      SELECT user_id FROM workspace_members
      WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId}::uuid
      FOR SHARE
    `;
    if (workspaceMembers.length === 0) return null;

    const rows = await tx.$queryRaw<{ id: string; name: string }[]>`
      SELECT u.id, u.name FROM project_members pm
      JOIN users u ON u.id = pm.user_id
      WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${userId}::uuid
        AND u.deactivated_at IS NULL
      FOR SHARE OF pm, u
    `;
    return rows[0] ?? null;
  }

  /**
   * Every task created from any of the given messages, in one query (UL-284): the history page
   * carries up to 100 messages, and a plaque per message must not cost a query per message.
   * `projectId` and `workspaceId` ride along because the access filter needs them per task.
   */
  findBySourceMessages(messageIds: string[]): Promise<
    {
      id: string;
      number: number;
      title: string;
      sourceMessageId: string | null;
      projectId: string;
      project: { key: string; workspaceId: string };
      column: { category: ColumnCategory };
    }[]
  > {
    if (messageIds.length === 0) return Promise.resolve([]);
    return this.prisma.task.findMany({
      where: { sourceMessageId: { in: messageIds } },
      // Without ORDER BY Postgres owes no order, and the plaques of one message would shuffle
      // between reads (UL-284): creation order is what a reader expects them in.
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        number: true,
        title: true,
        sourceMessageId: true,
        projectId: true,
        project: { select: { key: true, workspaceId: true } },
        column: { select: { category: true } },
      },
    });
  }

  /**
   * The task this author made under the client's key (UL-1022), in whichever project. Never call it
   * inside the transaction that failed on the key: Postgres has aborted that one.
   */
  findByClientRequestId(authorId: string, clientRequestId: string): Promise<KeyedTaskRow | null> {
    return this.prisma.task.findUnique({
      where: { authorId_clientRequestId: { authorId, clientRequestId } },
      include: { ...taskInclude, project: { select: { key: true, workspaceId: true } } },
    });
  }

  /**
   * Creates a task at the end of the TODO column (UL-293). The membership facts are re-read under
   * row locks, then the project row itself hands out the number (`UPDATE ... RETURNING task_seq`)
   * in the same transaction — concurrent creators serialize on that one row and can neither reuse
   * nor skip a number because a validation or permission failure happens before the increment.
   * The TODO column row is then locked like a status change locks its target column, so a create
   * and a move into TODO cannot hand out the same end-of-column key.
   *
   * Locks go in the order of every task write: memberships (the actor's, then the assignee's), the
   * project, the column.
   *
   * Of two simultaneous requests with one `clientRequestId` the second waits for the first, then
   * rejects with the violation of the unique index. The rollback gives its number back. The service
   * then reads the task of the first (`findByClientRequestId`).
   *
   * An assignee (UL-1022) is checked, recorded and announced as by the PATCH.
   */
  createTask(
    workspaceId: string,
    projectId: string,
    { title, description, sourceMessageId, assigneeId }: CreateTaskRequest,
    userId: string,
    canWrite: (workspaceRole: WsRole | null, projectRole: ProjectRole | null) => boolean,
    {
      threadRootId,
      key,
    }: {
      /** The discussion thread the task joins (UL-288): the source message's thread root. */
      threadRootId?: string;
      key?: { clientRequestId: string; clientRequestHash: string };
    } = {},
  ): Promise<CreateTaskRepositoryResult> {
    return this.prisma.$transaction(async (tx) => {
      const facts = await this.readMembershipFacts(tx, workspaceId, projectId, userId);
      if (facts === null) return { status: 'project_not_found' };
      if (!canWrite(facts.workspaceRole, facts.projectRole)) return { status: 'forbidden' };
      const assignee =
        assigneeId == null
          ? null
          : await this.findAssignableMember(tx, workspaceId, projectId, assigneeId);
      if (assigneeId != null && assignee === null) return { status: 'assignee_not_member' };

      const [project] = await tx.$queryRaw<{ key: string; task_seq: number }[]>`
        UPDATE projects
        SET task_seq = task_seq + 1
        WHERE id = ${projectId}::uuid
        RETURNING key, task_seq
      `;
      if (!project) return { status: 'project_not_found' };

      // Categories are not unique once custom columns arrive (UL-306): take the oldest TODO
      // column (uuidv7 ids grow with creation time) so every create picks the same one.
      const findTodoColumn = async () => {
        const [column] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM board_columns
          WHERE project_id = ${projectId}::uuid AND category = 'TODO'
          ORDER BY id
          LIMIT 1
          FOR NO KEY UPDATE
        `;
        return column;
      };
      let todo = await findTodoColumn();
      if (!todo) {
        // Columns cannot be removed through this slice, so a missing TODO means the project was
        // written before the invariant existed — e.g. by an API instance that
        // still ran the previous release during a rolling deploy, after the backfill migration. The project row lock
        // makes restoring it here deterministic. Categories are not unique: custom columns of the
        // same category arrive in UL-306, so restore exactly the missing base rows.
        const existing = await tx.boardColumn.findMany({
          where: { projectId },
          select: { category: true, position: true },
          orderBy: { position: 'asc' },
        });
        const missing = BASE_BOARD_COLUMNS.filter(
          (column) => !existing.some((row) => row.category === column.category),
        );
        if (missing.length > 0) {
          // The base keys may already be taken by the surviving columns: the restored ones go
          // after the last column, in base order (UL-293).
          let previous = existing.at(-1)?.position ?? null;
          await tx.boardColumn.createMany({
            data: missing.map(({ name, category }) => {
              previous = generateKeyBetween(previous, null);
              return { projectId, name, category, position: previous };
            }),
          });
        }
        todo = await findTodoColumn();
      }
      if (!todo) throw new Error(`Project ${projectId} has no TODO board column`);

      const task = await tx.task.create({
        data: {
          projectId,
          number: project.task_seq,
          title,
          description,
          authorId: userId,
          columnId: todo.id,
          position: await endOfColumnTaskPosition(tx, todo.id),
          ...(sourceMessageId === undefined ? {} : { sourceMessageId }),
          ...(threadRootId === undefined ? {} : { threadRootId }),
          ...(assignee === null ? {} : { assigneeId: assignee.id }),
          ...key,
        },
        include: taskInclude,
      });
      if (assignee !== null) {
        await tx.taskEvent.create({
          data: {
            taskId: task.id,
            actorType: 'USER',
            actorId: userId,
            kind: 'ASSIGNEE',
            before: Prisma.JsonNull,
            after: assigneeEventValue(assignee),
            deliveryId: null,
          },
        });
        const { subject, actor, at } = await this.notificationFacts(tx, task, {
          workspaceId,
          projectId,
          userId,
        });
        await this.outbox.add(tx, 'task.assigned', {
          ...subject,
          dedupeKey: `task.assigned:${task.id}:${String(task.version)}`,
          assignee,
          previousAssignee: null,
          assignedBy: actor,
          assignedAt: at,
        });
      }
      await this.outbox.add(tx, 'ai.index.task', { taskId: task.id });
      return { status: 'created', task };
    });
  }

  /** What every outbox event of a task carries (UL-345): the task as committed, who and when. */
  private async notificationFacts(
    tx: Prisma.TransactionClient,
    task: TaskRow,
    { workspaceId, projectId, userId }: { workspaceId: string; projectId: string; userId: string },
  ) {
    const actor = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { id: true, name: true },
    });
    const subject = {
      task: {
        id: task.id,
        key: `${task.project.key}-${String(task.number)}`,
        title: task.title,
        version: task.version,
      },
      project: { id: projectId, key: task.project.key },
      workspaceId,
    };
    return { subject, actor, at: new Date().toISOString() };
  }

  /**
   * Applies one optimistic-locking patch and writes its audit events atomically. The task row
   * lock serializes concurrent editors, so the comparison uses the canonical pre-image; the
   * conditional `updateMany` remains the database guard if that invariant is ever broken. A
   * stale version is classified before no-op detection, and a payload whose values all equal the
   * current row writes neither a state change nor an event.
   */
  async updateTask(
    workspaceId: string,
    projectId: string,
    number: number,
    input: UpdateTaskRequest,
    userId: string,
    access: UpdateTaskAccess,
  ): Promise<UpdateTaskRepositoryResult> {
    return this.prisma.$transaction(async (tx) => {
      const facts = await this.readMembershipFacts(tx, workspaceId, projectId, userId);
      if (facts === null || !access.canRead(facts.workspaceRole, facts.projectRole)) {
        return { status: 'project_not_found' };
      }
      if (!access.canWrite(facts.workspaceRole, facts.projectRole)) {
        return { status: 'forbidden' };
      }

      const lockedRows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM tasks
        WHERE project_id = ${projectId}::uuid AND number = ${number}
        FOR UPDATE
      `;
      const locked = lockedRows[0];
      if (locked === undefined) return { status: 'task_not_found' };
      const task = await tx.task.findUniqueOrThrow({
        where: { id: locked.id },
        include: taskInclude,
      });

      if (task.version !== input.version) return { status: 'conflict', task };

      const changes: {
        field: (typeof TASK_PATCH_FIELDS)[number];
        before: TaskPatchValue;
        after: TaskPatchValue;
      }[] = [];
      for (const field of TASK_PATCH_FIELDS) {
        const after = field.read ? field.read(input) : input[field.key];
        if (after === undefined) continue;
        const before = field.current(task);
        if (!Object.is(before, after)) changes.push({ field, before, after });
      }
      // The status (UL-280) is a column of the task's own project: a foreign or missing column
      // is refused before anything is written, the same way for both. Postgres renders uuids in
      // lower case while the contract accepts any case: compare in lower case, or the current
      // column spelled in capitals would bump the version for an event with equal sides.
      // UL-293: the moved task goes to the end of its new column; the column row lock taken by
      // `findProjectColumnForMove` serializes the appends to that column.
      let statusChange: {
        from: TaskStatusColumn;
        to: TaskStatusColumn;
        position: string;
      } | null = null;
      if (input.columnId !== undefined && input.columnId.toLowerCase() !== task.column.id) {
        const to = await findProjectColumnForMove(tx, projectId, input.columnId);
        if (to === null) return { status: 'column_not_in_project' };
        statusChange = {
          from: task.column,
          to,
          position: await endOfColumnTaskPosition(tx, to.id),
        };
      }
      // UL-278: the assignee is a reference, so its event carries the id and the name shown at
      // the time of the change (Jira's from/fromString), and a new one must be an active project
      // member right now — checked under a share lock, so a concurrent removal waits for us.
      let assignee: {
        before: TaskEventValue;
        after: TaskEventValue;
        id: string | null;
        next: { id: string; name: string } | null;
      } | null = null;
      // Postgres prints uuids in lower case; an upper-case id of the same person is no change.
      const requested = input.assigneeId?.toLowerCase() ?? input.assigneeId;
      if (requested !== undefined && requested !== (task.assignee?.id ?? null)) {
        let next: { id: string; name: string } | null = null;
        if (requested !== null) {
          next = await this.findAssignableMember(tx, workspaceId, projectId, requested);
          if (next === null) return { status: 'assignee_not_member' };
        }
        assignee = {
          before: assigneeEventValue(task.assignee),
          after: assigneeEventValue(next),
          id: next?.id ?? null,
          next,
        };
      }
      if (changes.length === 0 && statusChange === null && assignee === null) {
        return { status: 'unchanged', task };
      }

      const patch = changes.reduce<TaskPatchData>(
        (update, { field, after }) => ({ ...update, ...field.write(after) }),
        {},
      );
      const { count } = await tx.task.updateMany({
        where: { id: task.id, projectId, number, version: input.version },
        data: {
          ...patch,
          ...(statusChange === null
            ? {}
            : { columnId: statusChange.to.id, position: statusChange.position }),
          ...(assignee === null ? {} : { assigneeId: assignee.id }),
          version: { increment: 1 },
        },
      });
      if (count !== 1) {
        const current = await tx.task.findUnique({
          where: { projectId_number: { projectId, number } },
          include: taskInclude,
        });
        if (current === null) return { status: 'task_not_found' };
        return { status: 'conflict', task: current };
      }

      if (statusChange !== null) {
        await recordTaskStatusChange(tx, {
          taskId: task.id,
          actor: { type: 'USER', id: userId },
          from: statusChange.from,
          to: statusChange.to,
        });
      }
      const events: { kind: string; before: TaskEventValue; after: TaskEventValue }[] = changes.map(
        ({ field, before, after }) => ({
          kind: field.eventKind,
          ...(field.event
            ? field.event(before, after)
            : { before: before ?? Prisma.JsonNull, after: after ?? Prisma.JsonNull }),
        }),
      );
      if (assignee !== null) {
        events.push({ kind: 'ASSIGNEE', before: assignee.before, after: assignee.after });
      }
      await tx.taskEvent.createMany({
        data: events.map(({ kind, before, after }) => ({
          taskId: task.id,
          actorType: 'USER' as const,
          actorId: userId,
          kind,
          before,
          after,
          deliveryId: null,
        })),
      });
      const updated = await tx.task.findUniqueOrThrow({
        where: { id: task.id },
        include: taskInclude,
      });
      // The assignee is notified (UL-345) through outbox events written in this very transaction —
      // they commit with the change or not at all. A repeated PATCH and an equal value are no-ops
      // above, so they never reach here.
      // UL-292: a new assignee; clearing the assignee notifies nobody and writes no event.
      const newAssignee = assignee?.next ?? null;
      // UL-305: only "not blocked → blocked" (a new reason on a blocked task and unblocking write
      // nothing), for whoever is assigned after this PATCH, unless they blocked it themselves.
      const becameBlocked = changes.some(
        ({ field, before }) => field.key === 'blockedReason' && before === null,
      );
      const blockedAssignee =
        becameBlocked && updated.assignee?.id !== userId.toLowerCase() ? updated.assignee : null;
      if (newAssignee !== null || blockedAssignee !== null) {
        const { subject, actor, at } = await this.notificationFacts(tx, updated, {
          workspaceId,
          projectId,
          userId,
        });
        if (newAssignee !== null) {
          await this.outbox.add(tx, 'task.assigned', {
            ...subject,
            dedupeKey: `task.assigned:${updated.id}:${String(updated.version)}`,
            assignee: newAssignee,
            previousAssignee: task.assignee,
            assignedBy: actor,
            assignedAt: at,
          });
        }
        if (blockedAssignee !== null) {
          await this.outbox.add(tx, 'task.blocked', {
            ...subject,
            dedupeKey: `task.blocked:${updated.id}:${String(updated.version)}`,
            assignee: blockedAssignee,
            blockedBy: actor,
            blockedAt: at,
          });
        }
      }
      if (statusChange !== null || changes.some(({ field }) => INDEXED_FIELDS.has(field.key))) {
        await this.outbox.add(tx, 'ai.index.task', { taskId: task.id });
      }
      const announced =
        statusChange !== null ||
        assignee !== null ||
        changes.some(({ field }) => field.key !== 'description');
      return { status: 'updated', task: updated, announced };
    });
  }

  /**
   * Moves a card to the slot the client names by its neighbours (UL-295). Locks go in the write
   * path's order — membership facts, the task row, the target column — so a mover never waits on
   * a lock behind a column it already holds. The task row lock and the version-guarded update
   * arbitrate two movers over one card; the target column row lock serializes the inserts into
   * it with creates and status changes, so neighbours are read and the key computed under the
   * same lock every other writer into the column waits on. That lock does not stop a card from
   * leaving the column, so the neighbours and the gap between them are read in one statement.
   * Should the unique
   * `(column_id, position)` index still fire (P2002 over Postgres 23505), the whole transaction
   * is retried from scratch like fraci does: re-read the neighbours, recompute the key, at most
   * {@link MOVE_POSITION_MAX_ATTEMPTS} times.
   */
  async moveTask(
    workspaceId: string,
    projectId: string,
    number: number,
    input: MoveTaskRequest,
    userId: string,
    access: UpdateTaskAccess,
  ): Promise<MoveTaskRepositoryResult> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          const facts = await this.readMembershipFacts(tx, workspaceId, projectId, userId);
          if (facts === null || !access.canRead(facts.workspaceRole, facts.projectRole)) {
            return { status: 'project_not_found' };
          }
          if (!access.canWrite(facts.workspaceRole, facts.projectRole)) {
            return { status: 'forbidden' };
          }

          const lockedRows = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM tasks
            WHERE project_id = ${projectId}::uuid AND number = ${number}
            FOR UPDATE
          `;
          const locked = lockedRows[0];
          if (locked === undefined) return { status: 'task_not_found' };
          const task = await tx.task.findUniqueOrThrow({
            where: { id: locked.id },
            include: taskInclude,
          });
          if (task.version !== input.version) return { status: 'conflict', task };

          const column = await findProjectColumnForMove(tx, projectId, input.toColumnId);
          if (column === null) return { status: 'column_not_in_project' };

          // The client names the slot by the cards around it; each id must be a task that still
          // sits in the target column — a card of another column, a deleted one or an id that
          // never was a task is the same unusable neighbour. The moving card cannot be its own
          // neighbour either: the slot is named by the cards around it.
          // Ids are compared in lower case: the contract accepts any uuid spelling, Postgres
          // returns the canonical one.
          const isSelf = (id: string | null) => id !== null && id.toLowerCase() === task.id;
          if (isSelf(input.beforeId) || isSelf(input.afterId)) {
            return { status: 'move_neighbor_invalid' };
          }
          // One statement, one snapshot: under READ COMMITTED a neighbour read and a separate
          // count could see different columns (a PATCH may take a neighbour out of the column in
          // between, and the column lock does not stop a card from leaving). The slot exists
          // only when the named neighbours really stand next to each other: with the moving card
          // itself ignored (it may sit between them today), no other key lies strictly between
          // theirs. A null side is the column edge, so the one named neighbour must then be the
          // column's first or last card. `position` is `COLLATE "C"`, the order of the keys.
          const [slot] = await tx.$queryRaw<
            { before: string | null; after: string | null; between: number }[]
          >`
            WITH b AS (
              SELECT position FROM tasks
              WHERE id = ${input.beforeId}::uuid AND column_id = ${column.id}::uuid
            ), a AS (
              SELECT position FROM tasks
              WHERE id = ${input.afterId}::uuid AND column_id = ${column.id}::uuid
            )
            SELECT
              (SELECT position FROM b) AS "before",
              (SELECT position FROM a) AS "after",
              (
                SELECT count(*)::int FROM tasks t
                WHERE t.column_id = ${column.id}::uuid AND t.id <> ${task.id}::uuid
                  AND (NOT EXISTS (SELECT 1 FROM b) OR t.position > (SELECT position FROM b))
                  AND (NOT EXISTS (SELECT 1 FROM a) OR t.position < (SELECT position FROM a))
              ) AS "between"
          `;
          const before = slot?.before ?? null;
          const after = slot?.after ?? null;
          if (
            (input.beforeId !== null && before === null) ||
            (input.afterId !== null && after === null)
          ) {
            return { status: 'move_neighbor_invalid' };
          }
          if (before !== null && after !== null && before >= after) {
            return { status: 'move_neighbors_not_adjacent' };
          }
          if (slot?.between !== 0) return { status: 'move_neighbors_not_adjacent' };

          // A neighbour may still leave the column after this read; the card then lands between
          // the keys it read, which is still a free key of the column (the unique index guards
          // it), so the order stays whole.
          //
          // The UL-293 rollout guard `tasks_fill_position_on_move` stays while a release older than
          // UL-293 may still run or be rolled back to: it sends a row whose column changes and
          // whose key does not to the end of the new column. So a column change never keeps the
          // old key — should the slot's key equal it, the key between it and `after` is taken,
          // which lies in the same slot.
          const columnChanged = task.column.id !== column.id;
          let position = generateKeyBetween(before, after);
          if (columnChanged && position === task.position) {
            position = generateKeyBetween(position, after);
          }
          const { count } = await tx.task.updateMany({
            where: { id: task.id, version: input.version },
            data: { columnId: column.id, position, version: { increment: 1 } },
          });
          if (count !== 1) {
            const current = await tx.task.findUnique({
              where: { projectId_number: { projectId, number } },
              include: taskInclude,
            });
            if (current === null) return { status: 'task_not_found' };
            return { status: 'conflict', task: current };
          }

          if (columnChanged) {
            await recordTaskStatusChange(tx, {
              taskId: task.id,
              actor: { type: 'USER', id: userId },
              from: task.column,
              to: column,
            });
            await this.outbox.add(tx, 'ai.index.task', { taskId: task.id });
          }
          const updated = await tx.task.findUniqueOrThrow({
            where: { id: task.id },
            include: taskInclude,
          });
          return { status: 'moved', task: updated, columnChanged };
        });
      } catch (error) {
        const keyTaken =
          error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
        if (!keyTaken || attempt >= MOVE_POSITION_MAX_ATTEMPTS) throw error;
      }
    }
  }
}
